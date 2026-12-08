/**
 * Todo 21: serves the static export (web/out) on 127.0.0.1:$WEB and forwards /api/* to the fork API, the same rewrite
 * vercel.json does in production ("/api/:path*" -> API host). Static rules mirror vercel.json: trailing-slash pages,
 * Cache-Control no-store on /dashboard/. Started by scripts/fork/web-up.sh (tracked PID, never pkill).
 */
import { existsSync, statSync } from 'node:fs';
import { join, normalize } from 'node:path';

const port = Number(process.env.WEB ?? 8860);
const api = `http://127.0.0.1:${process.env.API ?? 8850}`;
const root = process.env.WEB_ROOT ?? join(import.meta.dir, '../../web/out');

function filePath(pathname: string): string | null {
  const clean = normalize(decodeURIComponent(pathname)).replace(/^(\.\.[/\\])+/, '');
  const abs = join(root, clean);
  if (!abs.startsWith(root)) return null;
  if (existsSync(abs) && statSync(abs).isFile()) return abs;
  const idx = join(abs, 'index.html');
  if (existsSync(idx)) return idx;
  return null;
}

Bun.serve({
  hostname: '127.0.0.1',
  port,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname.startsWith('/api/')) {
      const target = `${api}${url.pathname.slice(4)}${url.search}`;
      const headers = new Headers(req.headers);
      headers.delete('host');
      const res = await fetch(target, { method: req.method, headers, body: req.body, redirect: 'manual' });
      return new Response(res.body, { status: res.status, headers: res.headers });
    }
    const f = filePath(url.pathname);
    if (!f) {
      const nf = join(root, '404.html');
      return new Response(existsSync(nf) ? Bun.file(nf) : 'not found', { status: 404 });
    }
    // a page without its trailing slash goes to the slash form (trailingSlash: true)
    if (f.endsWith('index.html') && !url.pathname.endsWith('/') && url.pathname !== '/index.html')
      return Response.redirect(`${url.origin}${url.pathname}/${url.search}`, 308);
    const headers: Record<string, string> = {};
    if (url.pathname.startsWith('/dashboard')) headers['Cache-Control'] = 'no-store';
    else if (url.pathname.startsWith('/_next/static/')) headers['Cache-Control'] = 'public, max-age=31536000, immutable';
    return new Response(Bun.file(f), { headers });
  },
});
console.log(`web server on http://localhost:${port} -> API ${api}`);
