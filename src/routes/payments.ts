import { randomUUID } from 'node:crypto'
import path from 'node:path'
import express, { Router, type Response } from 'express'
import { fileURLToPath } from 'node:url'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { requireAdmin, requirePaymentReviewer, requireStudentSession } from '../auth/middleware.js'
import { deleteCloudinaryImage, downloadPrivateImage, uploadCloudinaryImage } from '../cloudinary.js'
import { pool } from '../db/pool.js'

export const paymentsRouter = Router()
const receiptDirectory = fileURLToPath(new URL('../../assets/payment-receipts/', import.meta.url))
const uuidSchema = z.uuid()

const methodTypeSchema = z.enum(['telebirr', 'mobile_banking', 'bank_transfer'])
const methodSchema = z.object({
  id: z.uuid().optional(),
  type: methodTypeSchema,
  label: z.string().trim().min(1).max(80),
  institutionName: z.string().trim().max(120).nullable(),
  accountHolder: z.string().trim().min(1).max(120),
  recipientValue: z.string().trim().min(1).max(120),
  instructions: z.string().trim().max(1000),
  isEnabled: z.boolean(),
  displayOrder: z.number().int().min(0).max(1000),
}).strict()

const settingsSchema = z.object({
  enabled: z.boolean(),
  amount: z.number().min(0).max(100000000),
  currency: z.string().trim().regex(/^[A-Z]{3}$/),
  accessDurationDays: z.number().int().min(1).max(3650),
  detailsVisibilityMinutes: z.number().int().min(1).max(1440),
  methods: z.array(methodSchema).max(20),
}).strict().superRefine((settings, context) => {
  const configuredMethodIds = new Set<string>()
  for (const [index, method] of settings.methods.entries()) {
    if (!method.id) continue
    if (configuredMethodIds.has(method.id)) {
      context.addIssue({ code: 'custom', path: ['methods', index, 'id'], message: 'Payment method IDs must be unique.' })
    }
    configuredMethodIds.add(method.id)
  }
  if (settings.enabled && settings.amount <= 0) {
    context.addIssue({ code: 'custom', path: ['amount'], message: 'Set an amount greater than zero before enabling payments.' })
  }
  if (settings.enabled && !settings.methods.some((method) => method.isEnabled)) {
    context.addIssue({ code: 'custom', path: ['methods'], message: 'Enable at least one payment method before enabling payments.' })
  }
})

const paymentSessionSchema = z.object({ methodId: z.uuid() }).strict()
const submissionSchema = z.object({
  sessionId: z.uuid(),
  transactionReference: z.string().trim().min(2).max(120),
  payerIdentifier: z.string().trim().max(120).optional(),
}).strict()
const reviewSchema = z.discriminatedUnion('decision', [
  z.object({
    decision: z.literal('approved'),
    verified: z.literal(true),
    verificationNote: z.string().trim().max(500).optional(),
  }).strict(),
  z.object({
    decision: z.literal('rejected'),
    reason: z.string().trim().min(3).max(500),
  }).strict(),
])

type PaymentMethodRow = {
  id: string
  method_type: 'telebirr' | 'mobile_banking' | 'bank_transfer'
  label: string
  institution_name: string | null
  account_holder: string
  recipient_value: string
  instructions: string
  is_enabled: boolean
  display_order: number
}

function validationError(issues: z.ZodIssue[]) {
  return {
    error: {
      code: 'VALIDATION_ERROR',
      message: 'Check the submitted information.',
      details: issues.map((issue) => ({ field: issue.path.join('.'), message: issue.message })),
    },
  }
}

