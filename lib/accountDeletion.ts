import { prisma } from './database.js'
import { supabase } from '../supabase.js'
import { HttpError } from '../httpError.js'

// Only call after getUser has verified this exact bearer token. A refreshed
// token has a new iat, but its password authentication time does not change.
export function freshPassword(token: string, userId: string, now = Date.now()) {
  try {
    const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString())
    return claims.sub === userId && Array.isArray(claims.amr) &&
      claims.amr.some((event: { method: string, timestamp: number }) =>
        event.method === 'password' && Number.isSafeInteger(event.timestamp) &&
        event.timestamp * 1000 <= now + 30000 && event.timestamp * 1000 >= now - 300000)
  } catch { return false }
}

// Hold a shared lock over each external Storage write. The DB trigger uses
// the same key for relational writes. Enrollment waits for existing writers.
export function withPhotoWrite<T>(userId: string, write: () => Promise<T>) {
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${userId}, 0))`
    if (await tx.accountDeletion.findUnique({ where: { userId } })) throw new HttpError(403, 'Account closed')
    return write()
  }, { timeout: 60000 })
}

export async function enroll(userId: string) {
  await prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${userId}, 0))`
    await tx.accountDeletion.upsert({ where: { userId }, create: { userId }, update: {} })
    await tx.recipeShare.deleteMany({ where: { recipe: { userId } } })
  }, { timeout: 15000 })
}

const providers = {
  async list(userId: string) {
    const { data, error } = await bucket().list(userId, { limit: 100, offset: 0 })
    if (error || !data) throw new Error('Storage list unavailable')
    return data.map(file => file.name)
  },
  async remove(paths: string[]) {
    const { error } = await bucket().remove(paths)
    if (error) throw new Error('Storage removal unavailable')
  },
  async removeIdentity(userId: string) {
    const { error } = await supabase.auth.admin.deleteUser(userId)
    // A crash after a successful deletion can leave the queue entry pending.
    if (error && error.code !== 'user_not_found') throw new Error('Identity removal unavailable')
  },
}
function bucket() {
  return supabase.storage.from(process.env.SUPABASE_STORAGE_BUCKET ?? 'recipe-photos')
}

export async function processDeletion(userId: string, services = providers) {
  // Atomic lease expires after a process crash. Every cleanup step is idempotent.
  const jobs = await prisma.$queryRaw<{ attempts: number }[]>`
    UPDATE public."AccountDeletion" SET "retryAt" = now() + interval '2 minutes', attempts = attempts + 1
    WHERE "userId" = ${userId} AND "completedAt" IS NULL AND "retryAt" <= now()
    RETURNING attempts`
  if (!jobs.length) return false
  try {
    // Removing a page shifts the next page to offset zero. Limit work per
    // lease, and fail closed if any object is outside our flat upload format.
    let previous = ''
    for (let page = 0; ; page++) {
      const names = await services.list(userId)
      if (!names.length) break
      if (page >= 50 || previous === names[0] ||
          names.some(name => !/^[a-zA-Z0-9_-]+\.[a-zA-Z0-9]+$/.test(name))) throw new Error('Storage cleanup incomplete')
      previous = names[0]
      await services.remove(names.map(name => userId + '/' + name))
    }
    const where = { userId }
    await prisma.$transaction([
      prisma.groceryLine.deleteMany({ where }),
      prisma.groceryItem.deleteMany({ where }),
      prisma.mealPlan.deleteMany({ where }),
      prisma.recipe.deleteMany({ where }),
      prisma.recipeDraftQuota.deleteMany({ where: { key: { in: ['draft:user:' + userId, 'photo:user:' + userId] } } }),
    ])
    await services.removeIdentity(userId)
    await prisma.accountDeletion.update({ where, data: { completedAt: new Date() } })
    return true
  } catch {
    console.warn('Account cleanup pending retry', { attempts: jobs[0].attempts })
    return false
  }
}

export function startDeletionWorker() {
  let busy = false
  async function tick() {
    if (busy) return
    busy = true
    try {
      // Keep the completion marker for one day to fence late requests.
      await prisma.accountDeletion.deleteMany({ where: { completedAt: { lt: new Date(Date.now() - 86400000) } } })
      const jobs = await prisma.accountDeletion.findMany({
        where: { completedAt: null, retryAt: { lte: new Date() } }, orderBy: { retryAt: 'asc' }, take: 10,
      })
      for (const job of jobs) await processDeletion(job.userId)
    } catch { console.error('Account cleanup worker unavailable') }
    finally { busy = false }
  }
  void tick()
  setInterval(tick, 60000).unref()
}
