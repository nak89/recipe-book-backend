import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PassThrough } from 'node:stream'
import { EventEmitter } from 'node:events'
import type { lookup } from 'node:dns/promises'
import type { IncomingMessage } from 'node:http'
import type { request, RequestOptions } from 'node:https'
import { createPublicFetcher, createPublicLookup, isPublicAddress, publicHttpsUrl } from '../lib/publicFetch.js'

test('public source policy rejects local, reserved, mapped and metadata destinations', () => {
  for (const address of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '100.64.1.2', '192.168.1.1',
    '172.31.1.2', '0.0.0.0', '192.0.2.1', '198.18.0.1', '224.0.0.1', '255.255.255.255',
    '::', '::1', 'fc00::1', 'fe80::1', '::ffff:8.8.8.8', '::ffff:127.0.0.1', '2001:db8::1', '2002:7f00:1::1']) {
    assert.equal(isPublicAddress(address), false, address)
  }
  for (const address of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '2001:4860:4860::8888']) {
    assert.equal(isPublicAddress(address), true, address)
  }
  for (const url of ['http://cook.site/recipe', 'https://cook:password@cook.site/', 'https://localhost/',
    'https://router.local/', 'https://router.local./', 'https://127.0.0.1/', 'https://2130706433/',
    'https://[::ffff:127.0.0.1]/', 'https://cook.site:8080/', 'file:///etc/passwd']) {
    assert.throws(() => publicHttpsUrl(url), Error, url)
  }
  assert.equal(publicHttpsUrl('/dish#recipe', 'https://cook.site/').href, 'https://cook.site/dish')
})

test('connection lookup pins checked answers and rejects mixed public/private DNS', async () => {
  let lookups = 0
  const addresses = [{ address: '8.8.8.8', family: 4 }]
  const resolve = (async () => { lookups++; return addresses }) as unknown as typeof lookup
  const pinned = createPublicLookup(resolve)
  const answer = await new Promise((resolve, reject) => pinned('cook.site', { all: true }, (error, result) => error ? reject(error) : resolve(result)))
  assert.deepEqual(answer, addresses)
  assert.equal(lookups, 1)
  addresses.push({ address: '127.0.0.1', family: 4 })
  await assert.rejects(new Promise((resolve, reject) => pinned('cook.site', {}, (error, address) => error ? reject(error) : resolve(address))))
})

interface Fixture { status?: number; headers?: Record<string, string>; body?: string; hang?: boolean }
function transport(fixtures: Fixture[]) {
  const calls: { url: string; options: RequestOptions }[] = []
  const send = ((url: URL, options: RequestOptions, callback: (res: IncomingMessage) => void) => {
    calls.push({ url: url.href, options })
    const fixture = fixtures.shift()!
    const req = new EventEmitter() as EventEmitter & { end: () => void }
    req.end = () => queueMicrotask(() => {
      if (fixture.hang) return
      const res = Object.assign(new PassThrough(), { statusCode: fixture.status ?? 200, headers: { 'content-type': 'text/html', ...fixture.headers } })
      callback(res as unknown as IncomingMessage)
      if (!res.destroyed) res.end(fixture.body ?? '<html>recipe</html>')
    })
    options.signal?.addEventListener('abort', () => req.emit('error', new Error('aborted')), { once: true })
    return req
  }) as unknown as typeof request
  return { calls, fetch: createPublicFetcher(send) }
}
const options = () => ({ signal: new AbortController().signal, maxBytes: 100, kind: 'html' as const })

test('redirects keep DNS pinning and reject a private or HTTP redirect before connecting', async () => {
  const success = transport([{ status: 302, headers: { location: 'https://other.site/recipe' } }, {}])
  assert.equal((await success.fetch('https://cook.site/', options())).url, 'https://other.site/recipe')
  assert.equal(success.calls.length, 2)
  assert.ok(success.calls.every(call => typeof call.options.lookup === 'function' && call.options.agent === false))
  for (const destination of ['https://127.0.0.1/', 'https://metadata.internal/', 'http://cook.site/']) {
    const fixture = transport([{ status: 302, headers: { location: destination } }])
    await assert.rejects(fixture.fetch('https://cook.site/', options()))
    assert.equal(fixture.calls.length, 1)
  }
})

test('public fetch bounds streamed bytes, redirects, types and cancelled requests', async () => {
  await assert.rejects(transport([{ body: 'x'.repeat(101) }]).fetch('https://cook.site/', options()))
  await assert.rejects(transport([{ headers: { 'content-length': '999' } }]).fetch('https://cook.site/', options()))
  await assert.rejects(transport([{ headers: { 'content-type': 'application/json' } }]).fetch('https://cook.site/', options()))
  await assert.rejects(transport([{ headers: { 'content-encoding': 'gzip' } }]).fetch('https://cook.site/', options()))
  const loop = transport(Array.from({ length: 4 }, () => ({ status: 302, headers: { location: '/again' } })))
  await assert.rejects(loop.fetch('https://cook.site/', options()))
  assert.equal(loop.calls.length, 4)
  const controller = new AbortController()
  const pending = transport([{ hang: true }]).fetch('https://cook.site/', { ...options(), signal: controller.signal })
  controller.abort()
  await assert.rejects(pending)
})

test('subtitle fetch restricts all hops to TikTok media and isolates its unusual MIME type', async () => {
  const url = 'https://v16-webapp.tiktok.com/track'
  const opts = { ...options(), kind: 'subtitle' as const }
  const media = { headers: { 'content-type': 'video/mp4' }, body: 'WEBVTT' }
  assert.equal((await transport([media]).fetch(url, opts)).bytes.toString(), 'WEBVTT')
  await assert.rejects(transport([media]).fetch(url, options()))
  await assert.rejects(transport([media]).fetch(url, { ...opts, kind: 'image' }))
  for (const destination of ['http://v16-webapp.tiktok.com/', 'https://v16-webapp.tiktok.com.attacker.org/',
    'https://cook.site/', 'https://127.0.0.1/', 'https://user@v16-webapp.tiktok.com/']) {
    const fixture = transport([{ status: 302, headers: { location: destination } }, media])
    await assert.rejects(fixture.fetch(destination, opts))
    assert.equal(fixture.calls.length, 0)
    await assert.rejects(fixture.fetch(url, opts))
    assert.equal(fixture.calls.length, 1)
  }
})

test('TikTok cover downloads validate the host on every redirect and reject non-images', async () => {
  const url = 'https://p16-common-sign.tiktokcdn.com/cover'
  const opts = { ...options(), kind: 'cover' as const }
  const jpeg = { headers: { 'content-type': 'image/jpeg' }, body: 'image' }
  assert.equal((await transport([jpeg]).fetch(url, opts)).contentType, 'image/jpeg')
  await assert.rejects(transport([{}]).fetch(url, opts))
  for (const location of ['https://evil.site/', 'https://p16.tiktokcdn.com.bad.site/', 'http://a.tiktokcdn.com/', 'https://127.0.0.1/']) {
    const fixture = transport([{ status: 302, headers: { location } }, jpeg])
    await assert.rejects(fixture.fetch(url, opts))
    assert.equal(fixture.calls.length, 1)
  }
})