function validateId(rawId: string | string[] | undefined, response: Response): string | undefined {
  const parsed = uuidSchema.safeParse(Array.isArray(rawId) ? rawId[0] ?? '' : rawId ?? '')
  if (!parsed.success) {
    response.status(400).json({ error: { code: 'INVALID_ID', message: 'The requested ID is invalid.' } })
    return undefined
  }
  return parsed.data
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

function mapPaymentMethod(method: PaymentMethodRow) {
  return {
    id: method.id,
    type: method.method_type,
    label: method.label,
    institutionName: method.institution_name,
    accountHolder: method.account_holder,
    recipientValue: method.recipient_value,
    instructions: method.instructions,
    isEnabled: method.is_enabled,
    displayOrder: method.display_order,
  }
}

function getImageType(contentType: string | undefined, image: Buffer) {
  const imageTypes = [
    { type: 'image/jpeg', extension: '.jpg', matches: (file: Buffer) => file.length >= 3 && file[0] === 0xff && file[1] === 0xd8 && file[2] === 0xff },
    { type: 'image/png', extension: '.png', matches: (file: Buffer) => file.length >= 8 && file.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) },
    { type: 'image/webp', extension: '.webp', matches: (file: Buffer) => file.length >= 12 && file.toString('ascii', 0, 4) === 'RIFF' && file.toString('ascii', 8, 12) === 'WEBP' },
  ]
  return imageTypes.find((imageType) => imageType.type === contentType && imageType.matches(image))
}

async function cleanupUploadedReceipt(publicId: string) {
  try {
    await deleteCloudinaryImage(publicId, 'authenticated')
  } catch (error) {
    console.error('Could not remove an incomplete Cloudinary payment receipt upload:', error)
  }
}

async function writePaymentAudit(
  client: PoolClient,
  actorId: string,
  action: string,
  entityType: string,
  entityId: string,
  fields: Record<string, unknown>,
) {
  await client.query(
    `INSERT INTO admin_audit_events (actor_id, actor_name, action, entity_type, entity_id, changed_fields)
     SELECT account.id, account.display_name, $2, $3, $4, $5
     FROM student_accounts account
     WHERE account.id = $1`,
    [actorId, action, entityType, entityId, JSON.stringify(fields)],
  )
}

paymentsRouter.get('/me', requireStudentSession, async (request, response, next) => {
  try {
    const result = await pool.query<{
      id: string
      method_label: string
      method_type: 'telebirr' | 'mobile_banking' | 'bank_transfer'
      amount: string
      currency: string
      transaction_reference: string
      status: string
      rejection_reason: string | null
      automated_review_status: 'not_checked' | 'matched' | 'partial' | 'mismatch' | 'uncertain'
      ocr_detected_amount: string | null
      created_at: Date
      reviewed_at: Date | null
      receipt_filename: string | null
    }>(
      `SELECT id, method_label, method_type, amount, currency, transaction_reference,
              status, rejection_reason, automated_review_status, ocr_detected_amount,
              created_at, reviewed_at, receipt_filename
       FROM payment_submissions
       WHERE student_id = $1
       ORDER BY created_at DESC
       LIMIT 20`,
      [request.student!.id],
    )
    response.json({
      accessStatus: request.student!.accessStatus,
      accessExpiresAt: request.student!.accessExpiresAt,
      submissions: result.rows.map((submission) => ({
        id: submission.id,
        methodLabel: submission.method_label,
        methodType: submission.method_type,
        amount: submission.amount,
        currency: submission.currency,
        transactionReference: submission.transaction_reference,
        status: submission.status,
        rejectionReason: submission.rejection_reason,
        automatedReviewStatus: submission.automated_review_status,
        ocrDetectedAmount: submission.ocr_detected_amount,
        createdAt: submission.created_at,
        reviewedAt: submission.reviewed_at,
        hasReceipt: Boolean(submission.receipt_filename),
      })),
    })
  } catch (error) {
    next(error)
  }
})

