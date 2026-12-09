import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { serve } from '../scripts/serve.mjs';
import { inspectBrowser } from '../catalog/capabilities.js';
import { Workbench } from '../desk/workbench.js';
import { parseWindows, runWorksheet } from '../desk/worksheet.js';
import { experimentPlan, runExperiment } from '../desk/experiment.js';
import { referenceReview, matchRuns } from '../desk/review.js';
import { runBreakdown } from '../evidence/analysis.js';
import { coverageReport } from '../evidence/coverage.js';
import { pairedSamples, pairedSummary } from '../evidence/sweep.js';
import { chooseRoute } from '../schedule/router.js';
import { CompileLane } from '../schedule/lane.js';
import { Trace } from '../evidence/timeline.js';
import { forecastExecution } from '../schedule/forecast.js';
import { synthesize, windowOf } from '../signal/wave.js';
import { envelope } from '../signal/statistics.js';

let server;
before(async () => { server = await serve(); });
after(async () => { await server.close(); });

function browserLike(path) {
  return fetch(server.url + path);
}

function workbench(options = {}) {
  return Workbench.open({
    origin: server.url,
    fetcher: browserLike,
    importer: path => import(new URL('../runtime/' + path.split('/').at(-1), import.meta.url)),
    ...options
  });
}

const input = { kernel: 'dot', shape: 'chirp', points: 3200, start: 731, end: 2624, seed: 77 };

test('the locked dependency list stays empty', async () => {
  const lock = JSON.parse(await readFile(new URL('../package-lock.json', import.meta.url)));
  assert.equal(Object.keys(lock.packages).length, 1);
});

test('the build supplies an independent valid Wasm artifact, compatible module and calibration for each kernel', async () => {
  const bench = await workbench();
  for (const kernel of bench.catalog.list()) {
    const asset = await browserLike(kernel.native.url);
    assert.equal(asset.headers.get('content-type'), 'application/wasm');
    const bytes = await asset.arrayBuffer();
    assert.equal(bytes.byteLength, kernel.native.bytes);
    const module = await WebAssembly.compile(bytes);
    assert.deepEqual(WebAssembly.Module.exports(module).map(row => row.name), ['memory', kernel.entry]);
    const calibration = await browserLike(kernel.calibration.url);
    assert.equal((await calibration.arrayBuffer()).byteLength, kernel.calibration.bytes);
  }
});

for (const id of ['dot', 'residual', 'peak']) {
  test(id + ' agrees with the compatible fold and independent reference for an offset partial tile', async () => {
    const bench = await workbench();
    const result = await bench.compare({ ...input, kernel: id });
    assert.equal(result.verdict.matches, true);
    for (const run of [result.native, result.compat]) {
      assert.equal(run.points, 1893);
      assert.equal(run.blocks, Math.ceil(1893 / bench.catalog.get(id).tile));
      assert.equal(referenceReview(bench, run.trace.id).assessment.first.matches, true);
      assert.equal(referenceReview(bench, run.trace.id).assessment.final.matches, true);
      assert.equal(matchRuns(bench.history, run.trace.id).comparable.length, 1);
    }
  });
}

test('point windows remain half-open and preserve extrema in waveform bins', () => {
  const wave = synthesize(input);
  const frame = windowOf(wave, 10, 44);
  const [bin] = envelope(frame, 1);
  assert.equal(bin.start, 10);
  assert.equal(bin.end, 44);
  assert.equal(bin.leftHigh, Math.max(...wave.left.slice(10, 44)));
  assert.throws(() => windowOf(wave, 10, 10), /End/);
});

test('native preparation spends manifest bytes in caller order and uses the same binding for immediate work', async () => {
  const bench = await workbench();
  const cost = bench.catalog.assets('dot', 'native').reduce((sum, row) => sum + row.bytes, 0);
  const result = await bench.prepareBatch(['dot', 'dot', 'residual'], cost);
  assert.deepEqual(result.outcomes.map(row => row.action), ['prepare', 'duplicate', 'over-budget']);
  const run = await bench.execute({ ...input, mode: 'immediate' });
  assert.equal(run.route, 'native');
  assert.equal(run.wasReady, true);
  assert.equal(run.trace.phases.some(phase => phase.stage === 'compile'), false);
  assert.equal(bench.inspect('dot').nativeCalls, 1);
  assert.ok(runBreakdown(run).firstBlockMs >= 0);
});

