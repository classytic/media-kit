/**
 * A local GCS endpoint over node:http: the JSON API calls GCSProvider makes and the resumable-upload
 * protocol, strict where real GCS is strict (a data PUT must start at the committed offset; a
 * non-final chunk is a multiple of 256 KiB).
 */
import { createHash, randomUUID } from 'node:crypto';
import { CRC32C } from '@google-cloud/storage';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

const QUANTUM = 256 * 1024;

export interface FakeObject {
  data: Buffer;
  contentType: string;
  generation: number;
  publicRead: boolean;
}

export interface RecordedRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  authorization: string | undefined;
  contentRange: string | undefined;
  /** Body bytes the server read (data PUTs and uploads). */
  bytes: number;
}

interface Session {
  id: string;
  bucket: string;
  name: string;
  contentType: string;
  received: Buffer[];
  committed: number;
  done: boolean;
}

export interface FakeGcs {
  url: string;
  objects: Map<string, FakeObject>;
  requests: RecordedRequest[];
  /** Buckets with public access prevention enforced: an ACL grant to allUsers answers 412. */
  publicAccessPrevention: Set<string>;
  /** When set, every JSON API call and session creation must carry this Authorization header (401 otherwise). */
  requireAuthorization: string | undefined;
  /**
   * One plan per coming data PUT, in order: `null` lets that PUT through; a plan reads `afterBytes`
   * of the body, persists `commit` bytes of it (a 256 KiB multiple, as GCS persists), then destroys
   * the socket with no response.
   */
  killUploads(...plans: Array<{ afterBytes: number; commit: number } | null>): void;
  /** The next finished resumable session stores its bytes with the first byte flipped. */
  corruptNextSession: boolean;
  object(bucket: string, name: string): FakeObject | undefined;
  close(): Promise<void>;
}

const keyOf = (bucket: string, name: string) => `${bucket}/${name}`;

function crc32cOf(data: Buffer): string {
  const crc = new CRC32C();
  crc.update(data);
  return crc.toString();
}

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

function apiError(res: ServerResponse, status: number, message: string, reason: string) {
  json(res, status, { error: { code: status, message, errors: [{ message, reason }] } });
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function parseMultipart(body: Buffer, contentType: string): { metadata: Record<string, unknown>; data: Buffer } {
  const boundary = /boundary="?([^";]+)"?/.exec(contentType)?.[1];
  if (!boundary) throw new Error('multipart without boundary');
  const delimiter = Buffer.from(`--${boundary}`);
  const parts: Buffer[] = [];
  let at = body.indexOf(delimiter);
  while (at !== -1) {
    const next = body.indexOf(delimiter, at + delimiter.length);
    if (next === -1) break;
    parts.push(body.subarray(at + delimiter.length + 2, next - 2)); // skip CRLF after delimiter, CRLF before next
    at = next;
  }
  const content = (part: Buffer) => part.subarray(part.indexOf('\r\n\r\n') + 4);
  return { metadata: JSON.parse(content(parts[0]!).toString('utf8')), data: content(parts[1]!) };
}

