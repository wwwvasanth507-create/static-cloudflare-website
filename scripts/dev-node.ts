import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { handleApiRequest } from '../src/index.ts';
import type { Env } from '../src/types.ts';
import { MemoryR2Bucket } from '../test/helpers/mock-r2.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(__dirname, '..', 'public');

const MIME_MAP: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

const env: Env = {
  APP_NAME: 'EdgeKart Marketplace (Node Preview)',
  PRIMARY_ACCOUNT_ID: 'cf-account-primary',
  R2_BUCKET_1: new MemoryR2Bucket() as unknown as R2Bucket,
};

const port = Number(process.env.PORT || 8787);

const server = http.createServer(async (req, res) => {
  const origin = `http://127.0.0.1:${port}`;
  const reqUrl = new URL(req.url || '/', origin);

  if (reqUrl.pathname.startsWith('/api/')) {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = chunks.length > 0 && req.method !== 'GET' && req.method !== 'HEAD' ? Buffer.concat(chunks) : undefined;
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === 'string') headers.set(k, v);
    }
    const workerReq = new Request(reqUrl.toString(), {
      method: req.method,
      headers,
      body,
    });
    const workerRes = await handleApiRequest(workerReq, env);
    const outHeaders: Record<string, string> = {};
    workerRes.headers.forEach((value, key) => {
      outHeaders[key] = value;
    });
    res.writeHead(workerRes.status, outHeaders);
    res.end(Buffer.from(await workerRes.arrayBuffer()));
    return;
  }

  const relPath = reqUrl.pathname === '/' ? 'index.html' : reqUrl.pathname.replace(/^\/+/, '');
  const resolved = path.resolve(publicDir, relPath);
  if (!resolved.startsWith(publicDir)) {
    res.writeHead(403).end('Forbidden');
    return;
  }

  try {
    const data = await fs.readFile(resolved);
    const ext = path.extname(resolved);
    res.writeHead(200, { 'Content-Type': MIME_MAP[ext] || 'application/octet-stream' });
    res.end(data);
  } catch {
    const index = await fs.readFile(path.join(publicDir, 'index.html'));
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(index);
  }
});

server.listen(port, '127.0.0.1', () => {
  console.log(`EdgeKart Node preview server running at http://127.0.0.1:${port}`);
});
