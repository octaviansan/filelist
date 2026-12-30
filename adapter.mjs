// Adapt the addon's small, buffered responses. A video is always a redirect.
export async function respond(handler, request) {
  const url = new URL(request.url)
  const headers = Object.fromEntries(request.headers)
  headers['x-forwarded-for'] = request.headers.get('cf-connecting-ip') || ''
  delete headers['accept-encoding'] // Cloudflare negotiates compression at the edge.
  const req = {
    method: request.method, url: url.pathname + url.search, headers,
    async *[Symbol.asyncIterator]() {
      for await (const chunk of request.body || []) yield Buffer.from(chunk)
    }
  }
  const output = new Headers()
  let status = 200, body
  const res = {
    setHeader(name, value) { output.set(name, value) },
    removeHeader(name) { output.delete(name) },
    writeHead(code, extra = {}) {
      status = code
      for (const [k,v] of Object.entries(extra)) output.set(k,v)
      this.headersSent = true
    },
    end(data) { body = data },
    destroy() { throw new Error('incomplete response') }
  }
  await handler(req, res)
  return new Response(req.method === 'HEAD' || status === 204 ? null : body,
    {status, headers:output})
}

export const unavailable = () => new Response('Addon unavailable. Check the Worker secrets.', {
  status:503, headers:{'Cache-Control':'no-store'}
})

// One private deployment per addon. Keep related requests on the same object.
export default {
  async fetch(request, env) {
    try {
      if (new URL(request.url).protocol !== 'https:') return new Response(null,{status:400})
      return await env.ADDON.getByName('personal').fetch(request)
    } catch { return unavailable() }
  }
}
