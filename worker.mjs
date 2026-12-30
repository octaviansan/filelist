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
        this.handler = createHandler(env,fetch,Buffer.from(html),Buffer.from(script))
        this.origin = origin
      }
      const response = await respond(this.handler,request)
      if (response.status === 302) {
        const url = new URL(response.headers.get('location'))
        if (url.protocol !== 'https:' || url.username || url.password || url.hostname === 'api.torbox.app') return unavailable()
        let value = url.href
        const secrets = [this.env.ADDON_TOKEN, this.env.TORBOX_API_KEY, this.env.FILELIST_PASSKEY]
        for (let i=0; i<5; i++) {
          if (secrets.some(secret => value.includes(secret.trim()))) return unavailable()
          if (!/%[0-9a-f]{2}/i.test(value)) return response
          value = value.replace(/%([a-f0-9]{2})/ig, (_,hex) => String.fromCharCode(parseInt(hex,16)))
        }
        return unavailable()
      }
      return response
    } catch { return unavailable() }
  }
}
