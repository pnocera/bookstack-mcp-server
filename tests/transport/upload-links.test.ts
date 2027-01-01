/**
 * Upload URLs, end to end: tools/call -> signed URL -> PUT -> multipart request to BookStack.
 *
 * The stub parses the multipart body, so these tests prove which bytes, filename and
 * fields BookStack would actually have received.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type Config, ConfigManager, loadHttpTransportConfig } from '../../src/config/manager';
import { createHttpApp } from '../../src/server';
import { resetSharedRateLimiters } from '../../src/utils/rateLimit';

const AUTH = 'upload-inbound-secret-0123456789';
const PUBLIC_URL = 'https://books.example';
const KEY = 'k'.repeat(40);
const TOOL = 'bookstack_uploads_create_url';
const PINNED_ENV = ['BOOKSTACK_BASE_URL', 'BOOKSTACK_API_TOKEN', 'LOG_LEVEL'] as const;

interface StoredUpload {
  path: string;
  filename: string;
  bytes: Buffer;
  fields: Record<string, string>;
}

interface UploadUrl {
  upload_url: string;
  kind: string;
  curl: string;
  expires_at: string;
}

const savedEnv = new Map<string, string | undefined>();
const uploads: StoredUpload[] = [];
const running: Server[] = [];
let config: Config;
let uploadStatus = 200;
/** What BookStack serves back; undefined = the file cannot be read back. */
let served: Buffer | undefined;
let mangle = false;
let unreadable = false;

const bookstack = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  async fetch(request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (request.method === 'GET') {
      if (served && path === '/api/image-gallery/7/data') {
        return new Response(new Uint8Array(served), { headers: { 'content-type': 'image/png' } });
      }
      if (served && path === '/api/attachments/7') {
        return Response.json({ id: 7, content: served.toString('base64') });
      }
      return path === '/api/pages/5'
        ? Response.json({ id: 5, name: 'Page' })
        : Response.json({ error: { code: 404, message: 'Not found' } }, { status: 404 });
    }
    if (uploadStatus !== 200) {
      return Response.json({ error: { code: uploadStatus } }, { status: uploadStatus });
    }
    const fields: Record<string, string> = {};
    let file: File | undefined;
    for (const [key, value] of (await request.formData()).entries()) {
      if (typeof value === 'string') {
        fields[key] = value;
      } else {
        file = value as File;
      }
    }
    if (!file) {
      return Response.json({ error: { code: 422 } }, { status: 422 });
    }
    uploads.push({
      path,
      filename: file.name,
      bytes: Buffer.from(await file.arrayBuffer()),
      fields,
    });
    served = mangle ? Buffer.from('mangled') : uploads.at(-1)?.bytes;
    if (unreadable) {
      served = undefined;
    }
    return Response.json({ id: 7, name: fields.name, url: `${PUBLIC_URL}/uploads/${file.name}` });
  },
});

beforeAll(() => {
  for (const key of PINNED_ENV) {
    savedEnv.set(key, process.env[key]);
  }
  process.env.BOOKSTACK_BASE_URL = `http://127.0.0.1:${bookstack.port}/api`;
  process.env.BOOKSTACK_API_TOKEN = 'id:secret';
  process.env.LOG_LEVEL = 'error';
  config = ConfigManager.getInstance().reload();
});

afterAll(async () => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  ConfigManager.resetInstance();
  await bookstack.stop(true);
});

beforeEach(() => {
  resetSharedRateLimiters();
  uploads.length = 0;
  uploadStatus = 200;
  served = undefined;
  mangle = false;
  unreadable = false;
});

afterEach(async () => {
  await Promise.all(
    running.splice(0).map((server) => new Promise<void>((done) => server.close(() => done())))
  );
});

