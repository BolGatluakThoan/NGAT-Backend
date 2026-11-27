import { randomBytes } from 'node:crypto'
import { randomUUID } from 'node:crypto'
import express, { Router } from 'express'
import bcrypt from 'bcryptjs'
import rateLimit from 'express-rate-limit'
import { z } from 'zod'
import { pool } from '../db/pool.js'
import { optionalStudentSession, requireStudentSession } from '../auth/middleware.js'
import { deleteCloudinaryImage, uploadCloudinaryImage } from '../cloudinary.js'
import {
  clearSessionCookie,
  createSessionToken,
  hashSessionToken,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  setSessionCookie,
} from '../auth/session.js'

export const authRouter = Router()
const dummyPasswordHash = bcrypt.hash(randomBytes(32).toString('hex'), 12)

function isSafeProfileImageUrl(value: string) {
  const pathname = value.split(/[?#]/, 1)[0] ?? ''
  if (pathname.includes('/content/user-assets/')) {
    try {
      const decodedPath = decodeURIComponent(pathname)
      if (decodedPath.includes('\\')
        || [...decodedPath].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
        || decodedPath.split('/').some((segment) => segment === '.' || segment === '..')) return false
      return true
    } catch {
      return false
    }
  }
  try {
    const url = new URL(value)
    return (url.protocol === 'https:' || url.protocol === 'http:')
      && Boolean(url.hostname)
      && !url.username
      && !url.password
  } catch {
    return false
  }
}

const profileImageUrlSchema = z.string().trim().max(2048).nullable().refine((value) => (
  value === null || isSafeProfileImageUrl(value)
), 'Use an HTTP(S) image link or an image uploaded to this app.')

const registrationSchema = z.object({
  displayName: z.string().trim().min(1).max(100),
  email: z.string().trim().email().max(254).optional(),
  phone: z.string().trim().regex(/^\+[1-9][0-9]{7,14}$/, 'Use an international phone number, such as +251912345678.').optional(),
  password: z.string().min(6).max(72).refine((value) => Buffer.byteLength(value, 'utf8') <= 72, 'Password must be 72 bytes or fewer.'),
}).strict().refine((account) => account.email !== undefined || account.phone !== undefined, {
  message: 'Provide an email address, a phone number, or both.',
  path: ['email'],
})

const loginSchema = z.object({
  identifier: z.string().trim().min(1).max(254),
  password: z.string().min(1).max(72).refine((value) => Buffer.byteLength(value, 'utf8') <= 72, 'Password must be 72 bytes or fewer.'),
}).strict()

const profileSchema = z.object({
  displayName: z.string().trim().min(1).max(100),
  email: z.string().trim().email().max(254).nullable(),
  phone: z.string().trim().regex(/^\+[1-9][0-9]{7,14}$/, 'Use an international phone number, such as +251912345678.').nullable(),
  avatarUrl: profileImageUrlSchema,
  currentPassword: z.string().min(1).max(72).optional(),
  newPassword: z.string().min(6).max(72).refine((value) => Buffer.byteLength(value, 'utf8') <= 72, 'Password must be 72 bytes or fewer.').optional(),
  confirmNewPassword: z.string().min(6).max(72).optional(),
}).strict().refine((profile) => profile.email !== null || profile.phone !== null, {
  message: 'Provide an email address, a phone number, or both.',
  path: ['email'],
}).refine((profile) => Boolean(profile.newPassword) === Boolean(profile.currentPassword), {
  message: 'Enter your current password to change your password.',
  path: ['currentPassword'],
}).refine((profile) => Boolean(profile.newPassword) === Boolean(profile.confirmNewPassword), {
  message: 'Confirm your new password to change your password.',
  path: ['confirmNewPassword'],
}).refine((profile) => !profile.newPassword || profile.newPassword === profile.confirmNewPassword, {
  message: 'New password and confirmation do not match.',
  path: ['confirmNewPassword'],
})

const registrationLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: { code: 'RATE_LIMITED', message: 'Too many registration attempts. Try again later.' } },
})

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: { code: 'RATE_LIMITED', message: 'Too many sign-in attempts. Try again later.' } },
})

function validationError(issues: z.ZodIssue[]) {
  return {
    error: {
      code: 'VALIDATION_ERROR',
      message: 'Check the submitted information.',
      details: issues.map((issue) => ({ field: issue.path.join('.'), message: issue.message })),
    },
  }
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === '23505'
}

async function issueSession(accountId: string, response: Parameters<typeof setSessionCookie>[0]) {
  const token = createSessionToken()
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS)
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query(
      'SELECT id FROM student_accounts WHERE id = $1 FOR UPDATE',
      [accountId],
    )
    await client.query(
      'UPDATE auth_sessions SET revoked_at = now() WHERE account_id = $1 AND revoked_at IS NULL',
      [accountId],
    )
    await client.query(
      'INSERT INTO auth_sessions (account_id, token_hash, expires_at) VALUES ($1, $2, $3)',
      [accountId, hashSessionToken(token), expiresAt],
    )
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
  setSessionCookie(response, token)
}