paymentsRouter.get('/options', requireStudentSession, async (request, response, next) => {
  if (request.student!.accessStatus !== 'pending_payment' && request.student!.accessStatus !== 'expired') {
    response.status(409).json({ error: { code: 'PAYMENT_NOT_REQUIRED', message: 'Your account does not currently require a payment.' } })
    return
  }

  try {
    const [settingsResult, methodsResult] = await Promise.all([
      pool.query<{
        enabled: boolean
        amount: string
        currency: string
        access_duration_days: number
        details_visibility_minutes: number
      }>(
        `SELECT enabled, amount, currency, access_duration_days, details_visibility_minutes
         FROM payment_settings WHERE id = 1`,
      ),
      pool.query<PaymentMethodRow>(
        `SELECT id, method_type, label, institution_name, account_holder, recipient_value,
                instructions, is_enabled, display_order
         FROM payment_methods WHERE is_enabled = true
         ORDER BY display_order, label`,
      ),
    ])
    const settings = settingsResult.rows[0]
    if (!settings?.enabled) {
      response.status(409).json({ error: { code: 'PAYMENTS_DISABLED', message: 'Payments are currently disabled.' } })
      return
    }

    response.json({
      amount: settings.amount,
      currency: settings.currency,
      accessDurationDays: settings.access_duration_days,
      detailsVisibilityMinutes: settings.details_visibility_minutes,
      methods: methodsResult.rows.map((method) => ({
        id: method.id,
        type: method.method_type,
        label: method.label,
        institutionName: method.institution_name,
      })),
    })
  } catch (error) {
    next(error)
  }
})

paymentsRouter.post('/sessions', requireStudentSession, async (request, response, next) => {
  if (request.student!.accessStatus !== 'pending_payment' && request.student!.accessStatus !== 'expired') {
    response.status(409).json({ error: { code: 'PAYMENT_NOT_REQUIRED', message: 'Your account does not currently require a payment.' } })
    return
  }
  const parsed = paymentSessionSchema.safeParse(request.body)
  if (!parsed.success) {
    response.status(400).json(validationError(parsed.error.issues))
    return
  }

  try {
    const session = await inTransaction(async (client) => {
      const settingsResult = await client.query<{
        enabled: boolean
        amount: string
        currency: string
        access_duration_days: number
        details_visibility_minutes: number
      }>(
        'SELECT enabled, amount, currency, access_duration_days, details_visibility_minutes FROM payment_settings WHERE id = 1 FOR SHARE',
      )
      const settings = settingsResult.rows[0]
      if (!settings) throw new Error('Payment settings have not been initialized.')
      if (!settings.enabled) return 'disabled' as const

      const methodResult = await client.query<PaymentMethodRow>(
        `SELECT id, method_type, label, institution_name, account_holder, recipient_value,
                instructions, is_enabled, display_order
         FROM payment_methods WHERE id = $1 AND is_enabled = true`,
        [parsed.data.methodId],
      )
      const method = methodResult.rows[0]
      if (!method) return 'unavailable' as const

      const result = await client.query<{
        id: string
        expires_at: Date
      }>(
        `INSERT INTO payment_sessions (
           student_id, method_id, method_type, method_label, institution_name,
           account_holder, recipient_value, instructions, amount, currency,
           access_duration_days, expires_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
                 now() + ($12::int * interval '1 minute'))
         RETURNING id, expires_at`,
        [
          request.student!.id,
          method.id,
          method.method_type,
          method.label,
          method.institution_name,
          method.account_holder,
          method.recipient_value,
          method.instructions,
          settings.amount,
          settings.currency,
          settings.access_duration_days,
          settings.details_visibility_minutes,
        ],
      )
      return { session: result.rows[0]!, method, settings } as const
    })

    if (session === 'disabled') {
      response.status(409).json({ error: { code: 'PAYMENTS_DISABLED', message: 'Payments are currently disabled.' } })
      return
    }
    if (session === 'unavailable') {
      response.status(409).json({ error: { code: 'PAYMENT_METHOD_UNAVAILABLE', message: 'This payment method is no longer available.' } })
      return
    }

    response.status(201).json({
      id: session.session.id,
      method: mapPaymentMethod(session.method),
      amount: session.settings.amount,
      currency: session.settings.currency,
      accessDurationDays: session.settings.access_duration_days,
      expiresAt: session.session.expires_at,
    })
  } catch (error) {
    next(error)
  }
})

