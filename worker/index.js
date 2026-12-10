// ReelVault site Worker.
// Requires Sign in with Freebuff, keeps each account's library in D1,
// keeps each account's backups in R2, and answers the phone share target.

import { createFreebuffAuth, isSameOriginRequest } from '@freebuff/auth';

const VAULT_MAX_BYTES = 900000;
const FILE_MAX_BYTES = 5 * 1024 * 1024;
const FILE_NAME = /^[A-Za-z0-9._-]{1,120}$/;
const PUBLIC_PATHS = new Set(['/icon-512.png', '/manifest.webmanifest', '/sw.js']);

let schemaReady = false;
let cached = null;

function appFor(env) {
  const key = `${env.APP_ORIGIN}|${env.FREEBUFF_CLIENT_ID}|${env.FREEBUFF_ISSUER || ''}`;
  if (cached && cached.key === key) return cached;
  const auth = createFreebuffAuth({
    clientId: env.FREEBUFF_CLIENT_ID,
    issuer: env.FREEBUFF_ISSUER,
    baseUrl: env.APP_ORIGIN,
  });
  const wrapped = auth.wrap((request) => handle(request, env, auth));
  cached = { key, wrapped };
  return cached;
}

export default {
  fetch(request, env) {
    return appFor(env).wrapped(request, env);
  },
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'private, no-store' },
  });
}

async function ensureSchema(db) {
  if (schemaReady) return;
  await db
    .prepare('CREATE TABLE IF NOT EXISTS vault (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL)')
    .run();
  await db.prepare('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)').run();
  schemaReady = true;
}

async function sha256(value) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function ownerPrefix(sub) {
  return 'files/' + (await sha256(sub)).slice(0, 32) + '/';
}

async function handle(request, env, auth) {
  const url = new URL(request.url);

  if (url.pathname === '/signin') return signInPage(request, env, auth, url);

  if (request.method === 'POST' && url.pathname.replace(/\/$/, '').endsWith('/share-target')) {
    return shareTarget(request, url);
  }

  if (PUBLIC_PATHS.has(url.pathname)) return env.ASSETS.fetch(request);

  const user = await auth.getUser(request);
  if (!user) {
    if (url.pathname.startsWith('/api/')) return json({ error: 'Sign in required' }, 401);
    const back = url.pathname + url.search;
    return Response.redirect(new URL('/signin?returnTo=' + encodeURIComponent(back), url).href, 303);
  }

  if (url.pathname === '/api/vault') return vaultRoutes(request, url, env, user.sub);
  if (url.pathname.startsWith('/api/files')) return fileRoutes(request, url, env, user.sub);
  if (url.pathname.startsWith('/api/')) return json({ error: 'Not found' }, 404);

  return env.ASSETS.fetch(request);
}

function shareTarget(request, url) {
  return request.formData().then(
    (form) => {
      const raw = [form.get('url'), form.get('text'), form.get('title')].filter(Boolean).join(' ');
      return redirectShare(url, raw);
    },
    () => redirectShare(url, url.search)
  );
}

function redirectShare(url, raw) {
  const target = new URL('/', url);
  const match = String(raw).match(/https?:\/\/\S+/);
  if (match) {
    target.searchParams.set('shared', match[0].replace(/[),.;]+$/, ''));
    const hint = String(raw)
      .replace(/https?:\/\/\S+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200);
    if (hint) target.searchParams.set('text', hint);
  }
  return Response.redirect(target.href, 303);
}

