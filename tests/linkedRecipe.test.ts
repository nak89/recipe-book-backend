import assert from 'node:assert/strict'
import { test } from 'node:test'
import sharp from 'sharp'
import { HttpError } from '../httpError.js'
import { generateLinkDraft } from '../lib/linkDraft.js'
import { captionRecipeLinks, linkedRecipePhoto, resolveLinkedRecipe, structuredRecipe } from '../lib/linkedRecipe.js'
import type { PublicFetcher } from '../lib/publicFetch.js'

const noWait = async () => {}
const post = 'https://www.tiktok.com/@cook/video/123'
const recipe = {
  '@type': 'Recipe', name: 'Garlic chicken',
  recipeIngredient: ['½ tsp salt', '2 tbsp soy sauce', '1 tbsp soy sauce for glaze'],
  recipeInstructions: [{ '@type': 'HowToSection', itemListElement: [{ text: 'Mix the <b>sauce</b>.' }, { text: 'Cook chicken &amp; add sauce.' }] }],
  image: { '@type': 'ImageObject', url: '/dish.jpg' }, recipeYield: '2 servings', totalTime: 'PT25M',
}
const html = (value: unknown) => `<script type="application/ld+json">${JSON.stringify(value)}</script>`
const captionPage = (caption: string, id = '123') => `<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__">${JSON.stringify({ __DEFAULT_SCOPE__: { 'webapp.video-detail': { itemInfo: { itemStruct: { id, desc: caption } } } } })}</script>`
const resource = (url: string, text: string) => ({ url, bytes: Buffer.from(text), contentType: 'text/html' })

test('structured recipe extracts one graph entry, preserving fractions, order and repeated uses', () => {
  const result = structuredRecipe(html({ '@graph': [{ '@type': 'WebPage' }, recipe] }), 'https://cook.site/dish')!
  const facts = JSON.parse(result.text)
  assert.deepEqual(facts.recipeIngredient, recipe.recipeIngredient)
  assert.deepEqual(facts.recipeInstructions, ['Mix the sauce.', 'Cook chicken & add sauce.'])
  assert.equal(result.imageUrl, 'https://cook.site/dish.jpg')
  assert.equal(facts.nutrition, undefined)
  assert.equal(facts.recipeYield, '2 servings')
})

test('malformed, incomplete, oversized and multiple recipes are not chosen arbitrarily', () => {
  for (const page of ['<script type="application/ld+json">broken</script>', html([recipe, recipe]),
    html({ ...recipe, recipeInstructions: [] }), html({ ...recipe, description: 'x'.repeat(25000) }), '<html>no recipe</html>']) {
    assert.equal(structuredRecipe(page, 'https://cook.site/'), undefined)
  }
  const safe = structuredRecipe(html({ ...recipe, image: 'http://127.0.0.1/photo' }), 'https://cook.site/')!
  assert.equal(safe.imageUrl, undefined)
})

test('caption links are explicit, deduplicated, safe and limited to three', () => {
  assert.deepEqual(captionRecipeLinks('https://localhost/ https://127.0.0.1/ https://www.tiktok.com/@cook/video/123 https://a.site/ https://a.site/ https://b.site/ https://c.site/ https://d.site/'), ['https://a.site/', 'https://b.site/', 'https://c.site/'])
})

test('short link follows its canonical post and uses the first single structured recipe', async () => {
  const calls: string[] = []
  const fetch: PublicFetcher = async url => {
    calls.push(url)
    if (url.includes('vt.tiktok')) return resource(post, captionPage('Recipe: https://a.site/ https://b.site/ https://c.site/ https://d.site/'))
    if (url === 'https://a.site/') return resource(url, html([recipe, recipe]))
    return resource('https://b.site/recipe', html(recipe))
  }
  const result = await resolveLinkedRecipe('https://vt.tiktok.com/short/', new AbortController().signal, fetch, noWait)
  assert.deepEqual(calls, ['https://vt.tiktok.com/short/', 'https://a.site/', 'https://b.site/'])
  assert.equal(JSON.parse(result.text).linkedRecipe.name, 'Garlic chicken')
  assert.deepEqual(result.sources, ['https://vt.tiktok.com/short/', post, 'https://b.site/recipe'])
})

