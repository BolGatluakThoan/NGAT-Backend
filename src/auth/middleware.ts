import type { NextFunction, Request, Response } from 'express'
import { hashSessionToken, SESSION_COOKIE } from './session.js'
import { pool } from '../db/pool.js'

async function attachStudentSession(request: Request, token: string): Promise<boolean> {
  const result = await pool.query<{
      id: string
      display_name: string
      email: string | null
      phone: string | null
      avatar_url: string | null
      role: 'student' | 'admin' | 'payment_reviewer'
      access_status: 'free' | 'pending_payment' | 'paid'
      access_expires_at: Date | null
  }>(
    `SELECT a.id, a.display_name, a.email, a.phone, a.avatar_url, a.role,
            CASE WHEN settings.enabled IS FALSE THEN 'free' ELSE a.access_status END AS access_status,
            CASE WHEN settings.enabled IS FALSE THEN NULL ELSE a.access_expires_at END AS access_expires_at
       FROM auth_sessions s
       JOIN student_accounts a ON a.id = s.account_id
       LEFT JOIN payment_settings settings ON settings.id = 1
       WHERE s.token_hash = $1
         AND s.expires_at > now()
         AND s.revoked_at IS NULL
         AND a.is_active = true`,
    [hashSessionToken(token)],
  )

  const account = result.rows[0]
  if (!account) return false

  request.student = {
    id: account.id,
    displayName: account.display_name,
    email: account.email,
    phone: account.phone,
    avatarUrl: account.avatar_url,
    role: account.role,
    accessStatus: account.access_status === 'paid'
      && account.access_expires_at
      && account.access_expires_at.getTime() <= Date.now()
      ? 'expired'
      : account.access_status,
    accessExpiresAt: account.access_expires_at?.toISOString() ?? null,
  }

  await pool.query(
    'UPDATE auth_sessions SET last_seen_at = now() WHERE token_hash = $1',
    [hashSessionToken(token)],
  )
  return true
}

export async function requireStudentSession(request: Request, response: Response, next: NextFunction) {
  const token: unknown = request.cookies?.[SESSION_COOKIE]
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{40,50}$/.test(token)) {
    response.status(401).json({ error: { code: 'AUTH_REQUIRED', message: 'Sign in to continue.' } })
    return
  }

  try {
    const attached = await attachStudentSession(request, token)
    if (!attached) {
      response.status(401).json({ error: { code: 'SESSION_INVALID', message: 'Your session has expired. Sign in again.' } })
      return
    }
    next()
  } catch (error) {
    next(error)
  }
}

export async function optionalStudentSession(request: Request, _response: Response, next: NextFunction) {
  const token: unknown = request.cookies?.[SESSION_COOKIE]
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{40,50}$/.test(token)) {
    next()
    return
  }

  try {
    await attachStudentSession(request, token)
    next()
  } catch (error) {
    next(error)
  }
}

export function requireAdmin(request: Request, response: Response, next: NextFunction) {
  if (!request.student) {
    response.status(401).json({ error: { code: 'AUTH_REQUIRED', message: 'Sign in to continue.' } })
    return
  }

  if (request.student.role !== 'admin') {
    response.status(403).json({ error: { code: 'ADMIN_REQUIRED', message: 'Administrator access is required.' } })
    return
  }

  next()
}

export function requirePaymentReviewer(request: Request, response: Response, next: NextFunction) {
  if (!request.student) {
    response.status(401).json({ error: { code: 'AUTH_REQUIRED', message: 'Sign in to continue.' } })
    return
  }

  if (request.student.role !== 'admin' && request.student.role !== 'payment_reviewer') {
    response.status(403).json({ error: { code: 'PAYMENT_REVIEWER_REQUIRED', message: 'Payment reviewer access is required.' } })
    return
  }

  next()
}

export async function requireLearningAccess(request: Request, response: Response, next: NextFunction) {
  const student = request.student
  if (!student) {
    response.status(401).json({ error: { code: 'AUTH_REQUIRED', message: 'Sign in to continue.' } })
    return
  }

  if (student.role !== 'student' || student.accessStatus === 'free' || student.accessStatus === 'paid') {
    next()
    return
  }

  try {
    const settings = await pool.query<{ enabled: boolean }>(
      'SELECT enabled FROM payment_settings WHERE id = 1',
    )
    if (!settings.rows[0]) throw new Error('Payment settings have not been initialized.')
    if (!settings.rows[0].enabled) {
      next()
      return
    }
  } catch (error) {
    next(error)
    return
  }

  response.status(403).json({
    error: {
      code: 'PAYMENT_REQUIRED',
      message: student.accessStatus === 'expired'
        ? 'Your learning access has expired. Renew your access to continue.'
        : 'Complete payment review to access learning content.',
      accessStatus: student.accessStatus,
      accessExpiresAt: student.accessExpiresAt,
    },
  })
}

export async function requireStudentOrGuestLearningAccess(request: Request, response: Response, next: NextFunction) {
  if (request.student) {
    await requireLearningAccess(request, response, next)
    return
  }

  try {
    const result = await pool.query<{ enabled: boolean }>(
      `SELECT COALESCE(public_config->>'allowGuestCourseAccess' = 'true', false) AS enabled
       FROM app_config
       WHERE id = 1`,
    )
    if (result.rows[0]?.enabled) {
      next()
      return
    }

    response.status(401).json({ error: { code: 'AUTH_REQUIRED', message: 'Sign in to continue.' } })
  } catch (error) {
    next(error)
  }
}
