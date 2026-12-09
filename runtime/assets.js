import { calibrationFor } from '../signal/calibration.js';

async function responseFor(fetcher, file) {
  const response = await fetcher(file.url);
  if (!response.ok) throw new Error('Cannot read ' + file.url + ' (' + response.status + ')');
  return response;
}

export class AssetLibrary {
  constructor(fetcher = fetch, importer = url => import(url)) {
    this.fetcher = fetcher;
    this.importer = importer;
    this.calibrations = new Map();
    this.modules = new Map();
    this.bytesRead = 0;
  }

  async binary(kernel, trace) {
    const artifact = kernel.native;
    if (!artifact) throw new Error('No native artifact for ' + kernel.id);
    return trace.measure('wasm-resource', async () => {
      const response = await responseFor(this.fetcher, artifact);
      const bytes = await response.arrayBuffer();
      if (bytes.byteLength !== artifact.bytes) {
        throw new Error('Wasm size disagrees with catalog for ' + kernel.id);
      }
      this.bytesRead += bytes.byteLength;
      return bytes;
    }, artifact.url);
  }

  calibration(kernel, trace, lot = null) {
    const wanted = lot ?? kernel.defaultLot;
    const artifact = kernel.calibrations.find(row => row.lot === wanted)?.file;
    if (!artifact) throw new Error('No calibration lot ' + wanted + ' for ' + kernel.id);
    const key = kernel.id + ':' + wanted;
    const existing = this.calibrations.get(key);
    if (existing) {
      return trace.measure('calibration-reuse', () => existing, artifact.url);
    }
    const promise = trace.measure('calibration-resource', async () => {
      const response = await responseFor(this.fetcher, artifact);
      const bytes = await response.arrayBuffer();
      if (bytes.byteLength !== artifact.bytes) throw new Error('Calibration size mismatch');
      this.bytesRead += bytes.byteLength;
      const document = JSON.parse(new TextDecoder().decode(bytes));
      const calibration = calibrationFor(kernel, document);
      if (calibration.lot !== wanted) {
        throw new Error('Calibration at ' + artifact.url + ' reports lot ' + calibration.lot + ', expected ' + wanted);
      }
      return calibration;
    }, artifact.url);
    this.calibrations.set(key, promise);
    promise.catch(() => this.calibrations.delete(key));
    return promise;
  }

  compatible(kernel, trace) {
    const file = kernel.compat;
    if (!file) throw new Error('No compatible artifact for ' + kernel.id);
    const existing = this.modules.get(file.url);
    if (existing) return trace.measure('import-reuse', () => existing, file.url);
    const promise = trace.measure('dynamic-import', async () => {
      const namespace = await this.importer(file.url);
      if (typeof namespace.fold !== 'function') throw new Error('Missing compatible fold');
      return namespace.fold;
    }, file.url);
    this.modules.set(file.url, promise);
    promise.catch(() => this.modules.delete(file.url));
    return promise;
  }

  snapshot() {
    return {
      calibrationKeys: [...this.calibrations.keys()],
      compatibleUrls: [...this.modules.keys()],
      bytesRead: this.bytesRead
    };
  }
}
