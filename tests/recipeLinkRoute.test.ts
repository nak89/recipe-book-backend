import assert from 'node:assert/strict'
import { test } from 'node:test'
import { once } from 'node:events'
import express from 'express'
import { createRecipeLinkRouter } from '../routes/recipeLinkDraft.js'
import { errorHandler } from '../middleware/errorHandler.js'

// This worker uses fixture credentials only. No hosted Supabase/DB is contacted.
process.env.SUPABASE_URL = 'https://fixture.supabase.invalid'
process.env.SUPABASE_SECRET_KEY = 'fixture-secret'
process.env.SUPABASE_PUBLISHABLE_KEY = 'fixture-publishable'
process.env.RECIPE_IMPORT_ENABLED = 'true'
process.env.OPENAI_API_KEY = 'fixture-openai-key'
const { supabase } = await import('../supabase.js')
const { prisma } = await import('../lib/database.js')
const { requireAuth } = await import('../middleware/auth.js')
const { requireImportEnabled, selectDraftLanguage, reserveImport, extractDraft } = await import('../routes/recipeDrafts.js')

test('authenticated link endpoint validates input, scopes quota and returns an editable draft', async context => {
  context.mock.method(supabase.auth, 'getUser', async (token: string) => ({
    data: { user: token === 'fixture-token' ? { id: 'fixture-owner' } : null },
    error: token === 'fixture-token' ? null : new Error('invalid token'),
  }))
  const quotaOwners: string[] = []
  let closed = false
  // Prisma's proxy supplies no method descriptor for node:test.mock.method.
  const original = prisma.accountDeletion.findUnique
  Object.assign(prisma.accountDeletion, { findUnique: async () => closed ? { userId: 'fixture-owner' } : null })
  context.after(() => { prisma.accountDeletion.findUnique = original })
  let resolutions = 0
  let extractions = 0
  let extractedLanguage = ''
  const app = express()
  app.use(express.json())
  app.use('/recipe-drafts/from-link', requireAuth, createRecipeLinkRouter({
    requireEnabled: requireImportEnabled, selectLanguage: selectDraftLanguage, reserveImport,
    resolveSource: async () => { resolutions++; return { text: '{"linkedRecipe":{"name":"Chicken"}}', sources: ['https://cook.site/recipe'] } },
    consumeQuota: async owner => { quotaOwners.push(owner) },
    extract: async (_text, language) => { extractions++; extractedLanguage = language; return { title: 'Chicken', servings: null } },
  }))
  app.use(errorHandler)
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}/recipe-drafts/from-link`
  async function send(body: unknown, token?: string, language = 'km') {
    const response = await fetch(`${base}?language=${language}`, { method: 'POST', headers: {
      'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }),
    }, body: JSON.stringify(body) })
    return { status: response.status, body: await response.json() }
  }
  try {
    const body = { tiktokUrl: 'https://vt.tiktok.com/test/' }
    assert.equal((await send(body)).status, 401)
    assert.equal((await send(body, 'invalid-token')).status, 401)
    closed = true
    assert.equal((await send(body, 'fixture-token')).status, 403)
    closed = false
    for (const invalid of [{}, { ...body, userId: 'someone-else' }, { tiktokUrl: 'https://127.0.0.1/' }, { tiktokUrl: 'https://tiktok.com.example.net/@cook/video/123' }]) {
      assert.equal((await send(invalid, 'fixture-token')).status, 400)
    }
    assert.equal((await send(body, 'fixture-token', 'invalid')).status, 400)
    assert.equal(resolutions, 0)
    assert.deepEqual(quotaOwners, [])
    const result = await send(body, 'fixture-token')
    assert.equal(result.status, 200)
    assert.deepEqual(result.body, { draft: { title: 'Chicken', servings: null }, sources: ['https://cook.site/recipe'] })
    assert.equal(extractions, 1)
    assert.equal(extractedLanguage, 'km')
    assert.deepEqual(quotaOwners, ['fixture-owner'])
    process.env.RECIPE_IMPORT_ENABLED = 'false'
    assert.equal((await send(body, 'fixture-token')).status, 503)
    assert.equal(extractions, 1)
  } finally {
    process.env.RECIPE_IMPORT_ENABLED = 'true'
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('provider authentication failure returns unavailable without exposing its error body', async context => {
  context.mock.method(globalThis, 'fetch', async () => Response.json({ error: { code: 'expired_secret_key', message: 'private-provider-details' } }, { status: 401 }))
  await assert.rejects(extractDraft({ text: '2 eggs. Fry them.' }, 'en', new AbortController().signal), (error: unknown) => {
    return error instanceof Error && 'status' in error && error.status === 503 && !error.message.includes('private-provider-details')
  })
})