test('verification-page retry is bounded and unavailable linked pages fall back to the caption', async () => {
  let calls = 0
  const fetch: PublicFetcher = async url => {
    calls++
    if (calls === 1) return resource(post, '<html>verification</html>')
    if (url === post) return resource(post, captionPage('2 eggs, fry them. https://cook.site/'))
    throw new Error('unavailable')
  }
  const result = await resolveLinkedRecipe(post, new AbortController().signal, fetch, noWait)
  assert.equal(result.warning, 'linked_page_unavailable')
  assert.equal(JSON.parse(result.text).postCaption, '2 eggs, fry them. https://cook.site/')
  assert.equal(calls, 3)
  calls = 0
  await assert.rejects(resolveLinkedRecipe(post, new AbortController().signal, async () => { calls++; return resource(post, captionPage('wrong post', '456')) }, noWait))
  assert.equal(calls, 6)
})

test('cancellation stops source traversal and photo validation rejects mislabeled bytes', async () => {
  const controller = new AbortController()
  let calls = 0
  await assert.rejects(resolveLinkedRecipe(post, controller.signal, async url => {
    calls++; controller.abort(); return resource(url, captionPage('https://cook.site/'))
  }))
  assert.equal(calls, 1)
  await assert.rejects(linkedRecipePhoto('https://cook.site/photo.jpg', new AbortController().signal, async url => resource(url, 'not an image')))
  const image = await sharp({ create: { width: 20, height: 20, channels: 3, background: '#ffffff' } }).withMetadata().png().toBuffer()
  const photo = await linkedRecipePhoto('https://cook.site/photo.png', new AbortController().signal, async url => ({ url, bytes: image, contentType: 'image/png' }))
  const metadata = await sharp(Buffer.from(photo.jpeg, 'base64')).metadata()
  assert.equal(metadata.format, 'jpeg')
  assert.equal(metadata.exif, undefined)
})

const vttUrl = 'https://v16-webapp.tiktok.com/track?token=temporary'
const jsonUrl = 'https://v16-webapp.tiktok.com/creator'
const trackPage = (desc?: string, covers = {}) => {
  const video = {
    ...covers,
    claInfo: { captionInfos: [{ captionFormat: 'webvtt', url: vttUrl, isOriginalCaption: true }] },
    subtitleInfos: [{ Url: vttUrl, Format: 'webvtt' }, { Url: jsonUrl, Format: 'creator_caption' }],
  }
  const itemStruct = { id: '123', desc, video }
  const data = { __DEFAULT_SCOPE__: { 'webapp.video-detail': { itemInfo: { itemStruct } } } }
  return resource(post, '<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__">' + JSON.stringify(data) + '</script>')
}

test('TikTok subtitles supply ordered speech even when the post description is missing or promotional', async () => {
  for (const desc of [undefined, '', 'Quick dinner!']) {
    const calls: string[] = []
    const result = await resolveLinkedRecipe(post, new AbortController().signal, async (url, options) => {
      calls.push(url)
      if (url === post) return trackPage(desc)
      assert.equal(options.kind, 'subtitle')
      assert.equal(options.maxBytes, 128 * 1024)
      return resource(url, [
        'WEBVTT', '', 'NOTE do not include this', '', '1', '00:00:00.200 --> 00:00:02.100',
        'Coat the <b>tofu</b>', 'in starch.', '', '00:02.100 --> 00:04.700 align:start', 'Fry for 5 minutes.',
      ].join('\r\n'))
    })
    assert.deepEqual(calls, [post, vttUrl])
    assert.deepEqual(JSON.parse(result.text), { ...(desc && { postCaption: desc }), transcript: 'Coat the tofu\nin starch.\nFry for 5 minutes.' })
    assert.deepEqual(result.sources, [post])
  }
})

