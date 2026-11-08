import { parentPort, workerData } from 'node:worker_threads';
import { parseFromTokenizer } from 'music-metadata';
import { fromFile } from 'strtok3';
import { validateArtwork } from './media-validation.js';

try {
  const tokenizer = await fromFile(workerData.path);
  // Check file-controlled token lengths before strtok3 allocates their buffers.
  // Worker resourceLimits bound the JS heap, not external ArrayBuffers.
  const withinFile = (length: number, position: number) => {
    if (!Number.isSafeInteger(length) || length < 0 || !Number.isSafeInteger(position) || position < 0
      || length > tokenizer.fileInfo.size - position) throw new Error('Invalid audio chunk bounds.');
  };
  const readToken = tokenizer.readToken.bind(tokenizer), peekToken = tokenizer.peekToken.bind(tokenizer);
  tokenizer.readToken = (token, position = tokenizer.position) => { withinFile(token.len, position); return readToken(token, position); };
  tokenizer.peekToken = (token, position = tokenizer.position) => { withinFile(token.len, position); return peekToken(token, position); };
  const metadata = await parseFromTokenizer(tokenizer, { duration: true, skipPostHeaders: true }).finally(() => tokenizer.close());
  const duration = metadata.format.duration;
  if (!metadata.format.codec || !Number.isFinite(duration) || !duration || duration <= 0 || duration > 86400) throw new Error();
  const text = (value: unknown) => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 200) : '';
  const art = metadata.common.picture?.map(picture => ({ ...picture, safe: validateArtwork(picture.format, picture.data) })).find(picture => picture.safe);
  parentPort?.postMessage({ duration, title: text(metadata.common.title), artist: text(metadata.common.artist), album: text(metadata.common.album),
    art: art ? { data: art.data, ...art.safe } : null });
} catch { parentPort?.postMessage({ error: 'Audio metadata is invalid or unsupported.' }); }
