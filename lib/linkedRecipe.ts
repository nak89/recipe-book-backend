import { setTimeout as delay } from 'node:timers/promises'
import { HttpError } from '../httpError.js'
import { fetchPublicResource, isTikTokCoverHost, publicHttpsUrl, type PublicFetcher } from './publicFetch.js'
import { parseTikTokVideoUrl, readTikTokPost } from './tiktokCaption.js'
import { fetchSubtitles, subtitleTracks } from './tiktokSubtitles.js'
import { normalizePhoto } from './normalizePhoto.js'

type JsonObject = Record<string, unknown>
const isObject = (value: unknown): value is JsonObject => !!value && typeof value === 'object' && !Array.isArray(value)

function cleanText(value: unknown): string | undefined {
  if (typeof value !== 'string') return
  return value.replace(/<\/?(?:p|div|br|li|ul|ol)\b[^>]*>/gi, ' ').replace(/<[^>]*>/g, '').replace(/&(?:amp|lt|gt|quot|apos|nbsp);/g, entity => ({
    '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&nbsp;': ' ',
  })[entity]!).replace(/&#(x[\da-f]+|\d+);/gi, (entity, digits: string) => {
    const code = digits[0]?.toLowerCase() === 'x' ? parseInt(digits.slice(1), 16) : Number(digits)
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity
  }).replace(/\s+/g, ' ').trim() || undefined
}

function instructions(value: unknown, depth = 0): string[] {
  if (depth > 12) return []
  if (typeof value === 'string') return cleanText(value) ? [cleanText(value)!] : []
  if (Array.isArray(value)) return value.flatMap(item => instructions(item, depth + 1))
  if (isObject(value)) return value.itemListElement ? instructions(value.itemListElement, depth + 1) : instructions(value.text, depth + 1)
  return []
}

function imageAddress(value: unknown, base: string): string | undefined {
  if (Array.isArray(value)) {
    for (const item of value) { const result = imageAddress(item, base); if (result) return result }
  } else if (isObject(value)) return imageAddress(value.contentUrl ?? value.url, base)
  else if (typeof value === 'string') {
    try { return publicHttpsUrl(value, base).href } catch { /* No unsafe photo requests. */ }
  }
}

export function captionRecipeLinks(caption: string) {
  const links = new Set<string>()
  for (const match of caption.matchAll(/https:\/\/[^\s<>"“”]+/gi)) {
    try {
      const url = publicHttpsUrl(match[0].replace(/[),.!?\]]+$/, ''))
      if (url.hostname === 'tiktok.com' || url.hostname.endsWith('.tiktok.com')) continue
      links.add(url.href)
    } catch { /* Ignore unsafe caption links without requesting them. */ }
    if (links.size === 3) break
  }
  return [...links]
}

