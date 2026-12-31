import test from 'node:test';
import { playbackTarget } from '../src/playback.js';
import assert from 'node:assert/strict';
import { createTorbox } from '../src/torbox.js';

const hash = 'a'.repeat(40);
const file = { name: 'Pack/Example.S04E02.mkv', length: 5_123_456_789 };
const input = { torrent: Buffer.from('fixture'), infoHash: hash, file };
const env = { TORBOX_API_KEY: 'example-secret', TORBOX_WAIT_SECONDS: 0 };
const files = [
  { id: 2, name: 'Example.S04E01.mkv', size: file.length },
  { id: 7, name: 'Example.S04E02.mkv', size: file.length }
];
const cdn = 'https://cdn.example/video.mkv';

function fixture({ prior = true, item = {}, link = cdn, redirect = true } = {}) {
  const calls = [];
  const client = createTorbox(env, async (url, opts) => {
    const path = url.pathname.split('/').pop();
    calls.push({path, url, opts});
    if (path === 'requestdl' && redirect) return Response.redirect(link, 307);
    const data = {
      mylist: prior ? [{ id: 20, hash }, { id: 21, hash: 'b'.repeat(40) }] : [],
      createtorrent: { torrent_id: 20 },
      myitem: { id: 20, hash, files, download_state: 'cached', ...item },
      requestdl: link
    }[path];
    return Response.json({ success: true, data });
  });
  return { calls, play: () => client.resolve(input, '192.0.2.1') };
}

test('reuses an existing pack, selects the requested episode and accepts a 307 without fetching video', async () => {
  const {calls,play} = fixture();
  assert.equal(await play(), cdn);
  assert.deepEqual(calls.map(c => c.path), ['mylist','myitem','requestdl']);
  const {url,opts} = calls.at(-1);
  assert.equal(url.searchParams.get('torrent_id'), '20');
  assert.equal(url.searchParams.get('file_id'), '7');
  assert.equal(url.searchParams.get('redirect'), 'true');
  assert.equal(url.searchParams.has('zip_link'), false);
  assert.equal(url.searchParams.get('user_ip'), '192.0.2.1');
  assert.equal(opts.headers.Authorization, undefined);
  assert.equal(opts.redirect, 'manual');
});

test('overlapping player probes share one new transfer and handle a JSON link', async () => {
  const {calls,play} = fixture({prior:false,redirect:false});
  assert.deepEqual(await Promise.all([play(),play()]), [cdn,cdn]);
  assert.equal(calls.filter(c => c.path === 'createtorrent').length, 1);
});

test('does not guess between equal-sized files or use another transfer', async () => {
  await assert.rejects(fixture({item:{hash:'c'.repeat(40)}}).play(), /tb_identity/);
  await assert.rejects(fixture({item:{files:files.map(f=>({...f,name:'other.mkv'}))}}).play(), /tb_file_unmatched/);
  await assert.rejects(fixture({item:{files:null,download_state:'downloading'}}).play(), /tb_pending/);
});

test('rejects nested credentials, API permalinks and unsafe transports', async () => {
  for (const link of ['https://cdn.example/video?x=example%252Dsecret','https://api.torbox.app/link','http://cdn.example/movie','https://user:pass@cdn.example/movie']) {
    await assert.rejects(fixture({link,redirect:false}).play(), /tb_(private|bad)_link/);
  }
});

const workerEnv = {...env, WORKER_MODE:true, FILELIST_PASSKEY:'fixture-passkey', ADDON_TOKEN:'fixture-token'};
const protectedLink = 'https://edge.tb-cdn.earth/dld/fixture?token=example-secret';
test('the private Worker fallback streams a byte range without forwarding secrets or buffering', async () => {
  let stream;
  const target = playbackTarget(protectedLink, workerEnv, async (url, opts) => {
    assert.equal(url, protectedLink);
    assert.deepEqual(opts.headers, {'Accept-Encoding':'identity', Range:'bytes=5-8'});
    assert.equal(opts.redirect,'manual');
    assert.equal(opts.cache,'no-store');
    const res = new Response('abcd',{status:206, headers:{
      'Content-Range':'bytes 5-8/123', 'Content-Type':'video/x-matroska', 'Content-Length':'4',
      'Set-Cookie':'token=example-secret', Location:protectedLink, 'X-URL':protectedLink
    }});
    stream = res.body;
    return res;
  },123);
  assert(!JSON.stringify(target).includes(env.TORBOX_API_KEY));
  const result = await target.open('GET','bytes=5-8');
  assert.equal(result.status,206);
  assert.equal(result.headers['Content-Range'],'bytes 5-8/123');
  assert.equal(result.headers['Content-Length'],'4');
  assert.equal(result.headers['Cache-Control'],'private, no-store');
  assert(!JSON.stringify(result.headers).includes(env.TORBOX_API_KEY));
  assert.equal(result.body,stream);
  assert.equal(await new Response(result.body).text(),'abcd');
});
test('private HEAD, clean redirects and unsatisfiable ranges', async () => {
  const mock = response => playbackTarget(protectedLink, workerEnv, async () => response,123);
  const head = await mock(new Response(null,{headers:{'Content-Length':'123'}})).open('HEAD');
  assert.equal(head.body,null);
  assert.equal(head.headers['Content-Length'],'123');
  const clean = 'https://edge.tb-cdn.earth/ready';
  assert.equal(await mock(Response.redirect(clean,307)).open('GET'),clean);
  const outside = await mock(new Response('secret',{status:416})).open('GET','bytes=200-');
  assert.equal(outside.headers['Content-Range'],'bytes */123');
  assert.equal(outside.body,null);
});
test('private fallback is Worker-only, restricted to TorBox and never accepts tracker or addon credentials', async () => {
  const deny = () => assert.fail('unexpected fetch');
  assert.throws(()=>playbackTarget(protectedLink,env,deny,123),/tb_private_link/);
  for (const bad of [protectedLink.replace('.earth/', '.earth.invalid/'), protectedLink.replace('.earth/', '.earth:8080/'),
    protectedLink + '&value=fixture%252Dpasskey', protectedLink + '&value=fixture-token']) {
    assert.throws(()=>playbackTarget(bad,workerEnv,deny,123), /tb_private_link/);
  }
  const input = playbackTarget(protectedLink,workerEnv,deny,123);
  await assert.rejects(input.open('POST'), /bad_request/);
  await assert.rejects(input.open('GET','bytes=5-6,9-10'), /bad_request/);
  const mock = response => playbackTarget(protectedLink, workerEnv, async () => response,123);
  await assert.rejects(mock(Response.redirect('https://unrelated.example/')).open('GET'),/tb_bad_link/);
  await assert.rejects(mock(Response.redirect(protectedLink)).open('GET'),/tb_redirect_loop/);
  await assert.rejects(mock(new Response('secret',{status:403})).open('GET'),/tb_cdn_403/);
  await assert.rejects(mock(new Response('secret',{headers:{'Content-Type':'text/html'}})).open('GET'),/tb_cdn_format/);
});
