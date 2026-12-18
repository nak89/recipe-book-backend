import { z } from 'zod'
import { HttpError } from '../httpError.js'
import type { PublicFetcher } from './publicFetch.js'

export type SubtitleTracks = Map<string, 'webvtt' | 'creator_caption'>

const videoSchema = z.object({
  claInfo: z.object({ captionInfos: z.array(z.unknown()) }).nullish().catch(undefined),
  subtitleInfos: z.array(z.unknown()).nullish().catch(undefined),
})
const original = z.object({ isOriginalCaption: z.literal(true), captionFormat: z.literal('webvtt'), url: z.string() })
const track = z.object({ Format: z.enum(['webvtt', 'creator_caption']), Url: z.string() })

// Use one language only. The original track is often also listed in subtitleInfos.
export function subtitleTracks(video: unknown) {
  const data = videoSchema.safeParse(video)
  const tracks: SubtitleTracks = new Map()
  if (!data.success) return tracks
  for (const item of data.data.claInfo?.captionInfos.slice(0, 32) ?? []) {
    const parsed = original.safeParse(item)
    if (parsed.success) tracks.set(parsed.data.url, 'webvtt')
  }
  for (const item of data.data.subtitleInfos?.slice(0, 32) ?? []) {
    const parsed = track.safeParse(item)
    if (parsed.success && !tracks.has(parsed.data.Url)) tracks.set(parsed.data.Url, parsed.data.Format)
  }
  return tracks
}

const timedCue = /^(?:\d{2,}:)?[0-5]\d:[0-5]\d\.\d{3}[ \t]+-->[ \t]+(?:\d{2,}:)?[0-5]\d:[0-5]\d\.\d{3}(?:[ \t].*)?$/
function vttLines(text: string) {
  const [header, ...blocks] = text.replace(/\r\n?/g, '\n').split(/\n{2,}/)
  if (!/^WEBVTT(?:[ \t\n]|$)/.test(header)) return []
  const lines: string[] = []
  for (const block of blocks) {
    const [first, second, ...rest] = block.split('\n')
    if (/^(NOTE|STYLE|REGION)(?:\s|$)/.test(first)) continue
    if (timedCue.test(first) && second) lines.push(second, ...rest)
    else if (second && timedCue.test(second)) lines.push(...rest)
  }
  return lines
}

const creatorCaptions = z.object({ utterances: z.array(z.object({ text: z.string() })).max(1000) })
export async function fetchSubtitles(tracks: SubtitleTracks, signal: AbortSignal, fetch: PublicFetcher, wait: (ms: number, signal: AbortSignal) => Promise<void>) {
  // Try the alternate track before retrying any interrupted downloads once.
  const candidates = [...tracks].slice(0, 2)
  const initial = candidates.length
  for (const [index, [url, format]] of candidates.entries()) {
    signal.throwIfAborted()
    if (index === initial) await wait(1000, signal)
    let bytes: Buffer
    try {
      // Only the bounded text tracks supplied by TikTok. Never fetch the soundtrack or video.
      bytes = (await fetch(url, { signal, kind: 'subtitle', maxBytes: 128 * 1024, timeoutMs: 3000 })).bytes
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof HttpError && error.status === 429) return
      if (index < initial && (!(error instanceof HttpError) || error.status >= 500 || error.status === 424)) {
        candidates.push([url, format])
      }
      continue
    }
    signal.throwIfAborted()
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      if (text.includes('\0')) continue
      const lines = format === 'webvtt' ? vttLines(text)
        : creatorCaptions.parse(JSON.parse(text)).utterances.map(item => item.text)
      const transcript = lines.map(line => line.replace(/<[^<>\n]*>/g, '').replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n')
      if (transcript && transcript.length <= 12_000) return transcript
    } catch {
      // A malformed track must not discard a usable post description.
    }
  }
}
