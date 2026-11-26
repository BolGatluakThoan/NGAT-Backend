import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import express, { Router } from 'express'
import bcrypt from 'bcryptjs'
import { fileURLToPath } from 'node:url'
import type { PoolClient } from 'pg'
import type { Response } from 'express'
import { z } from 'zod'
import { requireAdmin, requireStudentSession } from '../auth/middleware.js'
import { pool } from '../db/pool.js'

export const adminRouter = Router()
adminRouter.use(requireStudentSession, requireAdmin)

const uuidSchema = z.uuid()
const userAssetsDirectory = fileURLToPath(new URL('../../assets/user-content/', import.meta.url))
const brandingAssetsDirectory = fileURLToPath(new URL('../../assets/branding/', import.meta.url))
function isInternalImagePath(value: string) {
  const pathname = value.split(/[?#]/, 1)[0] ?? ''
  if (!pathname.startsWith('/api/v1/content/user-assets/') && !pathname.startsWith('/api/v1/content/assets/')) return false
  try {
    const decodedPath = decodeURIComponent(pathname)
    return !decodedPath.includes('\\')
      && ![...decodedPath].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
      && !decodedPath.split('/').some((segment) => segment === '.' || segment === '..')
  } catch {
    return false
  }
}
const imageUrlSchema = z.string().trim().max(2048).refine((value) => {
  if (isInternalImagePath(value)) return true
  try {
    const url = new URL(value)
    return (url.protocol === 'https:' || url.protocol === 'http:')
      && Boolean(url.hostname)
      && !url.username
      && !url.password
  } catch {
    return false
  }
}, 'Use an HTTP(S) image link or an image uploaded to this app.')

const subjectCreateSchema = z.object({
  name: z.string().trim().min(1).max(160),
  description: z.string().trim().max(5000).default(''),
  imageUrl: imageUrlSchema.nullable().default(null),
  imageAlt: z.string().trim().max(300).nullable().default(null),
  displayOrder: z.number().int().min(0).default(0),
  isPublished: z.boolean().default(false),
}).strict()

const subjectUpdateSchema = z.object({
  name: z.string().trim().min(1).max(160),
  description: z.string().trim().max(5000),
  imageUrl: imageUrlSchema.nullable(),
  imageAlt: z.string().trim().max(300).nullable(),
  displayOrder: z.number().int().min(0),
  isPublished: z.boolean(),
}).strict()

const quizQuestionSchema = z.object({
  q: z.string().trim().min(1),
  opts: z.array(z.string().trim().min(1)).min(2),
  correct: z.number().int().min(0),
  explanation: z.string().optional(),
  group: z.string().optional(),
  type: z.string().optional(),
  passage: z.string().optional(),
  diagram: z.string().optional(),
  imageUrl: imageUrlSchema.optional(),
  imageAlt: z.string().max(300).optional(),
}).passthrough().superRefine((question, context) => {
  if (question.correct >= question.opts.length) {
    context.addIssue({ code: 'custom', path: ['correct'], message: 'Correct answer must match one of the choices.' })
  }
})

const lessonContentSchema = z.record(z.string(), z.unknown()).superRefine((content, context) => {
  if (content.imageUrl !== undefined && !imageUrlSchema.safeParse(content.imageUrl).success) {
    context.addIssue({ code: 'custom', path: ['imageUrl'], message: 'Use an HTTP(S) image link or an image uploaded to this app.' })
  }
  if (content.imageAlt !== undefined && (typeof content.imageAlt !== 'string' || content.imageAlt.length > 300)) {
    context.addIssue({ code: 'custom', path: ['imageAlt'], message: 'Image description must be 300 characters or fewer.' })
  }
  if (content.quiz !== undefined) {
    const parsedQuiz = z.array(quizQuestionSchema).min(1).safeParse(content.quiz)
    if (!parsedQuiz.success) {
      for (const issue of parsedQuiz.error.issues) {
        context.addIssue({ code: 'custom', path: ['quiz', ...issue.path], message: issue.message })
      }
    }
  }
  if (content.quizKind !== undefined && content.quizKind !== 'practice' && content.quizKind !== 'mock') {
    context.addIssue({ code: 'custom', path: ['quizKind'], message: 'Quiz type must be practice or mock.' })
  }
  if (content.quizDurationMinutes !== undefined
    && (typeof content.quizDurationMinutes !== 'number' || !Number.isInteger(content.quizDurationMinutes) || content.quizDurationMinutes < 1)) {
    context.addIssue({ code: 'custom', path: ['quizDurationMinutes'], message: 'Quiz time limit must be a positive whole number.' })
  }
  for (const key of ['quizInstructions', 'quizDifficulty']) {
    if (content[key] !== undefined && typeof content[key] !== 'string') {
      context.addIssue({ code: 'custom', path: [key], message: 'Value must be text.' })
    }
  }
})

const lessonCreateSchema = z.object({
  subjectId: z.uuid(),
  parentId: z.uuid().nullable().default(null),
  title: z.string().trim().min(1).max(200),
  summary: z.string().trim().max(5000).default(''),
  content: lessonContentSchema.default({}),
  durationMinutes: z.number().int().positive().nullable().default(null),
  displayOrder: z.number().int().min(0).default(0),
  isPublished: z.boolean().default(false),
}).strict()

const lessonUpdateSchema = z.object({
  subjectId: z.uuid(),
  parentId: z.uuid().nullable(),
  title: z.string().trim().min(1).max(200),
  summary: z.string().trim().max(5000),
  content: lessonContentSchema,
  durationMinutes: z.number().int().positive().nullable(),
  displayOrder: z.number().int().min(0),
  isPublished: z.boolean(),
}).strict()

const adminAccountSchema = z.object({
  displayName: z.string().trim().min(1).max(100),
  email: z.string().trim().email().max(254).optional(),
  phone: z.string().trim().regex(/^\+[1-9][0-9]{7,14}$/, 'Use an international phone number, such as +251912345678.').optional(),
  password: z.string().min(6).max(72).refine((value) => Buffer.byteLength(value, 'utf8') <= 72, 'Password must be 72 bytes or fewer.'),
  role: z.enum(['student', 'admin', 'payment_reviewer']).default('student'),
}).strict().refine((account) => account.email !== undefined || account.phone !== undefined, {
  message: 'Provide an email address, a phone number, or both.',
  path: ['email'],
})

const adminAccountUpdateSchema = z.object({
  displayName: z.string().trim().min(1).max(100),
  email: z.string().trim().email().max(254).nullable(),
  phone: z.string().trim().regex(/^\+[1-9][0-9]{7,14}$/, 'Use an international phone number, such as +251912345678.').nullable(),
  temporaryPassword: z.string().min(6).max(72).refine((value) => Buffer.byteLength(value, 'utf8') <= 72, 'Password must be 72 bytes or fewer.').optional(),
  role: z.enum(['student', 'admin', 'payment_reviewer']).optional(),
}).strict().refine((account) => account.email !== null || account.phone !== null, {
  message: 'Provide an email address, a phone number, or both.',
  path: ['email'],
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

async function inTransaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const result = await work(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

async function writeAudit(
  client: PoolClient,
  actorId: string,
  action: 'create' | 'update' | 'delete',
  entityType: 'subject' | 'lesson' | 'account',
  entityId: string,
  fields: string[],
) {
  await client.query(
    `INSERT INTO admin_audit_events (actor_id, actor_name, action, entity_type, entity_id, changed_fields)
     SELECT account.id, account.display_name, $2, $3, $4, $5
     FROM student_accounts account
     WHERE account.id = $1`,
    [actorId, action, entityType, entityId, JSON.stringify({ fields })],
  )
}

function validateId(rawId: string, response: Response): string | undefined {
  const parsed = uuidSchema.safeParse(rawId)
  if (!parsed.success) {
    response.status(400).json({ error: { code: 'INVALID_ID', message: 'The requested ID is invalid.' } })
    return undefined
  }
  return parsed.data
}

adminRouter.get('/users', async (_request, response, next) => {
  try {
    const result = await pool.query<{
      id: string
      display_name: string
      email: string | null
      phone: string | null
      role: 'student' | 'admin' | 'payment_reviewer'
      is_active: boolean
      created_at: Date
    }>(
      `SELECT id, display_name, email, phone, role, is_active, created_at
       FROM student_accounts ORDER BY created_at DESC`,
    )
    response.json({ users: result.rows.map((user) => ({
      id: user.id,
      displayName: user.display_name,
      email: user.email,
      phone: user.phone,
      role: user.role,
      isActive: user.is_active,
      createdAt: user.created_at,
    })) })
  } catch (error) {
    next(error)
  }
})

adminRouter.patch('/users/:userId/registration-notification-read', async (request, response, next) => {
  const userId = validateId(request.params.userId ?? '', response)
  if (!userId) return

  try {
    const result = await pool.query<{ registration_notification_read_at: Date }>(
      `UPDATE student_accounts
       SET registration_notification_read_at = COALESCE(registration_notification_read_at, now())
       WHERE id = $1 AND role = 'student'
       RETURNING registration_notification_read_at`,
      [userId],
    )
    if (!result.rows[0]) {
      response.status(404).json({ error: { code: 'USER_NOT_FOUND', message: 'Student account not found.' } })
      return
    }
    response.json({ readAt: result.rows[0].registration_notification_read_at })
  } catch (error) {
    next(error)
  }
})

adminRouter.get('/contact-messages', async (_request, response, next) => {
  try {
    const result = await pool.query<{
      id: string
      name: string
      email: string | null
      phone: string | null
      message: string
      created_at: Date
    }>(
      `SELECT id, name, email, phone, message, created_at
       FROM contact_messages ORDER BY created_at DESC LIMIT 200`,
    )
    response.json({ messages: result.rows.map((message) => ({
      id: message.id,
      name: message.name,
      email: message.email,
      phone: message.phone,
      message: message.message,
      createdAt: message.created_at,
    })) })
  } catch (error) {
    next(error)
  }
})

adminRouter.get('/notifications', async (_request, response, next) => {
  try {
    const [messageCountResult, messagesResult, registrationCountResult, registrationsResult] = await Promise.all([
      pool.query<{ unread_count: number }>(
        'SELECT count(*)::int AS unread_count FROM contact_messages WHERE read_at IS NULL',
      ),
      pool.query<{
        id: string
        name: string
        message: string
        created_at: Date
      }>(
        `SELECT id, name, message, created_at
         FROM contact_messages WHERE read_at IS NULL
         ORDER BY created_at DESC LIMIT 5`,
      ),
      pool.query<{ unread_count: number }>(
        `SELECT count(*)::int AS unread_count
         FROM student_accounts
         WHERE role = 'student' AND registration_notification_read_at IS NULL`,
      ),
      pool.query<{
        id: string
        display_name: string
        created_at: Date
      }>(
        `SELECT id, display_name, created_at
         FROM student_accounts
         WHERE role = 'student' AND registration_notification_read_at IS NULL
         ORDER BY created_at DESC LIMIT 5`,
      ),
    ])
    const notifications = [
      ...messagesResult.rows.map((message) => ({
        id: message.id,
        type: 'contact' as const,
        title: `New message from ${message.name}`,
        message: message.message.slice(0, 180),
        createdAt: message.created_at,
      })),
      ...registrationsResult.rows.map((registration) => ({
        id: registration.id,
        type: 'registration' as const,
        title: `New student: ${registration.display_name}`,
        message: 'A new student account was registered.',
        createdAt: registration.created_at,
      })),
    ].sort((first, second) => second.createdAt.getTime() - first.createdAt.getTime()).slice(0, 5)

    response.json({
      unreadCount: (messageCountResult.rows[0]?.unread_count ?? 0)
        + (registrationCountResult.rows[0]?.unread_count ?? 0),
      notifications,
    })
  } catch (error) {
    next(error)
  }
})

adminRouter.patch('/contact-messages/:messageId/read', async (request, response, next) => {
  const messageId = validateId(request.params.messageId ?? '', response)
  if (!messageId) return

  try {
    const result = await pool.query<{ read_at: Date }>(
      `UPDATE contact_messages SET read_at = COALESCE(read_at, now())
       WHERE id = $1 RETURNING read_at`,
      [messageId],
    )
    if (!result.rows[0]) {
      response.status(404).json({ error: { code: 'MESSAGE_NOT_FOUND', message: 'Contact message not found.' } })
      return
    }
    response.json({ readAt: result.rows[0].read_at })
  } catch (error) {
    next(error)
  }
})

adminRouter.delete('/contact-messages/:messageId', async (request, response, next) => {
  const messageId = validateId(request.params.messageId ?? '', response)
  if (!messageId) return

  try {
    const result = await pool.query(
      'DELETE FROM contact_messages WHERE id = $1',
      [messageId],
    )
    if (result.rowCount === 0) {
      response.status(404).json({ error: { code: 'MESSAGE_NOT_FOUND', message: 'Contact message not found.' } })
      return
    }
    response.status(204).end()
  } catch (error) {
    next(error)
  }
})

adminRouter.post('/users', async (request, response, next) => {
  const parsed = adminAccountSchema.safeParse(request.body)
  if (!parsed.success) {
    response.status(400).json(validationError(parsed.error.issues))
    return
  }

  try {
    const passwordHash = await bcrypt.hash(parsed.data.password, 12)
    const user = await inTransaction(async (client) => {
      const result = await client.query<{
      id: string
      display_name: string
      email: string | null
      phone: string | null
      role: 'student' | 'admin' | 'payment_reviewer'
      is_active: boolean
      created_at: Date
      }>(
        `INSERT INTO student_accounts (display_name, email, phone, password_hash, role)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, display_name, email, phone, role, is_active, created_at`,
        [parsed.data.displayName, parsed.data.email?.toLowerCase() ?? null, parsed.data.phone ?? null, passwordHash, parsed.data.role],
      )
      const createdUser = result.rows[0]!
      await writeAudit(client, request.student!.id, 'create', 'account', createdUser.id, ['displayName', 'email', 'phone', 'role'])
      return createdUser
    })
    response.status(201).json({ user: {
      id: user.id,
      displayName: user.display_name,
      email: user.email,
      phone: user.phone,
      role: user.role,
      isActive: user.is_active,
      createdAt: user.created_at,
    } })
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === '23505') {
      response.status(409).json({ error: { code: 'ACCOUNT_EXISTS', message: 'An account already uses that email address or phone number.' } })
      return
    }
    next(error)
  }
})

adminRouter.patch('/users/:userId/status', async (request, response, next) => {
  const userId = validateId(request.params.userId ?? '', response)
  if (!userId) return
  const parsed = z.object({ isActive: z.boolean() }).strict().safeParse(request.body)
  if (!parsed.success) {
    response.status(400).json(validationError(parsed.error.issues))
    return
  }
  if (userId === request.student!.id && !parsed.data.isActive) {
    response.status(400).json({ error: { code: 'CANNOT_DEACTIVATE_SELF', message: 'You cannot deactivate your own administrator account.' } })
    return
  }

  try {
    const user = await inTransaction(async (client) => {
      const result = await client.query<{
        id: string
        display_name: string
        email: string | null
        phone: string | null
        role: 'student' | 'admin' | 'payment_reviewer'
        is_active: boolean
        created_at: Date
      }>(
        `UPDATE student_accounts SET is_active = $2, updated_at = now()
         WHERE id = $1
         RETURNING id, display_name, email, phone, role, is_active, created_at`,
        [userId, parsed.data.isActive],
      )
      const account = result.rows[0]
      if (!account) return undefined
      if (!parsed.data.isActive) {
        await client.query(
          'UPDATE auth_sessions SET revoked_at = now() WHERE account_id = $1 AND revoked_at IS NULL',
          [userId],
        )
      }
      await writeAudit(client, request.student!.id, 'update', 'account', account.id, ['isActive'])
      return account
    })

    if (!user) {
      response.status(404).json({ error: { code: 'USER_NOT_FOUND', message: 'Account not found.' } })
      return
    }
    response.json({ user: {
      id: user.id,
      displayName: user.display_name,
      email: user.email,
      phone: user.phone,
      role: user.role,
      isActive: user.is_active,
      createdAt: user.created_at,
    } })
  } catch (error) {
    next(error)
  }
})

adminRouter.delete('/users/:userId', async (request, response, next) => {
  const userId = validateId(request.params.userId ?? '', response)
  if (!userId) return
  if (userId === request.student!.id) {
    response.status(400).json({ error: { code: 'CANNOT_DELETE_SELF', message: 'You cannot delete your own administrator account.' } })
    return
  }

  try {
    const outcome = await inTransaction(async (client) => {
      const selected = await client.query<{ role: 'student' | 'admin' | 'payment_reviewer' }>(
        'SELECT role FROM student_accounts WHERE id = $1 FOR UPDATE',
        [userId],
      )
      const user = selected.rows[0]
      if (!user) return 'not_found'
      await writeAudit(client, request.student!.id, 'delete', 'account', userId, ['id'])
      await client.query('DELETE FROM student_accounts WHERE id = $1', [userId])
      return 'deleted'
    })

    if (outcome === 'not_found') {
      response.status(404).json({ error: { code: 'USER_NOT_FOUND', message: 'Account not found.' } })
      return
    }
    response.status(204).end()
  } catch (error) {
    next(error)
  }
})

adminRouter.put('/users/:userId', async (request, response, next) => {
  const userId = validateId(request.params.userId ?? '', response)
  if (!userId) return
  const parsed = adminAccountUpdateSchema.safeParse(request.body)
  if (!parsed.success) {
    response.status(400).json(validationError(parsed.error.issues))
    return
  }
  if (userId === request.student!.id && parsed.data.role && parsed.data.role !== request.student!.role) {
    response.status(400).json({ error: { code: 'CANNOT_CHANGE_OWN_ROLE', message: 'You cannot change your own account role.' } })
    return
  }

  try {
    const passwordHash = parsed.data.temporaryPassword
      ? await bcrypt.hash(parsed.data.temporaryPassword, 12)
      : null
    const user = await inTransaction(async (client) => {
      const result = await client.query<{
        id: string
        display_name: string
        email: string | null
        phone: string | null
        role: 'student' | 'admin' | 'payment_reviewer'
        is_active: boolean
        created_at: Date
      }>(
        `UPDATE student_accounts
         SET display_name = $2, email = $3, phone = $4,
             password_hash = COALESCE($5, password_hash),
             role = COALESCE($6, role), updated_at = now()
         WHERE id = $1
         RETURNING id, display_name, email, phone, role, is_active, created_at`,
        [userId, parsed.data.displayName, parsed.data.email?.toLowerCase() ?? null, parsed.data.phone, passwordHash, parsed.data.role ?? null],
      )
      const account = result.rows[0]
      if (!account) return undefined

      if (passwordHash) {
        await client.query(
          'UPDATE auth_sessions SET revoked_at = now() WHERE account_id = $1 AND revoked_at IS NULL',
          [userId],
        )
      }
      const changedFields = ['displayName', 'email', 'phone']
      if (passwordHash) changedFields.push('password')
      if (parsed.data.role) changedFields.push('role')
      await writeAudit(client, request.student!.id, 'update', 'account', account.id, changedFields)
      return account
    })

    if (!user) {
      response.status(404).json({ error: { code: 'USER_NOT_FOUND', message: 'Account not found.' } })
      return
    }
    response.json({ user: {
      id: user.id,
      displayName: user.display_name,
      email: user.email,
      phone: user.phone,
      role: user.role,
      isActive: user.is_active,
      createdAt: user.created_at,
    } })
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === '23505') {
      response.status(409).json({ error: { code: 'ACCOUNT_EXISTS', message: 'An account already uses that email address or phone number.' } })
      return
    }
    next(error)
  }
})

adminRouter.post(
  '/assets/images',
  express.raw({ type: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'], limit: '5mb' }),
  async (request, response, next) => {
    if (!Buffer.isBuffer(request.body) || request.body.length === 0) {
      response.status(415).json({ error: { code: 'UNSUPPORTED_IMAGE', message: 'Choose a JPEG, PNG, WebP, or GIF image.' } })
      return
    }

    const contentType = request.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
    const imageTypes = [
      {
        type: 'image/jpeg',
        extension: '.jpg',
        matches: (image: Buffer) => image.length >= 3 && image[0] === 0xff && image[1] === 0xd8 && image[2] === 0xff,
      },
      {
        type: 'image/png',
        extension: '.png',
        matches: (image: Buffer) => image.length >= 8 && image.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
      },
      {
        type: 'image/webp',
        extension: '.webp',
        matches: (image: Buffer) => image.length >= 12
          && image.toString('ascii', 0, 4) === 'RIFF'
          && image.toString('ascii', 8, 12) === 'WEBP',
      },
      {
        type: 'image/gif',
        extension: '.gif',
        matches: (image: Buffer) => image.length >= 6
          && (image.toString('ascii', 0, 6) === 'GIF87a' || image.toString('ascii', 0, 6) === 'GIF89a'),
      },
    ]
    const detectedType = imageTypes.find((imageType) => imageType.matches(request.body))
    if (!detectedType || detectedType.type !== contentType) {
      response.status(415).json({ error: { code: 'UNSUPPORTED_IMAGE', message: 'The file must be a valid JPEG, PNG, WebP, or GIF image.' } })
      return
    }

    try {
      const filename = `${randomUUID()}${detectedType.extension}`
      await mkdir(userAssetsDirectory, { recursive: true })
      await writeFile(path.join(userAssetsDirectory, filename), request.body, { flag: 'wx' })
      response.status(201).json({ path: `/content/user-assets/${filename}` })
    } catch (error) {
      next(error)
    }
  },
)

adminRouter.post(
  '/branding/logo',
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

    try {
      const filename = `${randomUUID()}${imageType.extension}`
      await mkdir(brandingAssetsDirectory, { recursive: true })
      await writeFile(path.join(brandingAssetsDirectory, filename), request.body, { flag: 'wx' })
      response.status(201).json({ path: `/branding-assets/${filename}` })
    } catch (error) {
      next(error)
    }
  },
)

adminRouter.get('/subjects', async (_request, response, next) => {
  try {
    const result = await pool.query<{
      id: string
      name: string
      description: string
      image_url: string | null
      image_alt: string | null
      display_order: number
      is_published: boolean
      lesson_count: number
      updated_at: Date
    }>(
      `SELECT s.id, s.name, s.description, s.image_url, s.image_alt, s.display_order, s.is_published,
              count(l.id)::int AS lesson_count, s.updated_at
       FROM subjects s
       LEFT JOIN lessons l ON l.subject_id = s.id
       GROUP BY s.id
       ORDER BY s.display_order, s.name`,
    )
    response.json({
      subjects: result.rows.map((subject) => ({
        id: subject.id,
        name: subject.name,
        description: subject.description,
        imageUrl: subject.image_url,
        imageAlt: subject.image_alt,
        displayOrder: subject.display_order,
        isPublished: subject.is_published,
        lessonCount: subject.lesson_count,
        updatedAt: subject.updated_at,
      })),
    })
  } catch (error) {
    next(error)
  }
})

adminRouter.post('/subjects', async (request, response, next) => {
  const parsed = subjectCreateSchema.safeParse(request.body)
  if (!parsed.success) {
    response.status(400).json(validationError(parsed.error.issues))
    return
  }

  try {
    const subject = await inTransaction(async (client) => {
      const result = await client.query<{
        id: string
        name: string
        description: string
        image_url: string | null
        image_alt: string | null
        display_order: number
        is_published: boolean
        updated_at: Date
      }>(
        `INSERT INTO subjects (name, description, image_url, image_alt, display_order, is_published)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, name, description, image_url, image_alt, display_order, is_published, updated_at`,
        [parsed.data.name, parsed.data.description, parsed.data.imageUrl, parsed.data.imageAlt, parsed.data.displayOrder, parsed.data.isPublished],
      )
      const row = result.rows[0]!
      await writeAudit(client, request.student!.id, 'create', 'subject', row.id, Object.keys(parsed.data))
      return row
    })

    response.status(201).json({
      subject: {
        id: subject.id,
        name: subject.name,
        description: subject.description,
        imageUrl: subject.image_url,
        imageAlt: subject.image_alt,
        displayOrder: subject.display_order,
        isPublished: subject.is_published,
        updatedAt: subject.updated_at,
      },
    })
  } catch (error) {
    next(error)
  }
})

adminRouter.put('/subjects/:subjectId', async (request, response, next) => {
  const subjectId = validateId(request.params.subjectId ?? '', response)
  if (!subjectId) return
  const parsed = subjectUpdateSchema.safeParse(request.body)
  if (!parsed.success) {
    response.status(400).json(validationError(parsed.error.issues))
    return
  }

  try {
    const subject = await inTransaction(async (client) => {
      const result = await client.query<{
        id: string
        name: string
        description: string
        image_url: string | null
        image_alt: string | null
        display_order: number
        is_published: boolean
        updated_at: Date
      }>(
        `UPDATE subjects
         SET name = $2, description = $3, image_url = $4, image_alt = $5,
             display_order = $6, is_published = $7, updated_at = now()
         WHERE id = $1
         RETURNING id, name, description, image_url, image_alt, display_order, is_published, updated_at`,
        [subjectId, parsed.data.name, parsed.data.description, parsed.data.imageUrl, parsed.data.imageAlt, parsed.data.displayOrder, parsed.data.isPublished],
      )
      const row = result.rows[0]
      if (!row) return undefined
      await writeAudit(client, request.student!.id, 'update', 'subject', row.id, Object.keys(parsed.data))
      return row
    })
    if (!subject) {
      response.status(404).json({ error: { code: 'SUBJECT_NOT_FOUND', message: 'Subject not found.' } })
      return
    }

    response.json({
      subject: {
        id: subject.id,
        name: subject.name,
        description: subject.description,
        imageUrl: subject.image_url,
        imageAlt: subject.image_alt,
        displayOrder: subject.display_order,
        isPublished: subject.is_published,
        updatedAt: subject.updated_at,
      },
    })
  } catch (error) {
    next(error)
  }
})

adminRouter.delete('/subjects/:subjectId', async (request, response, next) => {
  const subjectId = validateId(request.params.subjectId ?? '', response)
  if (!subjectId) return

  try {
    const outcome = await inTransaction(async (client) => {
      const subject = await client.query('SELECT id FROM subjects WHERE id = $1 FOR UPDATE', [subjectId])
      if (subject.rowCount === 0) return 'not_found'

      const children = await client.query<{ id: string }>(
        'DELETE FROM lessons WHERE subject_id = $1 AND parent_id IS NOT NULL RETURNING id',
        [subjectId],
      )
      for (const lesson of children.rows) {
        await writeAudit(client, request.student!.id, 'delete', 'lesson', lesson.id, ['id'])
      }

      const lessons = await client.query<{ id: string }>(
        'DELETE FROM lessons WHERE subject_id = $1 RETURNING id',
        [subjectId],
      )
      for (const lesson of lessons.rows) {
        await writeAudit(client, request.student!.id, 'delete', 'lesson', lesson.id, ['id'])
      }

      await writeAudit(client, request.student!.id, 'delete', 'subject', subjectId, ['id'])
      await client.query('DELETE FROM subjects WHERE id = $1', [subjectId])
      return 'deleted'
    })

    if (outcome === 'not_found') {
      response.status(404).json({ error: { code: 'SUBJECT_NOT_FOUND', message: 'Subject not found.' } })
      return
    }
    response.status(204).end()
  } catch (error) {
    next(error)
  }
})

adminRouter.get('/lessons', async (_request, response, next) => {
  try {
    const result = await pool.query<{
      id: string
      subject_id: string
      subject_name: string
      parent_id: string | null
      parent_title: string | null
      title: string
      summary: string
      duration_minutes: number | null
      display_order: number
      is_published: boolean
      updated_at: Date
    }>(
      `SELECT l.id, l.subject_id, s.name AS subject_name, l.parent_id, parent.title AS parent_title,
              l.title, l.summary,
              l.duration_minutes, l.display_order, l.is_published, l.updated_at
       FROM lessons l
       JOIN subjects s ON s.id = l.subject_id
       LEFT JOIN lessons parent ON parent.id = l.parent_id
       ORDER BY s.display_order, s.name, l.parent_id NULLS FIRST, l.display_order, l.title`,
    )
    response.json({
      lessons: result.rows.map((lesson) => ({
        id: lesson.id,
        subjectId: lesson.subject_id,
        subjectName: lesson.subject_name,
        parentId: lesson.parent_id,
        parentTitle: lesson.parent_title,
        title: lesson.title,
        summary: lesson.summary,
        durationMinutes: lesson.duration_minutes,
        displayOrder: lesson.display_order,
        isPublished: lesson.is_published,
        updatedAt: lesson.updated_at,
      })),
    })
  } catch (error) {
    next(error)
  }
})

adminRouter.get('/lessons/:lessonId', async (request, response, next) => {
  const lessonId = validateId(request.params.lessonId ?? '', response)
  if (!lessonId) return

  try {
    const result = await pool.query<{
      id: string
      subject_id: string
      parent_id: string | null
      title: string
      summary: string
      content: Record<string, unknown>
      duration_minutes: number | null
      display_order: number
      is_published: boolean
      updated_at: Date
    }>(
      `SELECT id, subject_id, parent_id, title, summary, content,
              duration_minutes, display_order, is_published, updated_at
       FROM lessons
       WHERE id = $1`,
      [lessonId],
    )
    const lesson = result.rows[0]
    if (!lesson) {
      response.status(404).json({ error: { code: 'LESSON_NOT_FOUND', message: 'Lesson not found.' } })
      return
    }

    response.json({
      lesson: {
        id: lesson.id,
        subjectId: lesson.subject_id,
        parentId: lesson.parent_id,
        title: lesson.title,
        summary: lesson.summary,
        content: lesson.content,
        durationMinutes: lesson.duration_minutes,
        displayOrder: lesson.display_order,
        isPublished: lesson.is_published,
        updatedAt: lesson.updated_at,
      },
    })
  } catch (error) {
    next(error)
  }
})

adminRouter.post('/lessons', async (request, response, next) => {
  const parsed = lessonCreateSchema.safeParse(request.body)
  if (!parsed.success) {
    response.status(400).json(validationError(parsed.error.issues))
    return
  }

  try {
    const subjectExists = await pool.query('SELECT 1 FROM subjects WHERE id = $1', [parsed.data.subjectId])
    if (subjectExists.rowCount === 0) {
      response.status(404).json({ error: { code: 'SUBJECT_NOT_FOUND', message: 'Select an existing subject for this lesson.' } })
      return
    }
    if (parsed.data.parentId) {
      const parentExists = await pool.query(
        'SELECT 1 FROM lessons WHERE id = $1 AND subject_id = $2 AND parent_id IS NULL',
        [parsed.data.parentId, parsed.data.subjectId],
      )
      if (parentExists.rowCount === 0) {
        response.status(400).json({ error: { code: 'INVALID_LESSON_PARENT', message: 'Choose a top-level lesson in the selected subject.' } })
        return
      }
    }

    const lesson = await inTransaction(async (client) => {
      const result = await client.query<{
        id: string
        subject_id: string
        parent_id: string | null
        title: string
        summary: string
        content: Record<string, unknown>
        duration_minutes: number | null
        display_order: number
        is_published: boolean
        updated_at: Date
      }>(
        `INSERT INTO lessons
         (subject_id, parent_id, title, summary, content, duration_minutes, display_order, is_published)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id, subject_id, parent_id, title, summary, content, duration_minutes, display_order, is_published, updated_at`,
        [
          parsed.data.subjectId, parsed.data.parentId, parsed.data.title, parsed.data.summary, parsed.data.content,
          parsed.data.durationMinutes, parsed.data.displayOrder, parsed.data.isPublished,
        ],
      )
      const row = result.rows[0]!
      await writeAudit(client, request.student!.id, 'create', 'lesson', row.id, Object.keys(parsed.data))
      return row
    })

    response.status(201).json({
      lesson: {
        id: lesson.id,
        subjectId: lesson.subject_id,
        parentId: lesson.parent_id,
        title: lesson.title,
        summary: lesson.summary,
        content: lesson.content,
        durationMinutes: lesson.duration_minutes,
        displayOrder: lesson.display_order,
        isPublished: lesson.is_published,
        updatedAt: lesson.updated_at,
      },
    })
  } catch (error) {
    next(error)
  }
})

adminRouter.put('/lessons/:lessonId', async (request, response, next) => {
  const lessonId = validateId(request.params.lessonId ?? '', response)
  if (!lessonId) return
  const parsed = lessonUpdateSchema.safeParse(request.body)
  if (!parsed.success) {
    response.status(400).json(validationError(parsed.error.issues))
    return
  }

  try {
    const subjectExists = await pool.query('SELECT 1 FROM subjects WHERE id = $1', [parsed.data.subjectId])
    if (subjectExists.rowCount === 0) {
      response.status(404).json({ error: { code: 'SUBJECT_NOT_FOUND', message: 'Select an existing subject for this lesson.' } })
      return
    }
    if (parsed.data.parentId) {
      const parentExists = await pool.query(
        'SELECT 1 FROM lessons WHERE id = $1 AND subject_id = $2 AND parent_id IS NULL AND id <> $3',
        [parsed.data.parentId, parsed.data.subjectId, lessonId],
      )
      if (parentExists.rowCount === 0) {
        response.status(400).json({ error: { code: 'INVALID_LESSON_PARENT', message: 'Choose a different top-level lesson in the selected subject.' } })
        return
      }
    }
    const hierarchyResult = await pool.query<{ has_children: boolean; current_subject_id: string }>(
      `SELECT EXISTS (SELECT 1 FROM lessons child WHERE child.parent_id = lesson.id) AS has_children,
              lesson.subject_id AS current_subject_id
       FROM lessons lesson
       WHERE lesson.id = $1`,
      [lessonId],
    )
    const currentHierarchy = hierarchyResult.rows[0]
    if (currentHierarchy?.has_children
      && (parsed.data.parentId !== null || parsed.data.subjectId !== currentHierarchy.current_subject_id)) {
      response.status(400).json({ error: { code: 'LESSON_HAS_CHILDREN', message: 'A lesson with sub-lessons must remain top-level in its current subject.' } })
      return
    }

    const lesson = await inTransaction(async (client) => {
      const result = await client.query<{
        id: string
        subject_id: string
        parent_id: string | null
        title: string
        summary: string
        content: Record<string, unknown>
        duration_minutes: number | null
        display_order: number
        is_published: boolean
        updated_at: Date
      }>(
        `UPDATE lessons
         SET subject_id = $2, parent_id = $3, title = $4, summary = $5, content = $6,
             duration_minutes = $7, display_order = $8, is_published = $9, updated_at = now()
         WHERE id = $1
         RETURNING id, subject_id, parent_id, title, summary, content, duration_minutes, display_order, is_published, updated_at`,
        [
          lessonId, parsed.data.subjectId, parsed.data.parentId, parsed.data.title, parsed.data.summary, parsed.data.content,
          parsed.data.durationMinutes, parsed.data.displayOrder, parsed.data.isPublished,
        ],
      )
      const row = result.rows[0]
      if (!row) return undefined
      await writeAudit(client, request.student!.id, 'update', 'lesson', row.id, Object.keys(parsed.data))
      return row
    })
    if (!lesson) {
      response.status(404).json({ error: { code: 'LESSON_NOT_FOUND', message: 'Lesson not found.' } })
      return
    }

    response.json({
      lesson: {
        id: lesson.id,
        subjectId: lesson.subject_id,
        parentId: lesson.parent_id,
        title: lesson.title,
        summary: lesson.summary,
        content: lesson.content,
        durationMinutes: lesson.duration_minutes,
        displayOrder: lesson.display_order,
        isPublished: lesson.is_published,
        updatedAt: lesson.updated_at,
      },
    })
  } catch (error) {
    next(error)
  }
})

adminRouter.delete('/lessons/:lessonId', async (request, response, next) => {
  const lessonId = validateId(request.params.lessonId ?? '', response)
  if (!lessonId) return

  try {
    const outcome = await inTransaction(async (client) => {
      const lesson = await client.query('SELECT id FROM lessons WHERE id = $1 FOR UPDATE', [lessonId])
      if (lesson.rowCount === 0) return 'not_found'

      const children = await client.query<{ id: string }>(
        'DELETE FROM lessons WHERE parent_id = $1 RETURNING id',
        [lessonId],
      )
      for (const child of children.rows) {
        await writeAudit(client, request.student!.id, 'delete', 'lesson', child.id, ['id'])
      }

      await writeAudit(client, request.student!.id, 'delete', 'lesson', lessonId, children.rowCount ? ['id', 'children'] : ['id'])
      await client.query('DELETE FROM lessons WHERE id = $1', [lessonId])
      return 'deleted'
    })

    if (outcome === 'not_found') {
      response.status(404).json({ error: { code: 'LESSON_NOT_FOUND', message: 'Lesson not found.' } })
      return
    }
    response.status(204).end()
  } catch (error) {
    next(error)
  }
})