test('concurrent same-kernel acquisitions share the binding and leave the compiler slot available', async () => {
  const bench = await workbench();
  const first = bench.prepare('dot');
  const second = bench.execute({ ...input, mode: 'native' });
  const [prepare, run] = await Promise.all([first, second]);
  assert.ok(prepare.trace.phases.some(phase => phase.stage === 'instantiate'));
  assert.ok(run.trace.phases.some(phase => phase.stage === 'await-binding'));
  assert.equal(bench.inspect('dot').nativeAttempts, 1);
  assert.deepEqual(bench.status().lane.active, []);
});

test('a compatibility-only session chooses the local alternate path even for a large window', async () => {
  const bench = await workbench({ caps: inspectBrowser({ performance }) });
  const run = await bench.execute({ ...input, kernel: 'peak', mode: 'auto' });
  assert.equal(run.route, 'compat');
  assert.equal(run.decision, 'native-unavailable');
  await assert.rejects(bench.execute({ ...input, mode: 'native' }), /unavailable/);
  assert.equal(bench.history.list({ outcome: 'failed' }).length, 1);
});

test('automatic recovery closes both pending resource phases and keeps explicit errors observable', async () => {
  const bench = await workbench({
    fetcher: async path => path.endsWith('.wasm') ? new Response(null, { status: 503 }) : browserLike(path)
  });
  const run = await bench.execute({ ...input, kernel: 'peak', points: 8192, end: 8192 });
  assert.equal(run.route, 'compat');
  assert.equal(run.recovery.from, 'native');
  assert.ok(run.trace.phases.some(row => row.stage === 'wasm-resource' && row.status === 'error'));
  await assert.rejects(bench.execute({ ...input, mode: 'native' }), /503/);
  assert.equal(bench.inspect('dot').native, 'failed');
});

test('compiler admissions are FIFO and release a slot after failure', async () => {
  const lane = new CompileLane();
  const trace = new Trace('t', 'prepare', 'lab');
  const seen = [];
  const first = lane.submit('dot', async () => { seen.push('dot'); throw Error('missing'); }, trace);
  const second = lane.submit('peak', async () => { seen.push('peak'); return 2; }, trace);
  assert.deepEqual(lane.snapshot().queued, ['peak']);
  await assert.rejects(first, /missing/);
  assert.equal(await second, 2);
  assert.deepEqual(seen, ['dot', 'peak']);
  assert.equal(lane.snapshot().highWater, 1);
  assert.equal(trace.finish('ok').phases.length, 2);
});

test('route forecast uses the same decision as execution, and ready and cold estimates remain separate', async () => {
  const bench = await workbench();
  const data = { ...input, kernel: 'peak', mode: 'auto' };
  await bench.execute({ ...data, mode: 'native' });
  await bench.execute({ ...data, mode: 'native' });
  assert.equal(bench.history.samples('peak', 'native').length, 2);
  assert.notEqual(bench.history.estimate('peak', 'native', false, 800), null);
  assert.equal(bench.history.estimate('peak', 'compat', false, 800), null);
  const forecast = forecastExecution(bench, data);
  const run = await bench.execute(data);
  assert.equal(forecast.decision.route, run.route);
  assert.equal(forecast.decision.reason, run.decision);
  const catalog = bench.catalog.get('peak');
  assert.equal(chooseRoute({
    kernel: catalog, mode: 'immediate', points: data.points, caps: bench.caps,
    state: { native: 'loading', compat: 'cold' },
    history: bench.history
  }).route, 'compat');
});

test('worksheet runs each window in order and reports real results indexed by engine', async () => {
  const bench = await workbench();
  const rows = parseWindows('Large, dot, 0, 8192, native\nLast, peak, 7850, 8192, compat');
  const order = [];
  const sheet = await runWorksheet(bench, { wave: { points: 8192 }, rows }, row => order.push(row.run.route));
  assert.deepEqual(order, ['native', 'compat']);
  assert.equal(sheet.summary.completed, 2);
  assert.equal(sheet.summary.groups[1].points, 342);
  assert.throws(() => parseWindows('not enough fields'), /Line 1/);
});

test('startup experiment alternates measured modes and observes the release setting', async () => {
  const bench = await workbench();
  const expected = ['native', 'compat', 'compat', 'native'];
  assert.deepEqual(experimentPlan({ runs: 2 }).map(row => row.mode), expected);
  const result = await runExperiment(bench, input, { runs: 2, temperature: 'release' });
  assert.deepEqual(result.rows.map(row => row.run.route), expected);
  assert.ok(result.rows.every(row => !row.run.wasReady));
  assert.equal(bench.exportSession().runs.length, 4);
});

