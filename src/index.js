import 'dotenv/config';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { createAddon, manifest } from './addon.js';
import { createClient, codeOf } from './filelist.js';
import { createTorbox } from './torbox.js';

const page = readFileSync(new URL('./setup.html', import.meta.url));
const script = readFileSync(new URL('./setup.js', import.meta.url));
const equal = (a,b) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export function buildServer(env = process.env, request = fetch) {
  const token = env.ADDON_TOKEN?.trim() || '';
  const enabled = token.length >= 24 && token !== env.FILELIST_PASSKEY?.trim();
  const route = mode => createHmac('sha256', token).update('stremio/v1/' + mode).digest('base64url');
  const secure = route('https');
  const mixed = route('http-allowed');
  const addon = createAddon(createClient(env, request), env, createTorbox(env, request));

  return createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    function send(status, value, mime = 'application/json') {
      res.writeHead(status, { 'Content-Type': mime + '; charset=utf-8' });
      res.end(Buffer.isBuffer(value) ? value : JSON.stringify(value));
    }
    const missing = () => send(404, { error: 'not_found' });
    try {
      if (!req.url.startsWith('/') || req.url.length > 2048) return missing();
      const url = new URL(req.url, 'http://localhost');
      const path = url.pathname;
      if (path === '/check') {
        if (req.method !== 'POST') return missing();
        if (!enabled) return send(503, { error: 'token_missing' });
        if (!equal(req.headers.authorization || '', 'Bearer ' + token)) return send(401, { error: 'wrong_token' });
        const torbox = await addon.check();
        const code = url.searchParams.get('http') === '1' ? mixed : secure;
        return send(200, { path: '/' + code + '/manifest.json', last: addon.last, torbox });
      }
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      if (req.method === 'OPTIONS') return send(204, null);
      if (!['GET','HEAD'].includes(req.method)) return send(405, { error: 'method' });
      if (path === '/' || path === '/configure') return send(200, page, 'text/html');
      if (path === '/setup.js') return send(200, script, 'text/javascript');
      if (path === '/healthz') return send(200, { version: manifest.version, ready: enabled });
      // Keep the original health check working during a Blueprint upgrade.
      if (path === '/manifest.json') return send(200, {
        ...manifest, behaviorHints: { configurable: true, configurationRequired: true }
      });
      const [, code, ...parts] = path.split('/');
      if (!enabled) return missing();
      const allowHttp = equal(code, mixed);
      if (!allowHttp && !equal(code, secure)) return missing();
      if (parts.length === 1 && parts[0] === 'manifest.json') return send(200, manifest);
      if (parts[0] === 'play') {
        // /<code>/play/<filelist id>/<file index>[/<file name>] -> 302 to a TorBox CDN link
        if (parts.length < 3 || parts.length > 4) return missing();
        const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
        const target = await addon.play(parts[1], parts[2], ip);
        res.writeHead(302, { Location: target });
        return res.end();
      }
      const [kind, type, rawId, rawExtra] = parts;
      if (!['catalog','stream','meta'].includes(kind) || parts.length < 3 || parts.length > 4 ||
          !path.endsWith('.json') || req.method !== 'GET') return missing();
      const id = decodeURIComponent(rawExtra ? rawId : rawId.slice(0, -5));
      const extra = new URLSearchParams(rawExtra?.slice(0, -5) || url.search);
      const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
      const origin = (env.PUBLIC_URL || env.RENDER_EXTERNAL_URL || proto + '://' + req.headers.host).replace(/\/+$/, '');
      const data = await addon.resource(kind, type, id, extra, allowHttp, origin + '/' + code);
      send(200, data);
    } catch (e) {
      // Upstream errors can contain credentials. Never print raw messages or URLs.
      const error = e instanceof URIError ? 'bad_request' : codeOf(e);
      send(error === 'bad_request' ? 400 : error === 'tb_pending' ? 503 : 502, { error });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 7000);
  buildServer().listen(port, process.env.HOST || '0.0.0.0', () => {
    console.log('FileList', manifest.version, 'listening on port', port);
    if (!process.env.ADDON_TOKEN) console.warn('Set ADDON_TOKEN in Render to enable private routes.');
  });
}