paymentsRouter.post('/submissions', requireStudentSession, async (request, response, next) => {
  if (request.student!.accessStatus !== 'pending_payment' && request.student!.accessStatus !== 'expired') {
    response.status(409).json({ error: { code: 'PAYMENT_NOT_REQUIRED', message: 'Your account does not currently require a payment.' } })
    return
  }
  const parsed = submissionSchema.safeParse(request.body)
  if (!parsed.success) {
    response.status(400).json(validationError(parsed.error.issues))
    return
  }

  try {
    const submission = await inTransaction(async (client) => {
      const sessionResult = await client.query<{
        id: string
        method_type: 'telebirr' | 'mobile_banking' | 'bank_transfer'
        method_label: string
        institution_name: string | null
        amount: string
        currency: string
        access_duration_days: number
      }>(
        `SELECT id, method_type, method_label, institution_name, amount, currency, access_duration_days
         FROM payment_sessions
         WHERE id = $1 AND student_id = $2 AND expires_at > now()
         FOR UPDATE`,
        [parsed.data.sessionId, request.student!.id],
      )
      const session = sessionResult.rows[0]
      if (!session) return undefined

      const result = await client.query<{ id: string; created_at: Date }>(
        `INSERT INTO payment_submissions (
           student_id, payment_session_id, method_type, method_label, institution_name,
           amount, currency, access_duration_days, transaction_reference, payer_identifier
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         RETURNING id, created_at`,
        [
          request.student!.id,
          session.id,
          session.method_type,
          session.method_label,
          session.institution_name,
          session.amount,
          session.currency,
          session.access_duration_days,
          parsed.data.transactionReference,
          parsed.data.payerIdentifier?.trim() || null,
        ],
      )
      return result.rows[0]
    })

    if (!submission) {
      response.status(410).json({ error: { code: 'PAYMENT_DETAILS_EXPIRED', message: 'Payment details expired. Show them again before submitting your receipt.' } })
      return
    }
    response.status(201).json({ id: submission.id, status: 'awaiting_receipt', createdAt: submission.created_at })
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === '23505') {
      response.status(409).json({ error: { code: 'PAYMENT_ALREADY_PENDING', message: 'You already have a payment awaiting review.' } })
      return
    }
    next(error)
  }
})

