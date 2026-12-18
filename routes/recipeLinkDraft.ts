import { Router, type RequestHandler } from 'express'
import { z } from 'zod'
import { HttpError } from '../httpError.js'
import { generateLinkDraft } from '../lib/linkDraft.js'
import { parseTikTokVideoUrl } from '../lib/tiktokCaption.js'

const schema = z.strictObject({
  tiktokUrl: z.string().trim().max(2048).refine(value => parseTikTokVideoUrl(value) !== null),
})

export function createRecipeLinkRouter(dependencies: Parameters<typeof generateLinkDraft>[1] & {
  requireEnabled: RequestHandler
  selectLanguage: RequestHandler
  reserveImport: RequestHandler
}) {
  const router = Router()
  // The parent router's requireAuth applies before these handlers.
  router.post('/', dependencies.requireEnabled, dependencies.selectLanguage, (req, res, next) => {
    const parsed = schema.safeParse(req.body)
    if (!parsed.success) return next(new HttpError(400, 'Provide a public TikTok video link'))
    res.locals.recipeLink = parsed.data.tiktokUrl
    next()
  }, dependencies.reserveImport, async (req, res) => {
    // Allow the bounded TikTok retries before extraction and photo validation.
    const signal = AbortSignal.any([res.locals.importSignal, AbortSignal.timeout(85_000)])
    try {
      const result = await generateLinkDraft({
        tiktokUrl: res.locals.recipeLink, language: res.locals.draftLanguage, userId: req.userId!, signal,
      }, dependencies)
      if (!res.destroyed) res.json(result)
    } catch (error) {
      if (res.destroyed) return
      if (signal.aborted) throw new HttpError(504, 'Recipe import timed out')
      throw error
    }
  })
  return router
}