async function vaultRoutes(request, url, env, sub) {
  const db = env.DB;
  await ensureSchema(db);

  if (request.method === 'GET') {
    const row = await db.prepare('SELECT data, updated_at FROM vault WHERE id = ?').bind(sub).first();
    if (!row) return json({ overlay: null, updatedAt: null });
    let overlay = null;
    try {
      overlay = JSON.parse(row.data);
    } catch (_) {
      overlay = null;
    }
    return json({ overlay, updatedAt: row.updated_at });
  }

  if (request.method === 'PUT' || request.method === 'POST') {
    if (!isSameOriginRequest(request, env.APP_ORIGIN)) return json({ error: 'Bad origin' }, 403);
    const text = await request.text();
    if (!text || text.length > VAULT_MAX_BYTES) {
      return json({ error: 'The library change set is too large to store' }, 413);
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (_) {
      return json({ error: 'Body is not JSON' }, 400);
    }
    const overlay = parsed && parsed.overlay ? parsed.overlay : parsed;
    if (!overlay || typeof overlay !== 'object' || Array.isArray(overlay)) {
      return json({ error: 'overlay must be an object' }, 400);
    }
    const updatedAt = new Date().toISOString();
    await db
      .prepare(
        'INSERT INTO vault (id, data, updated_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at'
      )
      .bind(sub, JSON.stringify(overlay), updatedAt)
      .run();
    return json({ ok: true, updatedAt });
  }

  return json({ error: 'Method not allowed' }, 405);
}

async function fileRoutes(request, url, env, sub) {
  const files = env.FILES;
  const prefix = await ownerPrefix(sub);

  if (url.pathname === '/api/files') {
    if (request.method === 'GET') {
      const listed = await files.list({ prefix, limit: 100 });
      const items = listed.objects
        .map((o) => ({
          key: o.key.slice(prefix.length),
          size: o.size,
          uploaded: o.uploaded && o.uploaded.toISOString(),
        }))
        .filter((o) => FILE_NAME.test(o.key))
        .sort((a, b) => String(b.uploaded).localeCompare(String(a.uploaded)));
      return json({ files: items });
    }
    if (request.method === 'POST') {
      if (!isSameOriginRequest(request, env.APP_ORIGIN)) return json({ error: 'Bad origin' }, 403);
      const name = url.searchParams.get('key') || '';
      if (!FILE_NAME.test(name)) return json({ error: 'Bad file name' }, 400);
      const text = await request.text();
      if (!text.length || text.length > FILE_MAX_BYTES) {
        return json({ error: 'File is empty or too large' }, 413);
      }
      await files.put(prefix + name, text, {
        httpMetadata: { contentType: 'application/json; charset=utf-8' },
      });
      return json({ ok: true, key: name });
    }
    return json({ error: 'Method not allowed' }, 405);
  }

  if (url.pathname === '/api/files/item') {
    const name = url.searchParams.get('key') || '';
    if (!FILE_NAME.test(name)) return json({ error: 'Bad file name' }, 400);
    const key = prefix + name;

    if (request.method === 'GET') {
      const object = await files.get(key);
      if (!object) return json({ error: 'Not found' }, 404);
      return new Response(object.body, {
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'private, no-store' },
      });
    }
    if (request.method === 'DELETE') {
      if (!isSameOriginRequest(request, env.APP_ORIGIN)) return json({ error: 'Bad origin' }, 403);
      await files.delete(key);
      return json({ ok: true });
    }
    return json({ error: 'Method not allowed' }, 405);
  }

  return json({ error: 'Not found' }, 404);
}

function esc(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function signInPage(request, env, auth, url) {
  const rawReturn = url.searchParams.get('returnTo') || '/';
  const returnTo = rawReturn.startsWith('/') && !rawReturn.startsWith('//') ? rawReturn : '/';
  let user = null;
  try {
    user = await auth.getUser(request);
  } catch (_) {
    user = null;
  }

  const label = user ? esc(user.name || user.email || 'your Freebuff account') : '';
  const body = user
    ? `<p class="text-sm text-slate-600">You are signed in as <strong>${label}</strong>.</p>
       <form method="post" action="/auth/freebuff/signout" class="mt-4">
         <button type="submit" class="px-4 py-2 rounded-lg bg-indigo-600 text-white text-sm font-medium">Sign out</button>
       </form>`
    : `<a class="inline-block px-4 py-2.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-medium" href="/auth/freebuff/signin?returnTo=${encodeURIComponent(returnTo)}">Sign in with Freebuff</a>`;

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
<title>Sign in — ReelVault</title>
<meta name="robots" content="noindex" />
<script src="https://cdn.tailwindcss.com/3.4.17"></script>
</head>
<body class="bg-slate-50 min-h-screen flex items-center justify-center p-6">
  <main class="bg-white rounded-2xl shadow border border-slate-200 max-w-sm w-full p-6 text-center">
    <div class="w-12 h-12 rounded-xl bg-indigo-600 text-white font-bold flex items-center justify-center mx-auto mb-4">RV</div>
    <h1 class="text-lg font-bold text-slate-900">ReelVault is private</h1>
    <p class="mt-2 text-sm text-slate-600">Sign in with Freebuff to open your saved library.</p>
    <div class="mt-5">${body}</div>
  </main>
</body>
</html>`;

  return new Response(html, {
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'private, no-store' },
  });
}