paymentsRouter.post(
  '/submissions/:submissionId/receipt',
  requireStudentSession,
  express.raw({ type: ['image/jpeg', 'image/png', 'image/webp'], limit: '5mb' }),
  async (request, response, next) => {
    const submissionId = validateId(request.params.submissionId, response)
    if (!submissionId) return
    if (!Buffer.isBuffer(request.body) || request.body.length === 0) {
      response.status(415).json({ error: { code: 'UNSUPPORTED_RECEIPT', message: 'Upload a JPEG, PNG, or WebP receipt image.' } })
      return
    }

    const contentType = request.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
    const imageType = getImageType(contentType, request.body)
    if (!imageType) {
      response.status(415).json({ error: { code: 'UNSUPPORTED_RECEIPT', message: 'The uploaded file is not a valid JPEG, PNG, or WebP image.' } })
      return
    }

    let uploadedPublicId: string | undefined
    try {
      const uploaded = await uploadCloudinaryImage(
        request.body,
        `ngat_receipt_${randomUUID()}`,
        'authenticated',
      )
      uploadedPublicId = uploaded.public_id
      const receiptReference = `cloudinary:${uploaded.public_id}.${uploaded.format}`
      const referenceFound = request.get('x-ocr-reference-found') === 'true'
      const amountFound = request.get('x-ocr-amount-found') === 'true'
      const confidenceHeader = Number(request.get('x-ocr-confidence') ?? 0)
      const confidence = Number.isFinite(confidenceHeader)
        ? Math.max(0, Math.min(100, confidenceHeader))
        : 0
      const detectedAmountHeader = request.get('x-ocr-detected-amount')
      const detectedAmount = detectedAmountHeader && /^\d{1,10}(?:\.\d{1,2})?$/.test(detectedAmountHeader)
        ? Number(detectedAmountHeader)
        : null
      const autoMatch = referenceFound && amountFound && confidence >= 75

      const result = await inTransaction(async (client) => {
        const selected = await client.query<{
          id: string
          student_id: string
          access_duration_days: number
          transaction_reference: string
          amount: string
        }>(
          `SELECT id, student_id, access_duration_days, transaction_reference, amount
           FROM payment_submissions
           WHERE id = $1 AND student_id = $2 AND status = 'awaiting_receipt'
           FOR UPDATE`,
          [submissionId, request.student!.id],
        )
        const submission = selected.rows[0]
        if (!submission) return undefined

        const partialPayment = referenceFound
          && confidence >= 75
          && detectedAmount !== null
          && detectedAmount > 0
          && detectedAmount < Number(submission.amount)
        const autoApproved = autoMatch && !partialPayment
        const automatedReviewStatus = autoApproved
          ? 'matched'
          : partialPayment
            ? 'partial'
            : confidence >= 75 && (!referenceFound || !amountFound)
              ? 'mismatch'
              : 'uncertain'
        await client.query(
          `UPDATE payment_submissions
           SET receipt_filename = $2,
               status = 'pending',
               automated_review_status = $3,
               automated_review_confidence = $4,
               ocr_detected_amount = $5,
               automated_review_at = now(),
               updated_at = now()
           WHERE id = $1`,
          [submission.id, receiptReference, automatedReviewStatus, confidence, detectedAmount],
        )
        if (autoApproved) {
          await client.query(
            `UPDATE student_accounts
             SET access_status = 'paid',
                 access_expires_at = now() + ($2::int * interval '1 day'),
                 updated_at = now()
             WHERE id = $1`,
            [submission.student_id, submission.access_duration_days],
          )
          await writePaymentAudit(
            client,
            submission.student_id,
            'payment_receipt_auto_matched',
            'payment_submission',
            submission.id,
            {
              transactionReference: submission.transaction_reference,
              amount: submission.amount,
              ocrConfidence: confidence,
              accessGrantedAutomatically: true,
              adminReReviewRequired: true,
            },
          )
        }
        return {
          ...submission,
          automated_review_status: automatedReviewStatus,
          ocr_detected_amount: detectedAmount?.toFixed(2) ?? null,
          access_granted: autoApproved,
        }
      })

      if (!result) {
        await cleanupUploadedReceipt(uploadedPublicId)
        uploadedPublicId = undefined
        response.status(404).json({ error: { code: 'PAYMENT_NOT_FOUND', message: 'The payment submission is not available for a receipt.' } })
        return
      }
      response.status(201).json({
        id: result.id,
        status: 'pending',
        accessGranted: result.access_granted,
        automatedReview: result.automated_review_status,
        underpayment: result.automated_review_status === 'partial'
          && result.ocr_detected_amount !== null
          ? {
              detectedAmount: result.ocr_detected_amount,
              remainingAmount: (
                Number(result.amount) - Number(result.ocr_detected_amount)
              ).toFixed(2),
            }
          : null,
      })
    } catch (error) {
      if (uploadedPublicId) await cleanupUploadedReceipt(uploadedPublicId)
      next(error)
    }
  },
)

paymentsRouter.get('/submissions/:submissionId/receipt', requireStudentSession, async (request, response, next) => {
  const submissionId = validateId(request.params.submissionId, response)
  if (!submissionId) return

  try {
    const result = await pool.query<{ student_id: string; receipt_filename: string | null }>(
      `SELECT student_id, receipt_filename
       FROM payment_submissions WHERE id = $1`,
      [submissionId],
    )
    const submission = result.rows[0]
    if (!submission?.receipt_filename
      || (submission.student_id !== request.student!.id
        && request.student!.role !== 'admin'
        && request.student!.role !== 'payment_reviewer')) {
      response.status(404).json({ error: { code: 'RECEIPT_NOT_FOUND', message: 'The receipt is not available.' } })
      return
    }

    const cloudinaryReceipt = /^cloudinary:(ngat_receipt_[0-9a-f-]{36})\.(jpe?g|png|webp)$/i
      .exec(submission.receipt_filename)
    if (submission.receipt_filename.startsWith('cloudinary:')) {
      if (!cloudinaryReceipt) {
        response.status(404).json({ error: { code: 'RECEIPT_NOT_FOUND', message: 'The receipt is not available.' } })
        return
      }

      const image = await downloadPrivateImage(
        cloudinaryReceipt[1]!,
        cloudinaryReceipt[2]!.toLowerCase(),
      )
      response.set({
        'Cache-Control': 'private, no-store',
        'Content-Type': image.contentType,
        'X-Content-Type-Options': 'nosniff',
      })
      response.send(image.image)
      return
    }

    response.sendFile(path.join(receiptDirectory, submission.receipt_filename), (error) => {
      if (error) next(error)
    })
  } catch (error) {
    next(error)
  }
})