test('trace coverage accounts for intersecting stages once as elapsed wall time', () => {
  const trace = {
    start: 10, end: 30, ms: 20, events: [{ at: 26, name: 'first-block' }],
    phases: [
      { start: 11, end: 19, stage: 'wasm-resource', status: 'ok' },
      { start: 15, end: 23, stage: 'compile', status: 'ok' },
      { start: 24, end: 28, stage: 'compute', status: 'ok' }
    ]
  };
  const report = coverageReport(trace);
  assert.equal(report.segments.reduce((sum, row) => sum + row.ms, 0), 20);
  assert.equal(report.parallel, 4);
  assert.equal(report.uncovered, 4);
  assert.equal(report.categories.find(row => row.group === 'compile').shared, 4);
});

test('paired experiments exclude differences in initial binding availability', async () => {
  const bench = await workbench();
  await bench.prepare('dot');
  const experiment = await runExperiment(bench, input, { runs: 2 });
  const pairs = pairedSamples(experiment.rows, 'native', 'compat');
  assert.equal(pairs[0].reason, 'different initial binding');
  assert.equal(pairs[1].reason, null);
  assert.equal(pairedSummary(pairs).accepted, 1);
});

const lotA = 'bench-v1';
const lotB = 'bench-v1-lot-b';

test('the compute form can switch calibration lot inside one page session', async () => {
  const bench = await workbench();
  const first = await bench.execute({ ...input, lot: lotA });
  const second = await bench.execute({ ...input, lot: lotA });
  assert.equal(first.lot, lotA);
  assert.equal(second.lot, lotA);
  assert.equal(second.value, first.value);
  assert.equal(second.wasReady, true);

  bench.selectLot('dot', lotB);
  assert.equal(bench.selectedLot('dot'), lotB);
  const switched = await bench.execute({ ...input });
  assert.equal(switched.lot, lotB);
  assert.notEqual(switched.value, first.value);
  assert.equal(switched.wasReady, false);
  // Both lot bindings now coexist inside the same page session on the chosen route.
  const route = switched.route;
  assert.equal(bench.loader.residency.record('dot', route, lotA).state, 'ready');
  assert.equal(bench.loader.residency.record('dot', route, lotB).state, 'ready');
});

test('a lot switch never redirects an in-flight calculation, and a late finish keeps its own lot', async () => {
  const bench = await workbench();
  const lotARun = bench.execute({ ...input, lot: lotA });
  // The selection changes while the lot A calculation is still loading.
  bench.selectLot('dot', lotB);
  const finishedA = await lotARun;
  assert.equal(finishedA.lot, lotA);
  assert.equal(finishedA.value, (await bench.execute({ ...input, lot: lotA })).value);

  const lotBRun = bench.execute({ ...input, lot: lotB });
  // Switching back before lot B finishes must not pull that call back onto lot A.
  bench.selectLot('dot', lotA);
  const finishedB = await lotBRun;
  assert.equal(finishedB.lot, lotB);
  assert.notEqual(finishedB.value, finishedA.value);

  const afterSwitchBack = await bench.execute({ ...input });
  assert.equal(afterSwitchBack.lot, lotA);
  assert.equal(afterSwitchBack.value, finishedA.value);
});

test('returning to a lot whose binding is still resident completes immediately without download or compile', async () => {
  const bench = await workbench();
  const runA = await bench.execute({ ...input, lot: lotA, mode: 'native' });
  await bench.execute({ ...input, lot: lotB, mode: 'native' });
  bench.selectLot('dot', lotA);

  const againA = await bench.execute({ ...input, mode: 'native' });
  assert.equal(againA.lot, lotA);
  assert.equal(againA.value, runA.value);
  assert.equal(againA.wasReady, true);
  const stages = againA.trace.phases.map(phase => phase.stage);
  assert.ok(!stages.includes('compile'), 'no recompilation when the lot A binding is resident');
  assert.ok(!stages.includes('wasm-resource'), 'no second wasm download');
  assert.ok(!stages.includes('calibration-resource'), 'lot A calibration stays cached');
  assert.ok(againA.trace.events.some(event => event.name === 'binding-reused'));

  // Lot B also stays resident independently.
  const againB = await bench.execute({ ...input, lot: lotB, mode: 'native' });
  assert.equal(againB.wasReady, true);
  assert.equal(againB.trace.phases.some(phase => phase.stage === 'compile'), false);
});

