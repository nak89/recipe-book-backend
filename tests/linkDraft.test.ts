import assert from 'node:assert/strict'
import { test } from 'node:test'
import { generateLinkDraft } from '../lib/linkDraft.js'
import { HttpError } from '../httpError.js'

const input = () => ({ userId: 'test-owner', tiktokUrl: 'https://vt.tiktok.com/test/', language: 'km' as const, signal: new AbortController().signal })
const source = { text: '{"linkedRecipe":{"name":"chicken"}}', sources: ['https://www.tiktok.com/@cook/video/123', 'https://cook.site/'], imageUrl: 'https://cook.site/photo.jpg' }

test('link orchestration charges the caller once, passes language and never creates a recipe', async () => {
  const calls: string[] = []
  const draft = { title: 'មាន់', ingredients: [{ name: 'salt', quantity: null }], steps: [] }
  const result = await generateLinkDraft(input(), {
    resolveSource: async () => { calls.push('source'); return source },
    consumeQuota: async userId => { calls.push(`quota:${userId}`) },
    extract: async (text, language) => { assert.equal(text, source.text); assert.equal(language, 'km'); calls.push('extract'); return draft },
    readPhoto: async () => { calls.push('photo'); return { jpeg: 'jpeg' } },
  })
  assert.deepEqual(calls, ['source', 'quota:test-owner', 'extract', 'photo'])
  assert.deepEqual(result, { draft, sources: source.sources, photo: { jpeg: 'jpeg' }, warning: undefined })
})

test('unavailable sources, cancellation and quota rejection cannot reach extraction', async () => {
  let paidCalls = 0
  let quotaCalls = 0
  const dependencies = {
    resolveSource: async () => source,
    consumeQuota: async () => { quotaCalls++ },
    extract: async () => { paidCalls++; return {} },
  }
  await assert.rejects(generateLinkDraft(input(), { ...dependencies, resolveSource: async () => { throw new HttpError(424, 'unavailable') } }))
  assert.equal(quotaCalls, 0)
  const controller = new AbortController()
  await assert.rejects(generateLinkDraft({ ...input(), signal: controller.signal }, {
    ...dependencies, resolveSource: async () => { controller.abort(); return source },
  }))
  assert.equal(quotaCalls, 0)
  await assert.rejects(generateLinkDraft(input(), { ...dependencies, consumeQuota: async () => { throw new HttpError(429, 'limit') } }))
  assert.equal(paidCalls, 0)
})

test('photo failure preserves the draft and source links; cancellation discards the response', async () => {
  const controller = new AbortController()
  const dependencies = {
    resolveSource: async () => source, consumeQuota: async () => {}, extract: async () => ({ title: 'Chicken' }),
    readPhoto: async () => { throw new Error('bad image') },
  }
  const result = await generateLinkDraft(input(), dependencies)
  assert.equal(result.draft.title, 'Chicken')
  assert.equal(result.photo, undefined)
  assert.deepEqual(result.sources, source.sources)
  await assert.rejects(generateLinkDraft({ ...input(), signal: controller.signal }, {
    ...dependencies, extract: async () => { controller.abort(); return { title: 'Chicken' } },
  }))
})

test('failed linked pages expose actionable recovery without leaking provider details', async () => {
  await assert.rejects(generateLinkDraft(input(), {
    resolveSource: async () => ({ ...source, warning: 'linked_page_unavailable' }), consumeQuota: async () => {},
    extract: async () => { throw new HttpError(422, 'No single recipe could be extracted') },
  }), (error: unknown) => error instanceof HttpError && error.status === 422 && error.publicDetails?.code === 'linked_page_unavailable')
})

test('the recipe photo wins, then static covers are tried in order without losing the draft', async () => {
  const coverUrls = ['https://p16-sign.tiktokcdn.com/cover', 'https://p16-sign.tiktokcdn.com/original']
  for (const failures of [0, 1, 2, 3]) {
    const calls: string[] = []
    const result = await generateLinkDraft(input(), {
      resolveSource: async () => ({ ...source, coverUrls }),
      consumeQuota: async () => {}, extract: async () => ({ title: 'Chicken' }),
      readPhoto: async url => {
        calls.push(url)
        if (calls.length <= failures) throw new Error('bad photo')
        return { jpeg: 'picture' }
      },
    })
    assert.equal(result.draft.title, 'Chicken')
    assert.deepEqual(calls, [source.imageUrl, ...coverUrls].slice(0, failures + 1))
    assert.deepEqual(result.photo, failures === 3 ? undefined : failures === 0 ? { jpeg: 'picture' } : { jpeg: 'picture', origin: 'tiktok' })
  }
})
