import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import express from 'express'
import sharp from 'sharp'
import { generateLinkDraft } from '../lib/linkDraft.js'

// Use only the disposable cluster created by scripts/test-isolated.sh.
const isolated = process.env.TEST_ERASURE_DB === 'yes' &&
  /^postgresql:\/\/postgres@localhost:55732\/postgres\?host=\/tmp\/kp-qa\.\w+$/.test(process.env.DATABASE_URL ?? '') &&
  process.env.SUPABASE_URL === 'http://127.0.0.1:54321' && process.env.DOTENV_CONFIG_PATH === '/dev/null'

test('reviewed draft uploads on Save, reopens in order and stays private', { skip: !isolated }, async t => {
  process.env.SUPABASE_URL = 'https://fixture.supabase.invalid'
  const { supabase } = await import('../supabase.js')
  const { prisma } = await import('../lib/database.js')
  const owner = randomUUID()
  const other = randomUUID()
  t.mock.method(supabase.auth, 'getUser', async (token: string) => ({ data: { user: { id: token } }, error: null }))
  let uploads = 0
  t.mock.method(supabase.storage, 'from', () => ({
    async upload(path: string, bytes: Buffer) {
      assert.ok(path.startsWith(owner + '/'))
      assert.equal((await sharp(bytes).metadata()).format, 'jpeg')
      uploads++
      return { error: null }
    },
    getPublicUrl: (path: string) => ({ data: { publicUrl: process.env.SUPABASE_URL + '/storage/v1/object/public/fixture/' + path } }),
  }))
  // Bind the actual API to loopback on a random port and skip its scheduled worker.
  const server = createServer()
  t.mock.method(express.application, 'listen', function (this: express.Application) {
    server.on('request', this)
    return server.listen(0, '127.0.0.1')
  })
  t.after(async () => { server.close(); await prisma.$disconnect() })
  await import('../index.js')
  if (!server.listening) await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  function request(path: string, body?: FormData | object, user = owner) {
    const json = body && !(body instanceof FormData)
    return fetch('http://127.0.0.1:' + addressPort + path, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + user, ...(json && { 'Content-Type': 'application/json' }) },
      body: body instanceof FormData ? body : JSON.stringify(body),
    })
  }
  const addressPort = address.port
  const url = 'https://www.tiktok.com/@cook/video/123'
  const page = 'https://cook.site/chicken'
  const imageUrl = page + '.jpg'
  const jpeg = await sharp({ create: { width: 64, height: 64, channels: 3, background: 'white' } }).jpeg().toBuffer()
  const result = await generateLinkDraft({ tiktokUrl: url, language: 'en', userId: owner, signal: new AbortController().signal }, {
    resolveSource: async () => ({ text: 'fixture', sources: [url, page], imageUrl }),
    consumeQuota: async () => {},
    extract: async () => ({ title: 'Chicken', ingredients: [
      { name: 'Garlic', quantity: null, unit: 'cloves' }, { name: 'Chicken', quantity: 1, unit: 'kg' },
    ], steps: [{ instruction: 'Chop' }, { instruction: 'Cook' }] }),
    readPhoto: async () => ({ jpeg: jpeg.toString('base64') }),
  })
  const count = () => prisma.recipe.count({ where: { userId: owner } })
  assert.equal(await count(), 0)
  assert.equal(uploads, 0)
  const edited = { ...result.draft, title: 'Reviewed chicken', description: result.sources.join('\n'),
    steps: result.draft.steps.map((s, i) => ({ ...s, stepNumber: i + 1 })) }
  edited.ingredients[0]!.quantity = 2
  assert.equal((await request('/recipes', edited)).status, 400)
  assert.equal((await request('/recipes', { ...edited, photoUrl: imageUrl })).status, 400)
  assert.equal(await count(), 0)
  const form = new FormData()
  form.append('photo', new Blob([Uint8Array.from(Buffer.from(result.photo!.jpeg, 'base64'))], { type: 'image/jpeg' }), 'dish.jpg')
  const upload = await request('/upload', form)
  assert.equal(upload.status, 200)
  const photoUrl = (await upload.json() as { url: string }).url
  assert.equal(uploads, 1)
  assert.equal((await request('/recipes', { ...edited, photoUrl }, other)).status, 404)
  const saved = await request('/recipes', { ...edited, photoUrl })
  assert.equal(saved.status, 201)
  const path = '/recipes/' + (await saved.json() as { id: string }).id
  assert.equal((await request(path, undefined, other)).status, 404)
  const reopened = await (await request(path)).json() as typeof edited & { photoUrl: string }
  assert.equal(reopened.title, edited.title)
  assert.equal(reopened.photoUrl, photoUrl)
  assert.equal(reopened.description, edited.description)
  assert.deepEqual(reopened.ingredients.map((i: { name: string }) => i.name), ['Garlic', 'Chicken'])
  assert.equal(reopened.ingredients[0].quantity, 2)
  assert.deepEqual(reopened.steps.map((s: { instruction: string }) => s.instruction), ['Chop', 'Cook'])
  assert.equal(await count(), 1)
})
