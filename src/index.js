import 'dotenv/config';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { manifest } from './addon.js';
import { createHandler } from './routes.js';

const page = readFileSync(new URL('./setup.html', import.meta.url));
const script = readFileSync(new URL('./setup.js', import.meta.url));
export function buildServer(env = process.env, request = fetch) {
  return createServer(createHandler(env, request, page, script));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 7000);
  buildServer().listen(port, process.env.HOST || '0.0.0.0', () => {
    console.log('FileList', manifest.version, 'listening on port', port);
    if (!process.env.ADDON_TOKEN) console.warn('Set ADDON_TOKEN in Render to enable private routes.');
  });
}
