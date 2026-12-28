#!/usr/bin/env node
// Tiny zero-dep HTTP server for the Qaira sample-web-app. Serves
// static HTML/JS/CSS from ./public and exposes a small in-memory
// JSON API at /api/* for login/signup/todos so the sample-openapi-spec
// can be exercised against the same process.
//
// Why no Next.js / Express / Fastify: the BuildPlan calls for a
// stranger-friendly demo, and adding an entire framework's install +
// build step turns "5 minutes to running Qaira against a real app"
// into 20 minutes of npm install. node:http + static files is enough
// to demonstrate every Qaira skill (design.web → write.web → run →
// snapshot → fix) on real DOM with real assertions.

import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { dirname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = resolve(__dirname, 'public');
const PORT = Number.parseInt(process.env['PORT'] ?? '3000', 10);

// In-memory state — resets every time the server restarts. Plenty for
// a sample app; Qaira workflows write their own seeded state in their
// generated tests.
const users = new Map(); // email → { password, todos: [] }
let todoSeq = 1;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function jsonResponse(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf-8');
      if (raw.length === 0) return resolveBody({});
      try {
        resolveBody(JSON.parse(raw));
      } catch (err) {
        rejectBody(err);
      }
    });
    req.on('error', rejectBody);
  });
}

async function handleApi(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean);
  // /api/health — useful for `qaira doctor` integrations and as a
  // pre-flight for snapshot-check workflows. Always 200; reports
  // the in-memory user/todo counts so monitoring can spot a server
  // restart between captures.
  if (req.method === 'GET' && parts[1] === 'health') {
    let totalTodos = 0;
    for (const u of users.values()) totalTodos += u.todos.length;
    return jsonResponse(res, 200, {
      ok: true,
      service: 'qaira-sample-web-app',
      users: users.size,
      todos: totalTodos,
      uptimeSeconds: Math.round(process.uptime()),
    });
  }
  // /api/signup
  if (req.method === 'POST' && parts[1] === 'signup') {
    const body = await readBody(req).catch(() => null);
    if (!body || typeof body.email !== 'string' || typeof body.password !== 'string') {
      return jsonResponse(res, 400, { error: 'email + password required' });
    }
    if (!body.email.includes('@')) return jsonResponse(res, 400, { error: 'invalid email' });
    if (body.password.length < 6)
      return jsonResponse(res, 400, { error: 'password must be ≥ 6 chars' });
    if (users.has(body.email)) return jsonResponse(res, 409, { error: 'user already exists' });
    users.set(body.email, { password: body.password, todos: [] });
    return jsonResponse(res, 201, { email: body.email });
  }
  // /api/login
  if (req.method === 'POST' && parts[1] === 'login') {
    const body = await readBody(req).catch(() => null);
    if (!body || typeof body.email !== 'string' || typeof body.password !== 'string') {
      return jsonResponse(res, 400, { error: 'email + password required' });
    }
    const u = users.get(body.email);
    if (!u || u.password !== body.password)
      return jsonResponse(res, 401, { error: 'invalid credentials' });
    return jsonResponse(res, 200, { email: body.email, token: `tok-${body.email}` });
  }
  // /api/todos (list/create) — uses ?email= for "auth"; production
  // would use a real session. Keep it boring.
  if (parts[1] === 'todos') {
    const email = url.searchParams.get('email');
    if (!email || !users.has(email)) return jsonResponse(res, 401, { error: 'not signed in' });
    const u = users.get(email);
    if (req.method === 'GET') return jsonResponse(res, 200, { todos: u.todos });
    if (req.method === 'POST') {
      const body = await readBody(req).catch(() => null);
      if (!body || typeof body.title !== 'string' || body.title.trim().length === 0) {
        return jsonResponse(res, 400, { error: 'title required' });
      }
      const todo = { id: todoSeq++, title: body.title.trim(), done: false };
      u.todos.push(todo);
      return jsonResponse(res, 201, todo);
    }
  }
  return jsonResponse(res, 404, { error: 'not found' });
}

async function handleStatic(req, res, url) {
  // Default to /login.html for "/" — keeps the demo flow obvious.
  let filePath = url.pathname === '/' ? '/login.html' : url.pathname;
  // Naive path-traversal guard.
  filePath = normalize(filePath).replace(/^[/\\]+/, '');
  const abs = join(PUBLIC_DIR, filePath);
  if (!abs.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('forbidden');
    return;
  }
  try {
    const s = await stat(abs);
    if (!s.isFile()) throw new Error('not a file');
    const ext = abs.slice(abs.lastIndexOf('.')).toLowerCase();
    const contents = await readFile(abs);
    res.writeHead(200, {
      'content-type': MIME[ext] ?? 'application/octet-stream',
      'cache-control': 'no-store',
    });
    res.end(contents);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://localhost:${PORT}`);
  if (url.pathname.startsWith('/api/')) return handleApi(req, res, url);
  return handleStatic(req, res, url);
});

server.listen(PORT, () => {
  process.stdout.write(`qaira sample-web-app listening on http://localhost:${PORT}\n`);
});

// Graceful shutdown so the self-test script can SIGTERM cleanly.
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    server.close(() => process.exit(0));
  });
}