authRouter.post('/register', registrationLimiter, async (request, response, next) => {
  const parsed = registrationSchema.safeParse(request.body)
  if (!parsed.success) {
    response.status(400).json(validationError(parsed.error.issues))
    return
  }

  const { displayName, email, phone, password } = parsed.data

  try {
    const passwordHash = await bcrypt.hash(password, 12)
    const client = await pool.connect()
    let account: {
      id: string
      display_name: string
      email: string | null
      phone: string | null
      role: 'student' | 'admin' | 'payment_reviewer'
      access_status: 'free' | 'pending_payment' | 'paid'
      access_expires_at: Date | null
    }

    try {
      await client.query('BEGIN')
      const settings = await client.query<{ enabled: boolean }>(
        'SELECT enabled FROM payment_settings WHERE id = 1 FOR SHARE',
      )
      if (!settings.rows[0]) throw new Error('Payment settings have not been initialized.')
      const result = await client.query<{
        id: string
        display_name: string
        email: string | null
        phone: string | null
        role: 'student' | 'admin' | 'payment_reviewer'
        access_status: 'free' | 'pending_payment' | 'paid'
        access_expires_at: Date | null
      }>(
        `INSERT INTO student_accounts (display_name, email, phone, password_hash, access_status)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, display_name, email, phone, role, access_status, access_expires_at`,
        [displayName, email?.toLowerCase() ?? null, phone ?? null, passwordHash, settings.rows[0].enabled ? 'pending_payment' : 'free'],
      )
      account = result.rows[0]!
      const token = createSessionToken()
      const expiresAt = new Date(Date.now() + SESSION_TTL_MS)
      await client.query(
        'INSERT INTO auth_sessions (account_id, token_hash, expires_at) VALUES ($1, $2, $3)',
        [account.id, hashSessionToken(token), expiresAt],
      )
      await client.query('COMMIT')
      setSessionCookie(response, token)
    } catch (error) {
      await client.query('ROLLBACK')
      if (isUniqueViolation(error)) {
        response.status(409).json({
          error: { code: 'ACCOUNT_EXISTS', message: 'An account already uses that email address or phone number.' },
        })
        return
      }
      throw error
    } finally {
      client.release()
    }

    response.status(201).json({
      user: {
        id: account.id,
        displayName: account.display_name,
        email: account.email,
        phone: account.phone,
        avatarUrl: null,
        role: account.role,
        accessStatus: account.access_status,
        accessExpiresAt: account.access_expires_at,
      },
    })
  } catch (error) {
    next(error)
  }
})

authRouter.post('/login', loginLimiter, async (request, response, next) => {
  const parsed = loginSchema.safeParse(request.body)
  if (!parsed.success) {
    response.status(400).json(validationError(parsed.error.issues))
    return
  }

  const { identifier, password } = parsed.data

  try {
    const result = await pool.query<{
      id: string
      display_name: string
      email: string | null
      phone: string | null
      avatar_url: string | null
      password_hash: string
      is_active: boolean
      role: 'student' | 'admin' | 'payment_reviewer'
      access_status: 'free' | 'pending_payment' | 'paid'
      access_expires_at: Date | null
    }>(
      `SELECT student_accounts.id, student_accounts.display_name, student_accounts.email, student_accounts.phone,
              student_accounts.avatar_url, student_accounts.password_hash, student_accounts.is_active, student_accounts.role,
              CASE WHEN settings.enabled IS FALSE THEN 'free' ELSE student_accounts.access_status END AS access_status,
              CASE WHEN settings.enabled IS FALSE THEN NULL ELSE student_accounts.access_expires_at END AS access_expires_at
       FROM student_accounts
       LEFT JOIN payment_settings settings ON settings.id = 1
       WHERE (student_accounts.email IS NOT NULL AND lower(student_accounts.email) = lower($1))
          OR (student_accounts.phone IS NOT NULL AND student_accounts.phone = $1)
       LIMIT 1`,
      [identifier],
    )

    const account = result.rows[0]
    const passwordMatches = account
      ? await bcrypt.compare(password, account.password_hash)
      : await bcrypt.compare(password, await dummyPasswordHash)

    if (!account || !passwordMatches || !account.is_active) {
      response.status(401).json({ error: { code: 'INVALID_CREDENTIALS', message: 'Email/phone or password is incorrect.' } })
      return
    }

    await issueSession(account.id, response)
    response.json({
      user: {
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
        accessExpiresAt: account.access_expires_at,
      },
    })
  } catch (error) {
    next(error)
  }
})

authRouter.get('/me', optionalStudentSession, (request, response) => {
  const student = request.student
  if (!student) {
    clearSessionCookie(response)
    response.json({ user: null })
    return
  }

  const token: unknown = request.cookies?.[SESSION_COOKIE]
  if (typeof token === 'string') setSessionCookie(response, token)

  response.json({
    user: {
      id: student.id,
      displayName: student.displayName,
      email: student.email,
      phone: student.phone,
      avatarUrl: student.avatarUrl,
      role: student.role,
      accessStatus: student.accessStatus,
      accessExpiresAt: student.accessExpiresAt,
    },
  })
})