paymentsRouter.get('/admin/settings', requireStudentSession, requireAdmin, async (_request, response, next) => {
  try {
    const [settingsResult, methodsResult] = await Promise.all([
      pool.query<{
        enabled: boolean
        amount: string
        currency: string
        access_duration_days: number
        details_visibility_minutes: number
      }>(
        `SELECT enabled, amount, currency, access_duration_days, details_visibility_minutes
         FROM payment_settings WHERE id = 1`,
      ),
      pool.query<PaymentMethodRow>(
        `SELECT id, method_type, label, institution_name, account_holder, recipient_value,
                instructions, is_enabled, display_order
         FROM payment_methods ORDER BY display_order, label`,
      ),
    ])
    const settings = settingsResult.rows[0]
    if (!settings) {
      response.status(500).json({ error: { code: 'PAYMENT_SETTINGS_MISSING', message: 'Payment settings have not been initialized.' } })
      return
    }
    response.json({
      enabled: settings.enabled,
      amount: settings.amount,
      currency: settings.currency,
      accessDurationDays: settings.access_duration_days,
      detailsVisibilityMinutes: settings.details_visibility_minutes,
      methods: methodsResult.rows.map(mapPaymentMethod),
    })
  } catch (error) {
    next(error)
  }
})

paymentsRouter.put('/admin/settings', requireStudentSession, requireAdmin, async (request, response, next) => {
  const parsed = settingsSchema.safeParse(request.body)
  if (!parsed.success) {
    response.status(400).json(validationError(parsed.error.issues))
    return
  }
  try {
    await inTransaction(async (client) => {
      const methodIds = new Set<string>()
      for (const [index, method] of parsed.data.methods.entries()) {
        const methodId = method.id ?? randomUUID()
        methodIds.add(methodId)
        await client.query(
          `INSERT INTO payment_methods (
             id, method_type, label, institution_name, account_holder, recipient_value,
             instructions, is_enabled, display_order, updated_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())
           ON CONFLICT (id) DO UPDATE SET
             method_type = EXCLUDED.method_type,
             label = EXCLUDED.label,
             institution_name = EXCLUDED.institution_name,
             account_holder = EXCLUDED.account_holder,
             recipient_value = EXCLUDED.recipient_value,
             instructions = EXCLUDED.instructions,
             is_enabled = EXCLUDED.is_enabled,
             display_order = EXCLUDED.display_order,
             updated_at = now()`,
          [
            methodId,
            method.type,
            method.label,
            method.institutionName,
            method.accountHolder,
            method.recipientValue,
            method.instructions,
            method.isEnabled,
            method.displayOrder || index,
          ],
        )
      }
      await client.query(
        `UPDATE payment_methods SET is_enabled = false, updated_at = now()
         WHERE NOT (id = ANY($1::uuid[]))`,
        [[...methodIds]],
      )
      await client.query(
        `UPDATE payment_settings
         SET enabled = $1, amount = $2, currency = $3, access_duration_days = $4,
             details_visibility_minutes = $5, updated_by = $6, updated_at = now()
         WHERE id = 1`,
        [
          parsed.data.enabled,
          parsed.data.amount,
          parsed.data.currency,
          parsed.data.accessDurationDays,
          parsed.data.detailsVisibilityMinutes,
          request.student!.id,
        ],
      )
      await client.query(
        'UPDATE payment_sessions SET expires_at = now() WHERE expires_at > now()',
      )
      if (!parsed.data.enabled) {
        await client.query(
          `UPDATE student_accounts
           SET access_status = 'free', access_expires_at = NULL, updated_at = now()
           WHERE access_status = 'pending_payment'`,
        )
        await client.query(
          `UPDATE payment_submissions
           SET status = 'expired', updated_at = now()
           WHERE status IN ('awaiting_receipt', 'pending')`,
        )
      }
      await writePaymentAudit(
        client,
        request.student!.id,
        'payment_settings_updated',
        'payment_settings',
        request.student!.id,
        {
          enabled: parsed.data.enabled,
          amount: parsed.data.amount,
          currency: parsed.data.currency,
          accessDurationDays: parsed.data.accessDurationDays,
          detailsVisibilityMinutes: parsed.data.detailsVisibilityMinutes,
          methodCount: parsed.data.methods.length,
        },
      )
    })
    response.json({ saved: true })
  } catch (error) {
    next(error)
  }
})

