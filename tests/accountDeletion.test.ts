import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import express from 'express'
import { prisma } from '../lib/database.js'
import { errorHandler } from '../middleware/errorHandler.js'

const local = process.env.TEST_ERASURE_DB === 'yes' && /^postgresql:\/\/\w+@localhost:\d+\/postgres\?host=\/[\w/.-]+$/.test(process.env.DATABASE_URL ?? '') && process.env.SUPABASE_URL === 'http://127.0.0.1:54321'
// Always use fixture Supabase clients in this worker, even with local .env files.
process.env.SUPABASE_URL = 'http://127.0.0.1:54321'
process.env.SUPABASE_SECRET_KEY = 'fixture-secret'
process.env.SUPABASE_PUBLISHABLE_KEY = 'fixture-public'
const { supabase } = await import('../supabase.js')
const { enroll, freshPassword, processDeletion, withPhotoWrite } = await import('../lib/accountDeletion.js')
const { default: account } = await import('../routes/account.js')

function jwt(sub: string, age = 0) {
  const amr = [{ method: 'password', timestamp: Math.floor(Date.now()/1000) - age }]
  return 'header.' + Buffer.from(JSON.stringify({ sub, amr })).toString('base64url') + '.signature'
}
test('requires a recent password event for the verified identity', () => {
  assert.equal(freshPassword(jwt('a'), 'a'), true)
  for (const token of [jwt('b'), jwt('a', 301), jwt('a', -90), 'bad']) {
    assert.equal(freshPassword(token, 'a'), false)
  }
})

test('isolated deletion integration', { skip: !local }, async t => {
  const a = randomUUID(), b = randomUUID()
  const where = { userId: a }
  const recipe = { title: 'Fixture', difficulty: 'Easy', servings: 1, totalMinutes: 5, tools: [] }
  const first = await prisma.recipe.create({ data: { ...recipe, ...where, share: { create: { tokenHash: randomUUID() } } } })
  await prisma.recipe.create({ data: { ...recipe, userId: b, sharedFromId: first.id } })
  await prisma.groceryItem.create({ data: { ...where, name: 'apple', unit: '', amount: 1, weekStart: new Date() } })
  await prisma.groceryLine.create({ data: { ...where, key: 'salt', weekStart: new Date() } })
  await prisma.recipeDraftQuota.createMany({ data: ['draft','photo'].map(kind => ({ key: kind + ':user:' + a, count: 1, expiresAt: new Date() })) })
  const app = express()
  app.use(express.json())
  app.use('/account', account)
  app.use(errorHandler)
  const server = app.listen(0, '127.0.0.1')
  await new Promise<void>(resolve => server.once('listening', resolve))
  t.after(async () => { server.close(); await prisma.$disconnect() })
  const addr = server.address()
  assert(addr && typeof addr !== 'string')
  t.mock.method(supabase.auth, 'getUser', async () => ({ data: { user: { id: a } }, error: null }))
  const port = addr.port
  async function send(token: string, body: unknown) {
    return (await fetch('http://127.0.0.1:' + port + '/account', {
      method: 'DELETE', headers: { 'content-type': 'application/json', authorization: token ? 'Bearer ' + token : '' },
      body: JSON.stringify(body),
    })).status
  }
  assert.equal(await send('', { confirm: true }), 401)
  assert.equal(await send(jwt(a, 360), { confirm: true }), 403)
  assert.equal(await send(jwt(a), { confirm: false }), 400)
  assert.equal(await send(jwt(a), { confirm: true, userId: b }), 400)
  assert.equal(await prisma.accountDeletion.count({ where }), 0)
  const files = Array.from({ length: 211 }, (_, i) => i + '.jpg')
  const services = {
    async list(id: string) { assert.equal(id, a); return files.slice(0, 100) },
    async remove(paths: string[]) { assert.deepEqual(paths, files.splice(0, paths.length).map(n => a + '/' + n)) },
    async removeIdentity(id: string) { assert.equal(id, a); assert.equal(files.length, 0) },
  }
  function signal() {
    let resolve!: () => void
    const promise = new Promise<void>(done => { resolve = done })
    return { promise, resolve }
  }
  const started = signal()
  const release = signal()
  const upload = withPhotoWrite(a, async () => { started.resolve(); await release.promise })
  await started.promise
  const job = enroll(a)
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(await prisma.accountDeletion.count({ where }), 0)
  release.resolve()
  await Promise.all([upload, job])
  await enroll(a)
  assert.equal(await prisma.recipeShare.count({ where: { recipeId: first.id } }), 0)
  await assert.rejects(withPhotoWrite(a, async () => true))
  await assert.rejects(prisma.recipe.create({ data: { ...where, ...recipe } }))
  assert.equal(await processDeletion(a, { ...services, async list() { throw Error() } }), false)
  assert.equal(await prisma.recipe.count({ where }), 1)
  const resume = () => prisma.accountDeletion.update({ where, data: { retryAt: new Date(0) } })
  await resume()
  assert.equal(await processDeletion(a, { ...services, async list() { return ['../other.jpg'] } }), false)
  assert.equal(files.length, 211)
  await resume()
  assert.equal(await processDeletion(a, { ...services, async removeIdentity() { throw Error() } }), false)
  assert.equal((await prisma.accountDeletion.findUniqueOrThrow({ where })).completedAt, null)
  await resume()
  const results = await Promise.all([processDeletion(a, services), processDeletion(a, services)])
  assert.equal(results.filter(Boolean).length, 1)
  assert.equal(await prisma.recipe.count({ where }), 0)
  assert.equal(await prisma.groceryLine.count({ where }), 0)
  assert.equal(await prisma.groceryItem.count({ where }), 0)
  assert.equal(await prisma.recipeDraftQuota.count({ where: { key: { endsWith: a } } }), 0)
  assert.equal(await prisma.recipe.count({ where: { userId: b } }), 1)
  assert.ok((await prisma.accountDeletion.findUniqueOrThrow({ where })).completedAt)
  const empty = randomUUID()
  await enroll(empty)
  assert.equal(await processDeletion(empty, {
    async list() { return [] },
    async remove() { assert.fail('No files should be removed') },
    async removeIdentity(id) { assert.equal(id, empty) },
  }), true)
  await prisma.recipe.deleteMany({ where: { userId: b } })
  await prisma.accountDeletion.deleteMany({ where: { userId: { in: [a, empty] } } })
})
