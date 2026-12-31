import { DurableObject } from 'cloudflare:workers'
import { createHandler } from './src/routes.js'
import { respond, unavailable } from './adapter.mjs'
import html from './src/setup.html'
import script from './src/setup.js'
export { default } from './adapter.mjs'

export class Addon extends DurableObject {
  async fetch(request) {
    try {
      const origin = new URL(request.url).origin
      if (!this.handler || this.origin !== origin) {
        const env = {...this.env, PUBLIC_URL:origin, WORKER_MODE:true}
        // Never silently switch to tracker URLs if a TorBox secret was missed.
        if (!env.TORBOX_API_KEY?.trim() || !env.FILELIST_USERNAME?.trim() ||
            !env.FILELIST_PASSKEY?.trim() || (env.ADDON_TOKEN?.trim().length || 0) < 24 ||
            env.ADDON_TOKEN.trim() === env.FILELIST_PASSKEY.trim()) return unavailable()
        // One private status per addon. Never store a link, title, IP or token.
        const sql = this.ctx.storage.sql
        sql.exec('CREATE TABLE IF NOT EXISTS playback (slot INTEGER PRIMARY KEY, at_ms INTEGER, result TEXT)')
        const playback = {
          record(result) {
            sql.exec('INSERT OR REPLACE INTO playback VALUES (1, ?, ?)', Date.now(), result)
          },
          read() {
            return sql.exec('SELECT at_ms, result FROM playback WHERE slot=1 AND at_ms >= ?', Date.now()-3600000).toArray()[0]
          }
        }
        this.handler = createHandler(env,fetch,Buffer.from(html),Buffer.from(script),playback)
        this.origin = origin
      }
      return await respond(this.handler, request)
    } catch { return unavailable() }
  }
}