test('each lot keeps its own binding, calibration cache and recorded value', async () => {
  const bench = await workbench();
  const runA = await bench.execute({ ...input, lot: lotA, mode: 'native' });
  const runB = await bench.execute({ ...input, lot: lotB, mode: 'native' });
  assert.notEqual(runA.value, runB.value);
  assert.deepEqual(bench.assets.snapshot().calibrationKeys.sort(), ['dot:' + lotA, 'dot:' + lotB]);

  // Native and compatible bindings for the same lot share that lot's calibration.
  const compatA = await bench.execute({ ...input, lot: lotA, mode: 'compat' });
  const compatB = await bench.execute({ ...input, lot: lotB, mode: 'compat' });
  assert.equal(compatA.lot, lotA);
  assert.equal(compatB.lot, lotB);
  assert.notEqual(compatA.value, compatB.value);
  assert.equal(bench.inspect('dot', lotA).nativeCalls, 1);
  assert.equal(bench.inspect('dot', lotB).nativeCalls, 1);
  assert.equal(bench.inspect('dot', lotA).compatCalls, 1);
});

test('switching lot reuses the compiled WebAssembly module and only instantiates a second instance', async () => {
  const bench = await workbench();
  const requestsBefore = server.requests.filter(row => row.path === '/assets/dot.wasm').length;
  const cold = await bench.execute({ ...input, lot: lotA, mode: 'native' });
  assert.ok(cold.trace.phases.some(phase => phase.stage === 'compile'));
  const switched = await bench.execute({ ...input, lot: lotB, mode: 'native' });
  assert.equal(switched.trace.phases.some(phase => phase.stage === 'compile'), false);
  assert.ok(switched.trace.phases.some(phase => phase.stage === 'instantiate'));
  assert.ok(switched.trace.events.some(event => event.name === 'module-reused'));
  // The wasm artifact is requested once even though two lot bindings exist.
  const requestsAfter = server.requests.filter(row => row.path === '/assets/dot.wasm').length;
  assert.equal(requestsAfter - requestsBefore, 1);
  const lotFiles = server.requests.map(row => row.path)
    .filter(path => path === '/assets/dot.json' || path === '/assets/dot-lot-b.json');
  assert.ok(lotFiles.includes('/assets/dot.json'));
  assert.ok(lotFiles.includes('/assets/dot-lot-b.json'));
});

test('releasing one lot leaves the other lot binding resident', async () => {
  const bench = await workbench();
  const runA = await bench.execute({ ...input, lot: lotA, mode: 'native' });
  await bench.execute({ ...input, lot: lotB, mode: 'native' });
  const released = bench.release('dot', lotA);
  assert.deepEqual(released, [{ route: 'native', lot: lotA }]);
  assert.equal(bench.inspect('dot', lotA).native, 'cold');
  assert.equal(bench.inspect('dot', lotB).native, 'ready');

  const reboundA = await bench.execute({ ...input, lot: lotA, mode: 'native' });
  assert.equal(reboundA.value, runA.value);
  assert.equal(reboundA.wasReady, false);
  // The module survived the release: no recompile, only a fresh instantiation.
  assert.equal(reboundA.trace.phases.some(phase => phase.stage === 'compile'), false);
  assert.ok(reboundA.trace.phases.some(phase => phase.stage === 'instantiate'));

  // Releasing without a lot clears every lot binding (used by the experiment cold reset).
  const all = bench.release('dot');
  assert.deepEqual(all.map(row => row.lot).sort(), [lotA, lotB]);
  assert.equal(bench.inspect('dot', lotA).native, 'cold');
  assert.equal(bench.inspect('dot', lotB).native, 'cold');
});

test('preparation binds the currently selected lot and charges that lot calibration bytes', async () => {
  const bench = await workbench();
  bench.selectLot('dot', lotB);
  const plan = bench.previewPreparation(['dot'], 2147483647);
  assert.equal(plan.decisions[0].lot, lotB);
  const expectedCost = bench.catalog.assets('dot', 'native', lotB).reduce((sum, row) => sum + row.bytes, 0);
  assert.equal(plan.decisions[0].estimatedBytes, expectedCost);
  const result = await bench.prepareBatch(['dot'], 2147483647);
  const run = bench.history.get(result.outcomes[0].run);
  assert.equal(run.lot, lotB);

  const immediate = await bench.execute({ ...input, mode: 'immediate' });
  assert.equal(immediate.lot, lotB);
  assert.equal(immediate.wasReady, true);
  assert.equal(bench.inspect('dot', lotA).native, 'cold');
});

test('runs from different calibration lots are not treated as comparable repeats', async () => {
  const bench = await workbench();
  const runA = await bench.execute({ ...input, lot: lotA });
  const runB = await bench.execute({ ...input, lot: lotB });
  const review = matchRuns(bench.history, runA.trace.id);
  assert.equal(review.comparable.length, 0);
  assert.ok(review.neighboring.some(row => row.differences.includes('calibration lot')));
  assert.notEqual(runA.value, runB.value);
});
