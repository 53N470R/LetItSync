export interface UploadFile { name: string; size: number }
export interface UploadResult { uploaded: number; rejected: string[] }
export class UploadRequestError extends Error {
  constructor(message: string, readonly status: number, readonly retryAfterMs?: number) { super(message); }
}

// Leave room for multipart headers and stay well below common proxy body limits.
const BATCH_BYTES = 32 * 1024 ** 2 - 128 * 1024;
const BATCH_FILES = 20;

export function uploadBatches<T extends UploadFile>(files: readonly T[]): T[][] {
  const batches: T[][] = []; let batch: T[] = [], bytes = 0;
  for (const file of files) {
    if (batch.length && (batch.length >= BATCH_FILES || bytes + file.size > BATCH_BYTES)) {
      batches.push(batch); batch = []; bytes = 0;
    }
    batch.push(file); bytes += file.size;
  }
  if (batch.length) batches.push(batch);
  return batches;
}

export function retryAfter(value: string | null): number | undefined {
  if (!value?.trim()) return;
  const seconds = Number(value), milliseconds = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return;
  return Math.min(120_000, milliseconds);
}

function cancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
}
function wait(milliseconds: number, signal?: AbortSignal): Promise<void> {
  cancelled(signal);
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); reject(new DOMException('Cancelled', 'AbortError')); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, milliseconds);
    signal?.addEventListener('abort', abort, { once: true });
  });
}

export async function uploadSelection<T extends UploadFile>(files: readonly T[],
  send: (batch: readonly T[], progress: (fraction: number) => void) => Promise<UploadResult>,
  options: { signal?: AbortSignal; onProgress?: (percent: number) => void } = {}): Promise<UploadResult> {
  const batches = uploadBatches(files), rejected: string[] = [];
  let uploaded = 0, completedBytes = 0, previousProgress = 0;
  const totalBytes = files.reduce((total, file) => total + file.size, 0);
  const progress = (batch: readonly T[], fraction: number) => {
    if (options.signal?.aborted) return;
    const batchBytes = batch.reduce((total, file) => total + file.size, 0);
    const sentBytes = completedBytes + batchBytes * Math.max(0, Math.min(1, fraction));
    const percent = totalBytes > 0 ? Math.floor(sentBytes / totalBytes * 100) : 0;
    previousProgress = Math.max(previousProgress, Math.min(99, percent));
    options.onProgress?.(previousProgress);
  };
  options.onProgress?.(0);
  try {
    while (batches.length) {
      cancelled(options.signal);
      const batch = batches.shift()!;
      let response: UploadResult | undefined;
      for (let attempt = 0; !response; attempt++) {
        cancelled(options.signal);
        try { response = await send(batch, fraction => progress(batch, fraction)); }
        catch (error) {
          cancelled(options.signal);
          if (error instanceof UploadRequestError && error.status === 429 && attempt < 3) {
            await wait(error.retryAfterMs ?? Math.min(10_000, 2000 * 2 ** attempt), options.signal); continue;
          }
          // A 413 means this request was not committed. Do not replay network/5xx failures:
          // the server may already have saved those songs before the response was lost.
          if (error instanceof UploadRequestError && error.status === 413 && !/\b(room|remaining|storage)\b/i.test(error.message)) {
            if (batch.length > 1) {
              const middle = Math.ceil(batch.length / 2); batches.unshift(batch.slice(0, middle), batch.slice(middle));
            } else { rejected.push(`${batch[0].name.slice(0, 200)}: File exceeds the upload limit.`); completedBytes += batch[0].size; }
            break;
          }
          throw error;
        }
      }
      if (response) {
        if (!Number.isInteger(response.uploaded) || response.uploaded < 0 || response.uploaded > batch.length ||
          !Array.isArray(response.rejected) || response.rejected.some(value => typeof value !== 'string') ||
          response.uploaded + response.rejected.length !== batch.length) throw new Error('Unexpected upload response. Check the library before uploading these songs again.');
        uploaded += response.uploaded; rejected.push(...response.rejected); completedBytes += batch.reduce((total, file) => total + file.size, 0);
      }
      progress([], 0);
    }
    cancelled(options.signal); options.onProgress?.(100);
    return { uploaded, rejected };
  } catch (error) {
    if ((error as Error).name === 'AbortError') throw error;
    const detail = error instanceof Error ? error.message : 'Upload failed.';
    throw new Error(`${uploaded ? `${uploaded} ${uploaded === 1 ? 'track was' : 'tracks were'} added before uploading stopped. ` : ''}${detail}`);
  }
}