test('expired or invalid WebVTT can use creator subtitles without repeating the same track', async () => {
  const calls: string[] = []
  const result = await resolveLinkedRecipe(post, new AbortController().signal, async url => {
    calls.push(url)
    if (url === post) return trackPage()
    if (url === vttUrl) return resource(url, '<html>unavailable</html>')
    return resource(url, JSON.stringify({ utterances: [{ text: 'Dice carrots.' }, { text: 'Bake.' }] }))
  })
  assert.deepEqual(calls, [post, vttUrl, jsonUrl])
  assert.deepEqual(JSON.parse(result.text), { transcript: 'Dice carrots.\nBake.' })
})

test('broken tracks preserve captions, missing inputs fail, and cancellation stops retries', async () => {
  const unavailable = (description?: string): PublicFetcher => async url => {
    if (url === post) return trackPage(description)
    if (url === vttUrl) return resource(url, 'WEBVTT\n\n00:00.000 --> 00:02.000\n' + 'a'.repeat(12001))
    throw new Error('expired')
  }
  const controller = new AbortController()
  const result = await resolveLinkedRecipe(post, controller.signal, unavailable('Toast bread.'))
  assert.deepEqual(JSON.parse(result.text), { postCaption: 'Toast bread.' })
  await assert.rejects(resolveLinkedRecipe(post, controller.signal, unavailable()), { status: 424 })
  const calls: string[] = []
  await assert.rejects(resolveLinkedRecipe(post, controller.signal, async url => {
    calls.push(url)
    if (url === post) return trackPage('Toast bread.')
    controller.abort()
    return resource(url, 'invalid')
  }), { name: 'AbortError' })
  assert.deepEqual(calls, [post, vttUrl])
})

test('a complete linked recipe takes priority without fetching subtitles', async () => {
  const calls: string[] = []
  const result = await resolveLinkedRecipe(post, new AbortController().signal, async url => {
    calls.push(url)
    return url === post ? trackPage('See https://cook.site/') : resource(url, html(recipe))
  })
  assert.deepEqual(calls, [post, 'https://cook.site/'])
  assert.equal(JSON.parse(result.text).linkedRecipe.name, recipe.name)
})

test('a verification response retries the resolved permalink once and recovers speech', async () => {
  const short = 'https://vt.tiktok.com/short/'
  const calls: string[] = []
  const result = await resolveLinkedRecipe(short, new AbortController().signal, async url => {
    calls.push(url)
    if (url === short) return resource(post + '?tracking=temporary', '<html>verification</html>')
    if (url === post) return trackPage('')
    return resource(url, 'WEBVTT\n\n00:00.000 --> 00:02.000\nSlice tofu.')
  })
  assert.deepEqual(calls, [short, post, vttUrl])
  assert.deepEqual(result.sources, [short, post])
  assert.deepEqual(JSON.parse(result.text), { transcript: 'Slice tofu.' })
})

test('an unreadable TikTok is retryable, a readable empty post is not', async () => {
  const signal = new AbortController().signal
  const unavailable = { status: 424, publicDetails: { code: 'tiktok_post_unavailable' } }
  await assert.rejects(resolveLinkedRecipe(post, signal, async () => resource(post, 'verification'), noWait), unavailable)
  await assert.rejects(resolveLinkedRecipe(post, signal, async url => url === post ? trackPage() : resource(url, 'expired')), unavailable)
  let reads = 0
  await assert.rejects(resolveLinkedRecipe(post, signal, async () => {
    reads++
    return resource(post, captionPage(''))
  }), { status: 424, publicDetails: undefined })
  assert.equal(reads, 1)
})

test('cancelling the wait for a post retry prevents the second request', async () => {
  const controller = new AbortController()
  let calls = 0
  const pending = resolveLinkedRecipe(post, controller.signal, async () => {
    calls++
    return resource(post, 'verification')
  })
  setImmediate(() => controller.abort())
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(calls, 1)
})