authRouter.put('/me', requireStudentSession, async (request, response, next) => {
  const parsed = profileSchema.safeParse(request.body)
  if (!parsed.success) {
    response.status(400).json(validationError(parsed.error.issues))
    return
  }

  try {
    const { displayName, email, phone, avatarUrl, currentPassword, newPassword } = parsed.data
    if (newPassword) {
      const current = await pool.query<{ password_hash: string }>(
        'SELECT password_hash FROM student_accounts WHERE id = $1',
        [request.student!.id],
      )
      const account = current.rows[0]
      if (!account || !(await bcrypt.compare(currentPassword!, account.password_hash))) {
        response.status(400).json({ error: { code: 'CURRENT_PASSWORD_INVALID', message: 'Current password is incorrect.' } })
        return
      }
    }

    const passwordHash = newPassword ? await bcrypt.hash(newPassword, 12) : null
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
      `UPDATE student_accounts
         SET display_name = $2, email = $3, phone = $4, avatar_url = $5,
           password_hash = COALESCE($6, password_hash), updated_at = now()
       WHERE id = $1
         RETURNING id, display_name, email, phone, avatar_url, role, access_status, access_expires_at`,
        [request.student!.id, displayName, email?.toLowerCase() ?? null, phone, avatarUrl, passwordHash],
    )
    const user = result.rows[0]
    response.json({
      user: {
        id: user!.id,
        displayName: user!.display_name,
        email: user!.email,
        phone: user!.phone,
        avatarUrl: user!.avatar_url,
        role: user!.role,
        accessStatus: request.student!.accessStatus,
        accessExpiresAt: request.student!.accessExpiresAt,
      },
    })
  } catch (error) {
    if (isUniqueViolation(error)) {
      response.status(409).json({ error: { code: 'ACCOUNT_EXISTS', message: 'An account already uses that email address or phone number.' } })
      return
    }
    next(error)
  }
})

authRouter.post(
  '/me/avatar',
  requireStudentSession,
  express.raw({ type: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'], limit: '5mb' }),
  async (request, response, next) => {
    if (!Buffer.isBuffer(request.body) || request.body.length === 0) {
      response.status(415).json({ error: { code: 'UNSUPPORTED_IMAGE', message: 'Choose a JPEG, PNG, WebP, or GIF image.' } })
      return
    }

    const contentType = request.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
    const imageTypes = [
      { type: 'image/jpeg', extension: '.jpg', matches: (image: Buffer) => image.length >= 3 && image[0] === 0xff && image[1] === 0xd8 && image[2] === 0xff },
      { type: 'image/png', extension: '.png', matches: (image: Buffer) => image.length >= 8 && image.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) },
      { type: 'image/webp', extension: '.webp', matches: (image: Buffer) => image.length >= 12 && image.toString('ascii', 0, 4) === 'RIFF' && image.toString('ascii', 8, 12) === 'WEBP' },
      { type: 'image/gif', extension: '.gif', matches: (image: Buffer) => image.length >= 6 && (image.toString('ascii', 0, 6) === 'GIF87a' || image.toString('ascii', 0, 6) === 'GIF89a') },
    ]
    const imageType = imageTypes.find((candidate) => candidate.matches(request.body))
    if (!imageType || imageType.type !== contentType) {
      response.status(415).json({ error: { code: 'UNSUPPORTED_IMAGE', message: 'The file must be a valid JPEG, PNG, WebP, or GIF image.' } })
      return
    }

    const assetId = randomUUID()
    let uploadedPublicId: string | undefined
    try {
      const uploaded = await uploadCloudinaryImage(request.body, `ngat_assets_${assetId}`, 'authenticated')
      uploadedPublicId = uploaded.public_id
      const avatarUrl = `/content/user-assets/cld_${assetId}.${uploaded.format}`
      await pool.query(
        'UPDATE student_accounts SET avatar_url = $2, updated_at = now() WHERE id = $1',
        [request.student!.id, avatarUrl],
      )
      response.status(201).json({ avatarUrl })
    } catch (error) {
      if (uploadedPublicId) {
        try {
          await deleteCloudinaryImage(uploadedPublicId, 'authenticated')
        } catch (cleanupError) {
          console.error('Could not remove an incomplete Cloudinary avatar upload:', cleanupError)
        }
      }
      next(error)
    }
  },
)

authRouter.post('/logout', async (request, response, next) => {
  const token: unknown = request.cookies?.[SESSION_COOKIE]
  clearSessionCookie(response)

  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{40,50}$/.test(token)) {
    response.status(204).end()
    return
  }

  try {
    await pool.query(
      'UPDATE auth_sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL',
      [hashSessionToken(token)],
    )
    response.status(204).end()
  } catch (error) {
    next(error)
  }
})
