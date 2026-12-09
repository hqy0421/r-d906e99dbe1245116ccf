import { bindCompat, bindNative } from './binding.js';
import { Residency } from './residency.js';

async function joinResources(first, second) {
  const [a, b] = await Promise.allSettled([first, second]);
  if (a.status === 'rejected') throw a.reason;
  if (b.status === 'rejected') throw b.reason;
  return [a.value, b.value];
}

export class EngineLoader {
  constructor(assets, lane, wasm = globalThis.WebAssembly) {
    this.assets = assets;
    this.lane = lane;
    this.wasm = wasm;
    this.residency = new Residency();
    this.modules = new Map();
  }

  acquire(kernel, route, lot, trace) {
    return this.residency.acquire(kernel.id, route, lot, async () => {
      const binding = route === 'native'
        ? await this.native(kernel, lot, trace)
        : await this.compat(kernel, lot, trace);
      trace.mark('resources-ready', route + ':' + lot);
      return binding;
    }, trace);
  }

  compiledModule(kernel, trace) {
    const key = kernel.id;
    const existing = this.modules.get(key);
    if (existing) {
      trace.mark('module-reused', kernel.native.url);
      return existing;
    }
    const promise = this.assets.binary(kernel, trace).then(bytes =>
      this.lane.submit(kernel.id, () =>
        trace.measure('compile', () => this.wasm.compile(bytes), kernel.native.url),
      trace)
    );
    this.modules.set(key, promise);
    promise.catch(() => this.modules.delete(key));
    return promise;
  }

  async native(kernel, lot, trace) {
    const calibration = this.assets.calibration(kernel, trace, lot);
    const code = this.compiledModule(kernel, trace);
    const [module, table] = await joinResources(code, calibration);
    const instance = await trace.measure('instantiate', () => this.wasm.instantiate(module, {}), kernel.entry + ':' + lot);
    return bindNative(kernel, instance, table);
  }

  async compat(kernel, lot, trace) {
    const [fold, table] = await joinResources(
      this.assets.compatible(kernel, trace),
      this.assets.calibration(kernel, trace, lot)
    );
    return bindCompat(kernel, fold, table);
  }
}