test('a late post succeeds on the final try with one AI call, one quota charge and a validated cover', async () => {
  const short = 'https://vt.tiktok.com/short/'
  const cover = 'https://p16-common-sign.tiktokcdn.com/photo.jpg?temporary=123'
  const calls: string[] = []
  const pauses: number[] = []
  const jpeg = await sharp({ create: { width: 64, height: 96, channels: 3, background: 'green' } }).jpeg().toBuffer()
  const fetch: PublicFetcher = async (url, options) => {
    calls.push(url)
    if (options.kind === 'html') return calls.length < 6 ? resource(post, 'verification') : trackPage('Lunch', { cover })
    if (options.kind === 'subtitle') return resource(url, 'WEBVTT\n\n00:00.000 --> 00:02.000\nFry tofu.')
    assert.equal(options.kind, 'cover')
    return { url, bytes: jpeg, contentType: 'image/jpeg' }
  }
  const result = await generateLinkDraft({ tiktokUrl: short, language: 'en', userId: 'owner', signal: new AbortController().signal }, {
    resolveSource: (url, signal) => resolveLinkedRecipe(url, signal, fetch, async ms => { pauses.push(ms) }),
    consumeQuota: async () => { calls.push('quota') },
    extract: async text => { calls.push('ai'); assert.deepEqual(JSON.parse(text), { postCaption: 'Lunch', transcript: 'Fry tofu.' }); return { title: 'Tofu' } },
    readPhoto: (url, signal, _, kind) => linkedRecipePhoto(url, signal, fetch, kind),
  })
  assert.deepEqual(calls, [short, post, post, post, post, post, vttUrl, 'quota', 'ai', cover])
  assert.deepEqual(pauses, [1000, 1500, 2000, 3000, 4000])
  assert.equal(result.photo?.origin, 'tiktok')
  assert.equal((await sharp(Buffer.from(result.photo!.jpeg, 'base64')).metadata()).format, 'jpeg')
  assert.deepEqual(result.sources, [short, post])
  assert.ok(!JSON.stringify(result).includes('temporary='))
})

test('cover selection skips unrelated, unsafe and animated targets and respects HTTP refusals', async () => {
  const valid = 'https://p16-common-sign.tiktokcdn.com/static.jpg'
  const result = await resolveLinkedRecipe(post, new AbortController().signal, async url => url === post
    ? trackPage('Rice', { cover: 'https://127.0.0.1/bad', originCover: 'https://unrelated.org/img', shareCover: valid, dynamicCover: valid + '?motion' })
    : resource(url, 'WEBVTT\n\n00:00.000 --> 00:02.000\nCook rice.'))
  assert.deepEqual(result.coverUrls, [valid])
  for (const status of [403, 404, 429]) {
    let requests = 0
    await assert.rejects(resolveLinkedRecipe(post, new AbortController().signal, async () => {
      requests++
      throw new HttpError(status, 'refused')
    }, noWait), { status: 424 })
    assert.equal(requests, 1)
  }
})

test('a network timeout on a subtitle can recover, but a rate limit never triggers more downloads', async () => {
  const calls: string[] = []
  const result = await resolveLinkedRecipe(post, new AbortController().signal, async url => {
    calls.push(url)
    if (url === post) return trackPage()
    if (url === jsonUrl) return resource(url, 'invalid')
    if (calls.length === 2) throw new HttpError(504, 'timeout')
    return resource(url, 'WEBVTT\n\n00:00.000 --> 00:02.000\nMix well.')
  }, noWait)
  assert.deepEqual(calls, [post, vttUrl, jsonUrl, vttUrl])
  assert.equal(JSON.parse(result.text).transcript, 'Mix well.')
  calls.length = 0
  const limited = await resolveLinkedRecipe(post, new AbortController().signal, async url => {
    calls.push(url)
    if (url === post) return trackPage('Toast the bread.')
    throw new HttpError(429, 'slow down')
  }, noWait)
  assert.deepEqual(calls, [post, vttUrl])
  assert.deepEqual(JSON.parse(limited.text), { postCaption: 'Toast the bread.' })
})
