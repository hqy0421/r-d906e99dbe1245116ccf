function emptyRecord(id, route, lot) {
  return {
    id,
    route,
    lot,
    state: 'cold',
    attempts: 0,
    hits: 0,
    joins: 0,
    calls: 0,
    failure: null,
    promise: null,
    binding: null
  };
}

export class Residency {
  constructor() {
    this.records = new Map();
  }

  record(id, route, lot) {
    const key = id + ':' + route + ':' + lot;
    if (!this.records.has(key)) this.records.set(key, emptyRecord(id, route, lot));
    return this.records.get(key);
  }

  inspect(id, lot) {
    const native = this.record(id, 'native', lot);
    const compat = this.record(id, 'compat', lot);
    return {
      lot,
      native: native.state,
      compat: compat.state,
      nativeCalls: native.calls,
      compatCalls: compat.calls,
      nativeAttempts: native.attempts,
      compatAttempts: compat.attempts,
      nativeFailure: native.failure,
      compatFailure: compat.failure,
      joins: native.joins + compat.joins,
      hits: native.hits + compat.hits
    };
  }

  acquire(id, route, lot, build, trace) {
    const item = this.record(id, route, lot);
    if (item.state === 'ready') {
      item.hits++;
      trace.mark('binding-reused', route + ':' + lot);
      return Promise.resolve(item.binding);
    }
    if (item.state === 'loading') {
      item.joins++;
      return trace.measure('await-binding', () => item.promise, route + ':' + lot);
    }
    item.attempts++;
    item.state = 'loading';
    item.failure = null;
    item.promise = Promise.resolve().then(build).then(binding => {
      item.binding = binding;
      item.state = 'ready';
      item.promise = null;
      return binding;
    }, error => {
      item.state = 'failed';
      item.failure = error.message;
      item.promise = null;
      throw error;
    });
    return item.promise;
  }

  used(id, route, lot) {
    const record = this.record(id, route, lot);
    if (!record.binding) throw new Error('Cannot use an unbound engine');
    record.calls++;
  }

  release(id, lot = null) {
    const engines = [...this.records.values()].filter(item =>
      item.id === id && (lot === null || item.lot === lot));
    if (engines.some(item => item.state === 'loading')) {
      throw new Error('Wait for preparation before releasing ' + id);
    }
    const released = [];
    for (const item of engines) {
      if (item.binding) released.push({ route: item.route, lot: item.lot });
      item.state = 'cold';
      item.binding = null;
      item.failure = null;
      item.calls = 0;
    }
    return released;
  }
}
