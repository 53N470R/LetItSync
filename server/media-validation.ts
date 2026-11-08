const types: Record<string, string> = { '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.mp4': 'audio/mp4', '.aac': 'audio/aac', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.flac': 'audio/flac', '.aiff': 'audio/aiff', '.aif': 'audio/aiff', '.opus': 'audio/ogg', '.webm': 'audio/webm' };
export const audioExtensions = new Set(Object.keys(types));
export function validateAudioHeader(data: Buffer, extension: string, declaredMime: string): string {
  const mime = types[extension];
  const aliases: Record<string, string[]> = { 'audio/mp4': ['video/mp4', 'audio/x-m4a'], 'audio/wav': ['audio/x-wav', 'audio/wave'], 'audio/aiff': ['audio/x-aiff'], 'audio/ogg': ['application/ogg', 'audio/opus'], 'audio/flac': ['audio/x-flac'], 'audio/aac': ['audio/x-aac'], 'audio/webm': ['video/webm'] };
  if (!mime || ![mime, 'application/octet-stream', ...(aliases[mime] || [])].includes(declaredMime.toLowerCase())) throw new Error('Audio extension and MIME do not match.');
  const text = (at: number, n: number) => data.toString('ascii', at, at + n);
  const frame = data.length > 2 && data[0] === 0xff && (data[1] & 0xe0) === 0xe0;
  const valid = mime === 'audio/mpeg' ? text(0, 3) === 'ID3' || frame
    : mime === 'audio/aac' ? text(0, 4) === 'ADIF' || frame
    : mime === 'audio/mp4' ? text(4, 4) === 'ftyp'
    : mime === 'audio/wav' ? ['RIFF', 'RF64'].includes(text(0, 4)) && text(8, 4) === 'WAVE'
    : mime === 'audio/ogg' ? text(0, 4) === 'OggS'
    : mime === 'audio/flac' ? text(0, 4) === 'fLaC' || text(0, 3) === 'ID3'
    : mime === 'audio/aiff' ? text(0, 4) === 'FORM' && ['AIFF', 'AIFC'].includes(text(8, 4))
    : data.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
  if (!valid) throw new Error('This file is not a supported audio container.');
  return mime;
}
export function validateArtwork(format: string, bytes: Uint8Array): { mime: string; extension: string } | null {
  const data = Buffer.from(bytes);
  if (data.length < 16 || data.length > 2_000_000) return null;
  let width = 0, height = 0;
  if (format === 'image/png' && data.length >= 24 && data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) && data.toString('ascii', 12, 16) === 'IHDR') {
    width = data.readUInt32BE(16); height = data.readUInt32BE(20);
  } else if (format === 'image/jpeg' && data[0] === 0xff && data[1] === 0xd8) {
    let at = 2;
    while (at + 9 < data.length) {
      if (data[at] !== 0xff) break;
      const marker = data[at + 1]; const size = data.readUInt16BE(at + 2);
      if (size < 2 || at + 2 + size > data.length) break;
      if ([0xc0, 0xc1, 0xc2].includes(marker)) { height = data.readUInt16BE(at + 5); width = data.readUInt16BE(at + 7); break; }
      at += size + 2;
    }
  } else if (format === 'image/webp' && data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP') {
    const kind = data.toString('ascii', 12, 16);
    if (kind === 'VP8X' && data.length >= 30 && !(data[20] & 2)) { width = data.readUIntLE(24, 3) + 1; height = data.readUIntLE(27, 3) + 1; }
    else if (kind === 'VP8 ' && data.length >= 30 && data.subarray(23, 26).equals(Buffer.from([0x9d, 0x01, 0x2a]))) { width = data.readUInt16LE(26) & 0x3fff; height = data.readUInt16LE(28) & 0x3fff; }
    else if (kind === 'VP8L' && data.length >= 25 && data[20] === 0x2f) { const bits = data.readUInt32LE(21); width = (bits & 0x3fff) + 1; height = ((bits >>> 14) & 0x3fff) + 1; }
  }
  if (!width || !height || width > 8192 || height > 8192 || width * height > 16_000_000) return null;
  return { mime: format, extension: format === 'image/png' ? 'png' : format === 'image/webp' ? 'webp' : 'jpg' };
}
