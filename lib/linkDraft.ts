import { HttpError } from '../httpError.js'
import { resolveLinkedRecipe, linkedRecipePhoto } from './linkedRecipe.js'

interface LinkDraftInput {
  tiktokUrl: string
  language: 'en' | 'km'
  userId: string
  signal: AbortSignal
}

// Inject the paid operation and quota write so the real orchestration can be
// tested without production accounts, network calls or database changes.
export async function generateLinkDraft<T>(input: LinkDraftInput, dependencies: {
  extract: (text: string, language: 'en' | 'km', signal: AbortSignal) => Promise<T>
  consumeQuota: (userId: string) => Promise<void>
  resolveSource?: typeof resolveLinkedRecipe
  readPhoto?: typeof linkedRecipePhoto
}) {
  const { signal } = input
  const source = await (dependencies.resolveSource ?? resolveLinkedRecipe)(input.tiktokUrl, signal)
  signal.throwIfAborted()
  await dependencies.consumeQuota(input.userId)
  signal.throwIfAborted()
  let draft: T
  try { draft = await dependencies.extract(source.text, input.language, signal) } catch (error) {
    if (source.warning && error instanceof HttpError && error.status === 422) {
      throw new HttpError(422, 'Could not read the linked recipe. Paste the recipe or choose a video.', { code: source.warning })
    }
    throw error
  }
  signal.throwIfAborted()
  let photo: { jpeg: string; origin?: 'tiktok' } | undefined
  const readPhoto = dependencies.readPhoto ?? linkedRecipePhoto
  const photoSignal = AbortSignal.any([signal, AbortSignal.timeout(9000)])
  const urls = [source.imageUrl, ...(source.coverUrls ?? [])]
  for (const url of urls) {
    if (photoSignal.aborted) break
    if (!url) continue
    const cover = url !== source.imageUrl
    try {
      const { jpeg } = await readPhoto(url, photoSignal, undefined, cover ? 'cover' : 'image')
      photo = cover ? { jpeg, origin: 'tiktok' } : { jpeg }
      break
    } catch {
      signal.throwIfAborted() // A missing image alone must not discard a completed draft.
    }
  }
  signal.throwIfAborted()
  return { draft, sources: source.sources, photo, warning: source.warning }
}