export function structuredRecipe(html: string, sourceUrl: string) {
  const recipes: JsonObject[] = []
  let visited = 0
  function walk(value: unknown, depth = 0) {
    if (++visited > 5000 || depth > 20 || recipes.length > 1) return
    if (Array.isArray(value)) { for (const child of value) walk(child, depth + 1); return }
    if (!isObject(value)) return
    const type = value['@type']
    if (type === 'Recipe' || Array.isArray(type) && type.includes('Recipe')) {
      recipes.push(value)
      return
    }
    for (const child of Object.values(value)) if (child && typeof child === 'object') walk(child, depth + 1)
  }
  const tags = /<script\b([^>]*)>/gi
  const lowerHtml = html.toLowerCase()
  let script: RegExpExecArray | null
  let scripts = 0
  while ((script = tags.exec(html)) && scripts++ < 128) {
    const end = lowerHtml.indexOf('</script', tags.lastIndex)
    if (end < 0) break
    const content = html.slice(tags.lastIndex, end)
    const close = html.indexOf('>', end)
    tags.lastIndex = close < 0 ? html.length : close + 1
    if (!/\btype\s*=\s*["']application\/ld\+json["']/i.test(script[1]!)) continue
    try { walk(JSON.parse(content)) } catch { /* Ignore malformed JSON-LD, never execute it. */ }
  }
  if (recipes.length !== 1) return
  const recipe = recipes[0]!
  const ingredients = Array.isArray(recipe.recipeIngredient) ? recipe.recipeIngredient.map(cleanText).filter(Boolean) : []
  const steps = instructions(recipe.recipeInstructions)
  if (!cleanText(recipe.name) || !ingredients.length || !steps.length || ingredients.length > 100 || steps.length > 100) return
  // Pass recipe facts only, rather than navigation, comments or another recipe.
  const facts = {
    name: cleanText(recipe.name), description: cleanText(recipe.description),
    recipeIngredient: ingredients, recipeInstructions: steps,
    recipeYield: recipe.recipeYield, totalTime: recipe.totalTime, prepTime: recipe.prepTime,
    cookTime: recipe.cookTime, nutrition: recipe.nutrition, recipeCuisine: recipe.recipeCuisine,
  }
  const text = JSON.stringify(facts)
  if (text.length > 24_000) return
  return { text, imageUrl: imageAddress(recipe.image, sourceUrl) }
}

export interface LinkedRecipeSource {
  text: string
  sources: string[]
  imageUrl?: string
  coverUrls?: string[]
  warning?: 'linked_page_unavailable'
}

// Only static video covers. Keep expiring media URLs out of the AI input and source credits.
function videoCovers(video: unknown) {
  const urls = new Set<string>()
  if (isObject(video)) {
    for (const raw of [video.cover, video.originCover, video.shareCover]) {
      if (typeof raw !== 'string' || raw.length > 8192) continue
      try {
        const url = publicHttpsUrl(raw)
        if (isTikTokCoverHost(url.hostname)) urls.add(url.href)
      } catch { /* Skip malformed covers without discarding the recipe. */ }
      if (urls.size === 2) break
    }
  }
  return [...urls]
}

const postDelays = [0, 1000, 1500, 2000, 3000, 4000]
type Pause = (ms: number, signal: AbortSignal) => Promise<void>
const pause: Pause = (ms, signal) => delay(ms, undefined, { signal })

async function loadPost(start: URL, signal: AbortSignal, fetchResource: PublicFetcher, wait: Pause) {
  // Keep one time budget for the entire retry loop. Cancel also interrupts a pending wait.
  const budget = AbortSignal.any([signal, AbortSignal.timeout(20_000)])
  let url = start.href
  for (const ms of postDelays) {
    signal.throwIfAborted()
    if (budget.aborted) break
    try {
      if (ms) await wait(ms, budget)
      budget.throwIfAborted()
      const page = await fetchResource(url, { signal: budget, kind: 'html', maxBytes: 2 * 1024 * 1024, timeoutMs: 6000 })
      budget.throwIfAborted()
      const canonical = parseTikTokVideoUrl(page.url)
      if (!canonical) break
      url = canonical.href
      const post = readTikTokPost(page.bytes.toString('utf8'), url)
      if (post) return { ...post, url }
    } catch (error) {
      signal.throwIfAborted()
      // Respect access denials and rate limits. Empty HTTP 200 responses can be temporary.
      if (error instanceof HttpError && error.status < 500 && error.status !== 424) break
    }
  }
  signal.throwIfAborted()
  throw new HttpError(424, 'Could not load the TikTok post. Try again later.', { code: 'tiktok_post_unavailable' })
}

export async function resolveLinkedRecipe(source: string, signal: AbortSignal, fetchResource: PublicFetcher = fetchPublicResource, wait: Pause = pause): Promise<LinkedRecipeSource> {
  const start = parseTikTokVideoUrl(source)
  if (!start) throw new HttpError(400, 'Provide a public TikTok video link')
  const { caption, video, url: tiktokUrl } = await loadPost(start, signal, fetchResource, wait)
  const coverUrls = videoCovers(video)
  const candidates = captionRecipeLinks(caption ?? '')
  for (const link of candidates) {
    signal.throwIfAborted()
    try {
      const page = await fetchResource(link, { signal, kind: 'html', maxBytes: 3 * 1024 * 1024, timeoutMs: 4000 })
      const recipe = structuredRecipe(page.bytes.toString('utf8'), page.url)
      if (recipe) return { text: JSON.stringify({ linkedRecipe: JSON.parse(recipe.text) }), sources: [...new Set([start.href, tiktokUrl, page.url])], imageUrl: recipe.imageUrl, coverUrls }
    } catch { signal.throwIfAborted() }
  }
  // A promotional description may name the dish but omit all the cooking steps.
  const tracks = subtitleTracks(video)
  const transcript = await fetchSubtitles(tracks, signal, fetchResource, wait)
  signal.throwIfAborted()
  if (!caption && !transcript) {
    if (tracks.size) throw new HttpError(424, 'Could not load the TikTok subtitles. Try again later.', { code: 'tiktok_post_unavailable' })
    throw new HttpError(424, 'No TikTok caption or subtitles available. Paste the recipe or select a video.')
  }
  return { coverUrls, text: JSON.stringify({ postCaption: caption, transcript }), sources: [...new Set([start.href, tiktokUrl])], ...(candidates.length && { warning: 'linked_page_unavailable' as const }) }
}

export async function linkedRecipePhoto(source: string, signal: AbortSignal, fetchResource: PublicFetcher = fetchPublicResource, kind: 'image' | 'cover' = 'image') {
  const photo = await fetchResource(source, { signal, kind, timeoutMs: 4000, maxBytes: 5 * 1024 * 1024 })
  signal.throwIfAborted()
  const jpeg = (await normalizePhoto(photo.bytes, 'analyze')).data
  if (jpeg.length > 2 * 1024 * 1024) throw new HttpError(413, 'Recipe photo is too large')
  signal.throwIfAborted()
  return { jpeg: jpeg.toString('base64') }
}