paymentsRouter.get('/notifications', requireStudentSession, requirePaymentReviewer, async (request, response, next) => {
  try {
    const [countResult, paymentsResult] = await Promise.all([
      pool.query<{ unread_count: number }>(
        `SELECT count(*)::int AS unread_count
         FROM payment_submissions
         WHERE status = 'pending' AND student_id <> $1`,
        [request.student!.id],
      ),
      pool.query<{
        id: string
        student_name: string
        amount: string
        ocr_detected_amount: string | null
        remaining_amount: string | null
        automated_review_status: 'not_checked' | 'matched' | 'partial' | 'mismatch' | 'uncertain'
        currency: string
        transaction_reference: string
        created_at: Date
      }>(
        `SELECT payment.id, account.display_name AS student_name,
                payment.amount, payment.ocr_detected_amount,
                CASE WHEN payment.automated_review_status = 'partial'
                  THEN (payment.amount - payment.ocr_detected_amount)::numeric(12, 2)
                  ELSE NULL END AS remaining_amount,
                payment.automated_review_status,
                payment.currency, payment.transaction_reference, payment.created_at
         FROM payment_submissions payment
         JOIN student_accounts account ON account.id = payment.student_id
         WHERE payment.status = 'pending' AND payment.student_id <> $1
         ORDER BY payment.created_at DESC LIMIT 5`,
        [request.student!.id],
      ),
    ])
    response.json({
      unreadCount: countResult.rows[0]?.unread_count ?? 0,
      notifications: paymentsResult.rows.map((payment) => ({
        id: payment.id,
        type: 'payment' as const,
        title: payment.automated_review_status === 'partial'
          ? `Possible underpayment: ${payment.student_name}`
          : payment.automated_review_status === 'mismatch'
            ? `Possible receipt mismatch: ${payment.student_name}`
            : `Payment review: ${payment.student_name}`,
        message: payment.automated_review_status === 'partial'
          ? `OCR estimates ${payment.ocr_detected_amount} ${payment.currency} received; ${payment.remaining_amount} ${payment.currency} may remain. Verify the transaction. Ref ${payment.transaction_reference}`
          : payment.automated_review_status === 'mismatch'
            ? `OCR could not match the receipt text to the submitted reference and/or full amount. Access remains locked pending review. Ref ${payment.transaction_reference}`
            : `${payment.amount} ${payment.currency} · Ref ${payment.transaction_reference}`,
        createdAt: payment.created_at,
      })),
    })
  } catch (error) {
    next(error)
  }
})