export async function startFakeGcs(): Promise<FakeGcs> {
  const objects = new Map<string, FakeObject>();
  const sessions = new Map<string, Session>();
  const requests: RecordedRequest[] = [];
  const plans: Array<{ afterBytes: number; commit: number } | null> = [];
  let url = '';

  const metadataOf = (bucket: string, name: string, o: FakeObject) => ({
    kind: 'storage#object',
    bucket,
    name,
    size: String(o.data.length),
    contentType: o.contentType,
    generation: String(o.generation),
    etag: `etag-${o.generation}`,
    updated: new Date().toISOString(),
    md5Hash: createHash('md5').update(o.data).digest('base64'),
    crc32c: crc32cOf(o.data),
  });

  const store = (bucket: string, name: string, contentType: string, data: Buffer) => {
    const previous = objects.get(keyOf(bucket, name));
    const o: FakeObject = { data, contentType, generation: (previous?.generation ?? 0) + 1, publicRead: false };
    objects.set(keyOf(bucket, name), o);
    return o;
  };

  const fake: FakeGcs = {
    url: '',
    objects,
    requests,
    publicAccessPrevention: new Set(),
    requireAuthorization: undefined,
    killUploads: (...next) => {
      plans.push(...next);
    },
    corruptNextSession: false,
    object: (bucket, name) => objects.get(keyOf(bucket, name)),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };

  async function sessionPut(req: IncomingMessage, res: ServerResponse, session: Session, record: RecordedRequest) {
    const range = String(req.headers['content-range'] ?? '');
    const status = /^bytes \*\/(\*|\d+)$/.exec(range);
    const committedRange = () => (session.committed > 0 ? { range: `bytes=0-${session.committed - 1}` } : {});
    const finish = () => {
      session.done = true;
      const bytes = Buffer.concat(session.received);
      if (fake.corruptNextSession && bytes.length > 0) {
        fake.corruptNextSession = false;
        bytes[0] = bytes[0]! ^ 0xff;
      }
      const o = store(session.bucket, session.name, session.contentType, bytes);
      json(res, 200, metadataOf(session.bucket, session.name, o));
    };
    if (session.done) {
      const o = objects.get(keyOf(session.bucket, session.name))!;
      await readBody(req);
      json(res, 200, metadataOf(session.bucket, session.name, o));
      return;
    }
    if (status) {
      await readBody(req);
      if (status[1] !== '*' && Number(status[1]) === session.committed) return finish();
      res.writeHead(308, committedRange());
      res.end();
      return;
    }
    const data = /^bytes (\d+)-(\d+|\*)\/(\*|\d+)$/.exec(range);
    if (!data) {
      await readBody(req);
      return apiError(res, 400, `bad Content-Range: ${range}`, 'invalid');
    }
    const start = Number(data[1]);
    if (start !== session.committed) {
      await readBody(req);
      return apiError(
        res,
        400,
        `Invalid request. The upload offset is ${start} byte(s), but ${session.committed} byte(s) are persisted.`,
        'invalid',
      );
    }
    const kill = plans.shift();
    if (kill) {
      const { afterBytes, commit } = kill;
      const got: Buffer[] = [];
      let n = 0;
      req.on('data', (c: Buffer) => {
        if (n >= afterBytes) return;
        got.push(c);
        n += c.length;
        record.bytes = n;
        if (n >= afterBytes) {
          const persisted = Buffer.concat(got).subarray(0, Math.min(commit, n));
          session.received.push(persisted);
          session.committed += persisted.length;
          req.socket.destroy();
        }
      });
      return;
    }
    const body = await readBody(req);
    record.bytes = body.length;
    const end = data[2] === '*' ? start + body.length - 1 : Number(data[2]);
    if (end - start + 1 !== body.length) return apiError(res, 400, 'Content-Range does not match the body', 'invalid');
    const total = data[3] === '*' ? undefined : Number(data[3]);
    const final = data[2] === '*' || total === end + 1;
    if (!final && body.length % QUANTUM !== 0) {
      return apiError(res, 400, 'A non-final chunk must be a multiple of 256 KiB', 'invalid');
    }
    session.received.push(body);
    session.committed += body.length;
    if (final) return finish();
    res.writeHead(308, committedRange());
    res.end();
  }

  const server = createServer(async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://local');
    const query = Object.fromEntries(u.searchParams);
    const record: RecordedRequest = {
      method: req.method ?? 'GET',
      path: u.pathname,
      query,
      authorization: req.headers.authorization,
      contentRange: req.headers['content-range'] as string | undefined,
      bytes: 0,
    };
    requests.push(record);
    try {
      const upload = /^\/upload\/storage\/v1\/b\/([^/]+)\/o$/.exec(u.pathname);
      const isSessionPut = upload && req.method === 'PUT' && query.upload_id;
      if (fake.requireAuthorization && !isSessionPut && req.headers.authorization !== fake.requireAuthorization) {
        await readBody(req);
        return apiError(res, 401, 'Anonymous caller', 'required');
      }
      if (upload) {
        const bucket = decodeURIComponent(upload[1]!);
        if (req.method === 'POST' && query.uploadType === 'resumable') {
          const meta = (await readBody(req)).toString('utf8');
          const metadata = meta ? (JSON.parse(meta) as { contentType?: string }) : {};
          const name = query.name ?? '';
          const id = randomUUID();
          sessions.set(id, {
            id,
            bucket,
            name,
            contentType:
              metadata.contentType ?? String(req.headers['x-upload-content-type'] ?? 'application/octet-stream'),
            received: [],
            committed: 0,
            done: false,
          });
          const location = `${url}/upload/storage/v1/b/${encodeURIComponent(bucket)}/o?uploadType=resumable&name=${encodeURIComponent(name)}&upload_id=${id}`;
          res.writeHead(200, { location });
          res.end();
          return;
        }
        if (req.method === 'POST' && query.uploadType === 'multipart') {
          const body = await readBody(req);
          record.bytes = body.length;
          const { metadata, data } = parseMultipart(body, String(req.headers['content-type']));
          const name = query.name ?? String(metadata.name);
          const o = store(bucket, name, String(metadata.contentType ?? 'application/octet-stream'), data);
          return json(res, 200, metadataOf(bucket, name, o));
        }
        if (req.method === 'PUT' && query.upload_id) {
          const session = sessions.get(query.upload_id);
          if (!session) {
            await readBody(req);
            return apiError(res, 404, 'No such upload session', 'notFound');
          }
          return await sessionPut(req, res, session, record);
        }
      }
      const rewrite = /^\/storage\/v1\/b\/([^/]+)\/o\/([^/]+)\/rewriteTo\/b\/([^/]+)\/o\/([^/]+)$/.exec(u.pathname);
      if (rewrite && req.method === 'POST') {
        await readBody(req);
        const [, sb, sn, db, dn] = rewrite.map((s) => decodeURIComponent(s ?? ''));
        const src = objects.get(keyOf(sb!, sn!));
        if (!src) return apiError(res, 404, 'No such object', 'notFound');
        const o = store(db!, dn!, src.contentType, Buffer.from(src.data));
        return json(res, 200, {
          kind: 'storage#rewriteResponse',
          done: true,
          objectSize: String(o.data.length),
          totalBytesRewritten: String(o.data.length),
          resource: metadataOf(db!, dn!, o),
        });
      }
      const obj = /^\/storage\/v1\/b\/([^/]+)\/o\/([^/]+)(\/acl)?$/.exec(u.pathname);
      if (obj) {
        const bucket = decodeURIComponent(obj[1]!);
        const name = decodeURIComponent(obj[2]!);
        const o = objects.get(keyOf(bucket, name));
        await readBody(req);
        if (obj[3]) {
          if (req.method !== 'POST') return apiError(res, 405, 'method', 'invalid');
          if (!o) return apiError(res, 404, 'No such object', 'notFound');
          if (fake.publicAccessPrevention.has(bucket)) {
            return apiError(
              res,
              412,
              'Request is prohibited by organization policy: public access prevention is enforced on this bucket.',
              'conditionNotMet',
            );
          }
          o.publicRead = true;
          return json(res, 200, { kind: 'storage#objectAccessControl', entity: 'allUsers', role: 'READER' });
        }
        if (!o) return apiError(res, 404, 'No such object', 'notFound');
        if (req.method === 'DELETE') {
          objects.delete(keyOf(bucket, name));
          res.writeHead(204);
          res.end();
          return;
        }
        if (req.method === 'GET' && query.alt === 'media') {
          const range = /^bytes=(\d+)-(\d+)?$/.exec(String(req.headers.range ?? ''));
          if (range) {
            const start = Number(range[1]);
            const end = range[2] ? Number(range[2]) : o.data.length - 1;
            res.writeHead(206, {
              'content-type': o.contentType,
              'content-range': `bytes ${start}-${end}/${o.data.length}`,
            });
            res.end(o.data.subarray(start, end + 1));
            return;
          }
          res.writeHead(200, { 'content-type': o.contentType, 'content-length': String(o.data.length) });
          res.end(o.data);
          return;
        }
        if (req.method === 'GET') return json(res, 200, metadataOf(bucket, name, o));
      }
      await readBody(req);
      apiError(res, 404, `fake-gcs: no route for ${req.method} ${u.pathname}`, 'notFound');
    } catch (err) {
      if (!res.headersSent) apiError(res, 500, String(err), 'backendError');
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  fake.url = url;
  return fake;
}
