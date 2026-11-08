import { Worker } from 'node:worker_threads';
import { existsSync } from 'node:fs';
export interface AudioMetadata { duration: number; title: string; artist: string; album: string; art: { data: Uint8Array; mime: string; extension: string } | null }
export function readMetadata(path: string, signal: AbortSignal): Promise<AudioMetadata> {
  return new Promise((resolve, reject) => {
    const compiled = new URL('./metadata-worker.js', import.meta.url);
    const worker = new Worker(existsSync(compiled) ? compiled : new URL('./metadata-worker.ts', import.meta.url), { workerData: { path }, resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 } });
    let finished = false;
    const finish = (error?: Error, result?: AudioMetadata) => {
      if (finished) return; finished = true; clearTimeout(timer); signal.removeEventListener('abort', abort);
      // Keep the upload slot until the parser has actually released its resources.
      void worker.terminate().then(() => { error ? reject(error) : resolve(result!); }, () => reject(new Error('Audio parser could not stop.')));
    };
    const timer = setTimeout(() => finish(new Error('Audio parsing timed out.')), 15_000);
    const abort = () => finish(new Error('Upload cancelled.'));
    signal.addEventListener('abort', abort, { once: true });
    worker.once('message', result => finish(result.error ? new Error(result.error) : undefined, result));
    worker.once('error', () => finish(new Error('Audio parser could not process this file.')));
    worker.once('exit', () => { if (!finished) finish(new Error('Audio parser stopped.')); });
    if (signal.aborted) abort();
  });
}
