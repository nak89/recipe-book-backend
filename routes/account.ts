import { Router } from 'express'
import { z } from 'zod'
import { enroll, freshPassword, processDeletion } from '../lib/accountDeletion.js'
import { verifySession } from '../middleware/auth.js'

const router = Router()
router.delete('/', verifySession, async (req, res) => {
  const userId = req.userId!
  if (!z.object({ confirm: z.literal(true) }).strict().safeParse(req.body).success) {
    return res.status(400).json({ error: 'Explicit confirmation required' })
  }
  if (!freshPassword(req.headers.authorization!.slice(7), userId)) {
    return res.status(403).json({ error: 'Sign in again' })
  }
  await enroll(userId)
  const complete = await processDeletion(userId).catch(() => false)
  res.status(complete ? 200 : 202).json({ status: complete ? 'complete' : 'pending' })
})
export default router