async function start(env: Record<string, string> = {}) {
  const http = loadHttpTransportConfig({
    MCP_AUTH_TOKEN: AUTH,
    UPLOAD_PUBLIC_URL: `${PUBLIC_URL}/`,
    UPLOAD_SIGNING_KEY: KEY,
    ...env,
  });
  const app = createHttpApp({ config, http });
  const server = await new Promise<Server>((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  running.push(server);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const rpc = async (method: string, params: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${base}/message`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${AUTH}`,
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    // biome-ignore lint/suspicious/noExplicitAny: loose JSON-RPC reply, asserted on below
    return (await response.json()) as any;
  };
  const toolNames = async (headers?: Record<string, string>): Promise<string[]> =>
    (await rpc('tools/list', {}, headers)).result.tools.map((t: { name: string }) => t.name);
  const createUrl = async (args: Record<string, unknown>): Promise<UploadUrl> => {
    const reply = await rpc('tools/call', { name: TOOL, arguments: args });
    expect(reply.error).toBeUndefined();
    return JSON.parse(reply.result.content[0].text);
  };
  // The URL names the public host; send it to the local app instead.
  const put = (url: string, body: Uint8Array | string, headers: Record<string, string> = {}) =>
    fetch(url.replace(PUBLIC_URL, base), { method: 'PUT', body, headers });

  return { base, rpc, toolNames, createUrl, put };
}

describe('upload URL configuration', () => {
  it('is off by default and rejects half a configuration', () => {
    expect(loadHttpTransportConfig({}).uploadLinks).toBeUndefined();
    expect(() => loadHttpTransportConfig({ UPLOAD_PUBLIC_URL: PUBLIC_URL })).toThrow(
      'UPLOAD_SIGNING_KEY'
    );
    expect(() => loadHttpTransportConfig({ UPLOAD_SIGNING_KEY: KEY })).toThrow('UPLOAD_PUBLIC_URL');
    expect(() =>
      loadHttpTransportConfig({ UPLOAD_PUBLIC_URL: PUBLIC_URL, UPLOAD_SIGNING_KEY: 'short' })
    ).toThrow('at least 32');
  });

  it('offers neither tool nor route when unset', async () => {
    const app = await start({ UPLOAD_PUBLIC_URL: '', UPLOAD_SIGNING_KEY: '' });
    expect(await app.toolNames()).not.toContain(TOOL);
    expect((await app.put(`${PUBLIC_URL}/.mcp-upload/a.b`, 'x')).status).toBe(404);
  });

  it('is withheld from callers that bring their own BookStack credential', async () => {
    const app = await start();
    expect(await app.toolNames()).toContain(TOOL);
    expect(await app.toolNames({ 'x-bookstack-token': 'other:token' })).not.toContain(TOOL);
    const reply = await app.rpc(
      'tools/call',
      { name: TOOL, arguments: { uploaded_to: 5, filename: 'a.pdf' } },
      { 'x-bookstack-token': 'other:token' }
    );
    expect(reply.error).toBeDefined();
  });
});

describe('uploading through a URL', () => {
  it('stores an image in the gallery byte for byte, once', async () => {
    const app = await start();
    const photo = randomBytes(12 * 1024 * 1024);
    const grant = await app.createUrl({ uploaded_to: 5, filename: 'photo.JPG', name: 'My [1]' });
    expect(grant.kind).toBe('image');
    expect(grant.upload_url).toStartWith(`${PUBLIC_URL}/.mcp-upload/`);
    expect(grant.curl).toContain(grant.upload_url);

    // Any content type, JSON included: the body must reach BookStack untouched.
    const response = await app.put(grant.upload_url, photo, { 'content-type': 'application/json' });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      kind: 'image',
      id: 7,
      size: photo.length,
      markdown: `![My \\[1\\]](${PUBLIC_URL}/uploads/photo.JPG)`,
    });
    expect(uploads).toHaveLength(1);
    expect(uploads[0]?.path).toBe('/api/image-gallery');
    expect(uploads[0]?.filename).toBe('photo.JPG');
    expect(uploads[0]?.fields).toEqual({ uploaded_to: '5', name: 'My [1]', type: 'gallery' });
    expect(uploads[0]?.bytes.equals(photo)).toBe(true);

    expect((await app.put(grant.upload_url, photo)).status).toBe(403);
    expect(uploads).toHaveLength(1);
  });

  it('stores a PDF as an attachment and keeps its extension when it has a title', async () => {
    const app = await start();
    const grant = await app.createUrl({ uploaded_to: 5, filename: 'a.pdf', name: 'Bill 12.2026' });
    expect(grant.kind).toBe('attachment');
    const response = await app.put(grant.upload_url, '%PDF-1.7');
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      markdown: `[Bill 12.2026](http://127.0.0.1:${bookstack.port}/attachments/7)`,
    });
    expect(uploads[0]).toMatchObject({
      path: '/api/attachments',
      filename: 'a.pdf',
      fields: { uploaded_to: '5', name: 'Bill 12.2026' },
    });
  });

  // One file per test: every upload is three BookStack calls, and the rate limit is real.
  it.each(['a.png', 'a.pdf'])(
    'returns the checksum of %s as stored, not as sent',
    async (filename) => {
      const app = await start();
      const sha = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex');
      const bytes = randomBytes(4096);
      const upload = async () => {
        const { upload_url } = await app.createUrl({ uploaded_to: 5, filename });
        const response = await app.put(upload_url, bytes);
        expect(response.status).toBe(201);
        return ((await response.json()) as { sha256: string | null }).sha256;
      };
      expect(await upload()).toBe(sha(bytes));
      mangle = true;
      expect(await upload()).toBe(sha('mangled'));
      unreadable = true;
      expect(await upload()).toBeNull();
    }
  );

  it('can attach an image as a file, but not put a PDF in the gallery', async () => {
    const app = await start();
    const grant = await app.createUrl({ uploaded_to: 5, filename: 'a.png', kind: 'attachment' });
    expect(grant.kind).toBe('attachment');
    const reply = await app.rpc('tools/call', {
      name: TOOL,
      arguments: { uploaded_to: 5, filename: 'a.pdf', kind: 'image' },
    });
    expect(reply.error.message).toContain('image gallery only accepts');
  });

  it('refuses unknown pages and unusable filenames before any upload', async () => {
    const app = await start();
    for (const args of [
      { uploaded_to: 99, filename: 'a.pdf' },
      { uploaded_to: 5, filename: '../a.pdf' },
      { uploaded_to: 5, filename: 'noextension' },
    ]) {
      expect((await app.rpc('tools/call', { name: TOOL, arguments: args })).error).toBeDefined();
    }
  });

  it('rejects tampered, empty and oversized uploads without using up the URL', async () => {
    const app = await start({ UPLOAD_MAX_BYTES: '1024' });
    const { upload_url } = await app.createUrl({ uploaded_to: 5, filename: 'a.pdf' });
    const [payload = '', signature] = upload_url.split('/').pop()?.split('.') ?? [];
    const grant = JSON.parse(Buffer.from(payload, 'base64url').toString());
    const forged = Buffer.from(JSON.stringify({ ...grant, page: 6 })).toString('base64url');
    for (const token of [`${forged}.${signature}`, payload, 'x.y']) {
      expect((await app.put(`${PUBLIC_URL}/.mcp-upload/${token}`, 'x')).status).toBe(403);
    }
    expect((await app.put(upload_url, new Uint8Array(2048))).status).toBe(413);
    expect((await app.put(upload_url, '')).status).toBe(400);
    expect(uploads).toHaveLength(0);
    expect((await app.put(upload_url, '%PDF')).status).toBe(201);
  });

  it('rejects an expired URL', async () => {
    const app = await start({ UPLOAD_URL_TTL_SECONDS: '1' });
    const { upload_url } = await app.createUrl({ uploaded_to: 5, filename: 'a.pdf' });
    await Bun.sleep(1100);
    const response = await app.put(upload_url, '%PDF');
    expect(response.status).toBe(403);
    expect(await response.text()).toContain('expired');
  });

  it('allows a retry after a refusal, but not after an unclear failure', async () => {
    const app = await start();
    const { upload_url } = await app.createUrl({ uploaded_to: 5, filename: 'a.pdf' });
    uploadStatus = 422;
    expect((await app.put(upload_url, '%PDF')).status).toBe(422);
    uploadStatus = 500;
    expect((await app.put(upload_url, '%PDF')).status).toBe(502);
    uploadStatus = 200;
    expect((await app.put(upload_url, '%PDF')).status).toBe(403);
    expect(uploads).toHaveLength(0);
  });
});
