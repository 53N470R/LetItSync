import { createClient } from '@libsql/client';
import { S3Client, DeleteObjectCommand, GetObjectCommand, HeadBucketCommand, HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';

function required(key: string): string {
  const value = process.env[key]?.trim();
  if (!value) throw new Error(`Missing server configuration: ${key}`);
  return value;
}

export class TursoB2 {
  readonly mediaOrigin: string;
  private readonly bucket: string;
  private readonly objects: S3Client;
  private readonly database: ReturnType<typeof createClient>;

  constructor() {
    const endpoint = new URL(required('B2_S3_ENDPOINT'));
    const host = /^s3\.([a-z0-9-]+)\.backblazeb2\.com$/.exec(endpoint.hostname);
    if (!host || endpoint.protocol !== 'https:' || endpoint.username || endpoint.password ||
        endpoint.port || endpoint.pathname !== '/' || endpoint.search || endpoint.hash) throw new Error('Expected a regional Backblaze B2 S3 endpoint.');
    this.mediaOrigin = endpoint.origin;
    this.bucket = required('B2_BUCKET');
    if (!/^[a-z0-9][a-z0-9-]{4,61}[a-z0-9]$/.test(this.bucket)) throw new Error('Invalid B2_BUCKET.');
    const databaseUrl = new URL(required('TURSO_DATABASE_URL'));
    if (!['https:', 'libsql:'].includes(databaseUrl.protocol) || !databaseUrl.hostname.endsWith('.turso.io') ||
        databaseUrl.username || databaseUrl.password || databaseUrl.port || databaseUrl.pathname !== '' && databaseUrl.pathname !== '/' ||
        databaseUrl.search || databaseUrl.hash) throw new Error('Expected a hosted Turso database URL.');
    this.objects = new S3Client({
      endpoint: this.mediaOrigin, region: host[1], forcePathStyle: true,
      credentials: { accessKeyId: required('B2_KEY_ID'), secretAccessKey: required('B2_APPLICATION_KEY') },
      requestChecksumCalculation: 'WHEN_REQUIRED',
    });
    this.database = createClient({ url: databaseUrl.href, authToken: required('TURSO_AUTH_TOKEN') });
  }

  async open() {
    await this.objects.send(new HeadBucketCommand({ Bucket: this.bucket }), { abortSignal: AbortSignal.timeout(20_000) });
    await this.database.execute('CREATE TABLE IF NOT EXISTS rooms (code TEXT PRIMARY KEY, data TEXT NOT NULL)');
  }

  async rooms(after: string) {
    const result = await this.database.execute({ sql: 'SELECT code, data FROM rooms WHERE code > ? ORDER BY code LIMIT 25', args: [after] });
    return result.rows.map(row => {
      if (typeof row.code !== 'string' || typeof row.data !== 'string') throw new Error('Invalid Turso room record.');
      return { code: row.code, data: row.data };
    });
  }

  async save(batch: [string, string][]) {
    await this.database.batch(batch.map(([code, data]) => ({
      sql: 'INSERT INTO rooms (code, data) VALUES (?, ?) ON CONFLICT(code) DO UPDATE SET data=excluded.data',
      args: [code, data],
    })), 'write');
  }

  async assertRoomCodesAvailable(codes: string[]) {
    const existing = await this.database.batch(codes.map(code => ({
      sql: 'SELECT code FROM rooms WHERE code = ?',
      args: [code],
    })), 'read');
    if (existing.some(result => result.rows.length)) throw new Error('An imported room code already exists. Resolve conflicts before importing.');
  }

  async importRooms(batch: [string, string][]) {
    await this.database.batch(batch.map(([code, data]) => ({
      sql: 'INSERT INTO rooms (code, data) VALUES (?, ?)',
      args: [code, data],
    })), 'write');
  }

  async hasObject(filename: string) {
    try {
      await this.objects.send(new HeadObjectCommand({ Bucket: this.bucket, Key: filename }), { abortSignal: AbortSignal.timeout(20_000) });
      return true;
    } catch (error) {
      if ((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404) return false;
      throw error;
    }
  }

  async put(filename: string, path: string, mime: string, signal?: AbortSignal) {
    const { size } = await stat(path);
    const body = createReadStream(path);
    const deadline = AbortSignal.timeout(120_000);
    try {
      await this.objects.send(new PutObjectCommand({
        Bucket: this.bucket, Key: filename, Body: body, ContentLength: size, ContentType: mime,
        CacheControl: 'private, no-store, max-age=0',
      }), { abortSignal: signal ? AbortSignal.any([signal, deadline]) : deadline });
    } finally { body.destroy(); }
  }

  async remove(filename: string) {
    await this.objects.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: filename }), { abortSignal: AbortSignal.timeout(20_000) });
  }

  download(filename: string) {
    return getSignedUrl(this.objects, new GetObjectCommand({ Bucket: this.bucket, Key: filename }), { expiresIn: 300 });
  }

  close() {
    this.database.close();
    this.objects.destroy();
  }
}
