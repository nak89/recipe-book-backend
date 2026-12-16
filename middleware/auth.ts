import type { Request, Response, NextFunction } from 'express'
import { supabase } from '../supabase.js'
import { prisma } from '../lib/database.js'
import { HttpError } from '../httpError.js'

async function authenticatedUser(req: Request) {
  const header = req.headers.authorization
  if (!header?.startsWith('Bearer ') || !header.slice(7)) throw new HttpError(401, 'No token provided')
  const { data, error } = await supabase.auth.getUser(header.slice(7))
  if (error || !data.user) throw new HttpError(401, 'Invalid or expired token')
  return data.user.id
}

// A pending account may repeat its own deletion, but cannot use other APIs.
export async function verifySession(req: Request, _res: Response, next: NextFunction) {
  req.userId = await authenticatedUser(req)
  next()
}

export async function requireAuth(req: Request, _res: Response, next: NextFunction) {
  const userId = await authenticatedUser(req)
  if (await prisma.accountDeletion.findUnique({ where: { userId } })) {
    throw new HttpError(403, 'Account closed')
  }
  req.userId = userId
  next()
}