paymentsRouter.get('/review', requireStudentSession, requirePaymentReviewer, async (_request, response, next) => {
  try {
    const result = await pool.query<{
      id: string
      student_id: string
      display_name: string
      email: string | null
      phone: string | null
      method_type: 'telebirr' | 'mobile_banking' | 'bank_transfer'
      method_label: string
      institution_name: string | null
      amount: string
      ocr_detected_amount: string | null
      automated_review_status: 'not_checked' | 'matched' | 'partial' | 'mismatch' | 'uncertain'
      currency: string
      transaction_reference: string
      payer_identifier: string | null
      receipt_filename: string | null
      created_at: Date
    }>(
      `SELECT payment.id, payment.student_id, account.display_name, account.email, account.phone,
              payment.method_type, payment.method_label, payment.institution_name,
              payment.amount, payment.ocr_detected_amount,
              payment.automated_review_status, payment.currency, payment.transaction_reference,
              payment.payer_identifier, payment.receipt_filename, payment.created_at
       FROM payment_submissions payment
       JOIN student_accounts account ON account.id = payment.student_id
       WHERE payment.status = 'pending'
         AND payment.student_id <> $1
       ORDER BY payment.created_at`,
      [_request.student!.id],
    )
    response.json({
      submissions: result.rows.map((submission) => ({
        id: submission.id,
        studentId: submission.student_id,
        studentName: submission.display_name,
        email: submission.email,
        phone: submission.phone,
        methodType: submission.method_type,
        methodLabel: submission.method_label,
        institutionName: submission.institution_name,
        amount: submission.amount,
        ocrDetectedAmount: submission.ocr_detected_amount,
        automatedReviewStatus: submission.automated_review_status,
        currency: submission.currency,
        transactionReference: submission.transaction_reference,
        payerIdentifier: submission.payer_identifier,
        hasReceipt: Boolean(submission.receipt_filename),
        createdAt: submission.created_at,
      })),
    })
  } catch (error) {
    next(error)
  }
})

paymentsRouter.patch('/review/:submissionId', requireStudentSession, requirePaymentReviewer, async (request, response, next) => {
  const submissionId = validateId(request.params.submissionId, response)
  if (!submissionId) return
  const parsed = reviewSchema.safeParse(request.body)
  if (!parsed.success) {
    response.status(400).json(validationError(parsed.error.issues))
    return
  }

  try {
    const result = await inTransaction(async (client) => {
      const selected = await client.query<{
        id: string
        student_id: string
        access_duration_days: number
        receipt_filename: string | null
      }>(
        `SELECT id, student_id, access_duration_days, receipt_filename
         FROM payment_submissions
         WHERE id = $1 AND status = 'pending' AND student_id <> $2
         FOR UPDATE`,
        [submissionId, request.student!.id],
      )
      const submission = selected.rows[0]
      if (!submission) return 'not_found' as const
      if (!submission.receipt_filename) return 'receipt_missing' as const

      if (parsed.data.decision === 'approved') {
        await client.query(
          `UPDATE student_accounts
           SET access_status = 'paid',
               access_expires_at = now() + ($2::int * interval '1 day'),
               updated_at = now()
           WHERE id = $1`,
          [submission.student_id, submission.access_duration_days],
        )
        await client.query(
          `UPDATE payment_submissions
           SET status = 'approved', reviewer_id = $2, reviewed_at = now(), updated_at = now()
           WHERE id = $1`,
          [submission.id, request.student!.id],
        )
      } else {
        await client.query(
          `UPDATE student_accounts
           SET access_status = 'pending_payment',
               access_expires_at = NULL,
               updated_at = now()
           WHERE id = $1`,
          [submission.student_id],
        )
        await client.query(
          `UPDATE payment_submissions
           SET status = 'rejected', reviewer_id = $2, reviewed_at = now(),
               rejection_reason = $3, updated_at = now()
           WHERE id = $1`,
          [submission.id, request.student!.id, parsed.data.reason],
        )
      }
      await writePaymentAudit(
        client,
        request.student!.id,
        parsed.data.decision === 'approved' ? 'payment_approved' : 'payment_rejected',
        'payment_submission',
        submission.id,
        parsed.data.decision === 'approved'
          ? { studentId: submission.student_id, verificationNote: parsed.data.verificationNote ?? '' }
          : { studentId: submission.student_id, rejectionReason: parsed.data.reason },
      )
      return 'updated' as const
    })

    if (result === 'not_found') {
      response.status(404).json({ error: { code: 'PAYMENT_NOT_FOUND', message: 'This payment is no longer awaiting review.' } })
      return
    }
    if (result === 'receipt_missing') {
      response.status(409).json({ error: { code: 'PAYMENT_RECEIPT_MISSING', message: 'A receipt must be uploaded before this payment can be reviewed.' } })
      return
    }
    response.json({ id: submissionId, status: parsed.data.decision })
  } catch (error) {
    next(error)
  }
})
