import { Router } from 'express'
import { z } from 'zod'
import { requireAdmin, requireStudentSession } from '../auth/middleware.js'
import { pool } from '../db/pool.js'

export const configRouter = Router()
const contactSchema = z.object({
  id: z.uuid(),
  platform: z.enum(['telegram', 'whatsapp', 'facebook', 'instagram', 'youtube', 'tiktok', 'linkedin', 'website', 'email', 'phone', 'other']),
  label: z.string().trim().min(1).max(80),
  value: z.string().trim().min(1).max(300),
  showOnLogin: z.boolean(),
  showOnContactPage: z.boolean().optional(),
}).strict()
const brandingImageUrlSchema = z.string().trim().max(2048).refine((value) => {
  if (value.startsWith('/api/v1/branding-assets/')) {
    try {
      const pathname = value.split(/[?#]/, 1)[0] ?? ''
      const decodedPath = decodeURIComponent(pathname)
      return !decodedPath.includes('\\')
        && ![...decodedPath].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
        && !decodedPath.split('/').some((segment) => segment === '.' || segment === '..')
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
}, 'Use an HTTP(S) image link or a logo uploaded to this app.')
const brandingSchema = z.object({
  logoType: z.enum(['text', 'link', 'upload']),
  logoText: z.string().trim().min(1).max(80),
  logoImageUrl: brandingImageUrlSchema.nullable(),
  welcomeKicker: z.string().trim().min(1).max(100),
  welcomeTitle: z.string().trim().min(1).max(200),
  welcomeBody: z.string().trim().min(1).max(500),
  welcomeBackgroundImageUrl: brandingImageUrlSchema.nullable(),
  dashboardWelcomeKicker: z.string().trim().min(1).max(100).optional(),
  dashboardWelcomeTitle: z.string().trim().min(1).max(200).optional(),
  dashboardWelcomeBody: z.string().trim().min(1).max(500).optional(),
  dashboardWelcomeBackgroundImageUrl: brandingImageUrlSchema.nullable().optional(),
  footerCredit: z.string().trim().max(200),
}).strict().superRefine((branding, context) => {
  if (branding.logoType !== 'text' && !branding.logoImageUrl) {
    context.addIssue({ code: 'custom', path: ['logoImageUrl'], message: 'Choose or upload an image for the selected logo type.' })
  }
})
const aboutHighlightSchema = z.object({
  id: z.string().trim().min(1).max(100),
  title: z.string().trim().min(1).max(160),
  body: z.string().trim().min(1).max(2000),
}).strict()
const aboutCreatorSchema = z.object({
  id: z.string().trim().min(1).max(100),
  name: z.string().trim().min(1).max(120),
  role: z.string().trim().min(1).max(120),
  bio: z.string().trim().max(5000),
  imageUrl: brandingImageUrlSchema.nullable(),
  imageAlt: z.string().trim().max(300),
}).strict()
const aboutLegalTermSchema = z.object({
  id: z.string().trim().min(1).max(100),
  heading: z.string().trim().min(1).max(160),
  body: z.string().trim().min(1).max(5000),
}).strict()
const aboutSchema = z.object({
  heroAccent: z.string().trim().min(1).max(100),
  title: z.string().trim().min(1).max(200),
  subtitle: z.string().trim().min(1).max(1000),
  mission: z.object({
    eyebrow: z.string().trim().min(1).max(100),
    title: z.string().trim().min(1).max(200),
    intro: z.string().trim().min(1).max(3000),
    highlights: z.array(aboutHighlightSchema).max(12),
  }).strict(),
  creators: z.object({
    eyebrow: z.string().trim().min(1).max(100),
    title: z.string().trim().min(1).max(200),
    intro: z.string().trim().min(1).max(3000),
    people: z.array(aboutCreatorSchema).max(12),
    visionLabel: z.string().trim().max(100),
    vision: z.string().trim().max(2000),
  }).strict(),
  legal: z.object({
    eyebrow: z.string().trim().min(1).max(100),
    title: z.string().trim().min(1).max(200),
    copyrightYear: z.string().trim().min(1).max(10),
    copyrightOwner: z.string().trim().min(1).max(300),
    licenseLabel: z.string().trim().min(1).max(160),
    introduction: z.string().trim().min(1).max(5000),
    terms: z.array(aboutLegalTermSchema).max(20),
    acknowledgementLabel: z.string().trim().max(100),
    acknowledgement: z.string().trim().max(3000),
    dedication: z.string().trim().max(1000),
  }).strict(),
}).strict().superRefine((about, context) => {
  if (Buffer.byteLength(JSON.stringify(about), 'utf8') > 90 * 1024) {
    context.addIssue({ code: 'custom', message: 'Keep About page content under 90 KB.' })
  }
})
const contactSettingsSchema = z.object({
  contacts: z.array(contactSchema).max(20).optional(),
  allowGuestCourseAccess: z.boolean().optional(),
  telegramAgentEnabled: z.boolean().optional(),
  telegramAgentUsername: z.string().trim().refine((value) => (
    value === '' || /^[A-Za-z0-9_]{5,32}$/.test(value)
  ), 'Enter a Telegram bot username without @, or leave it blank.').optional(),
  telegramAgentInstructions: z.string().trim().max(3000).optional(),
  telegramAgentUseGeneralKnowledge: z.boolean().optional(),
  telegramAgentHandoffEnabled: z.boolean().optional(),
  showContactsOnLogin: z.boolean().optional(),
  showContactsOnContactPage: z.boolean().optional(),
  showContactPageLinkOnLogin: z.boolean().optional(),
  showContactPageLinkOnRegistration: z.boolean().optional(),
  showAboutPageLinkOnLogin: z.boolean().optional(),
  showAboutPageLinkOnRegistration: z.boolean().optional(),
  showAboutPageLinkInFooter: z.boolean().optional(),
  showContactPageLinkInFooter: z.boolean().optional(),
  showContactFormOnLogin: z.boolean().optional(),
  showContactFormOnContactPage: z.boolean().optional(),
  branding: brandingSchema.optional(),
  about: aboutSchema.optional(),
}).strict().refine((settings) => Object.keys(settings).length > 0, 'At least one setting is required.')

configRouter.get('/', async (_request, response, next) => {
  try {
    const result = await pool.query<{ public_config: unknown }>(
      'SELECT public_config FROM app_config WHERE id = 1',
    )
    const config = result.rows[0]?.public_config
    response.json(typeof config === 'object' && config !== null && !Array.isArray(config) ? config : {})
  } catch (error) {
    next(error)
  }
})

configRouter.put('/', requireStudentSession, requireAdmin, async (request, response, next) => {
  const parsed = contactSettingsSchema.safeParse(request.body)
  if (!parsed.success) {
    response.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Check the submitted app settings.',
        details: parsed.error.issues.map((issue) => ({ field: issue.path.join('.'), message: issue.message })),
      },
    })
    return
  }

  try {
    const result = await pool.query<{ public_config: unknown }>(
      `INSERT INTO app_config (id, public_config)
       VALUES (1, $1::jsonb)
       ON CONFLICT (id) DO UPDATE
       SET public_config = CASE
         WHEN $1::jsonb ? 'branding' THEN jsonb_set(
           app_config.public_config || $1::jsonb,
           '{branding}',
           COALESCE(app_config.public_config->'branding', '{}'::jsonb) || $1::jsonb->'branding',
           true
         )
         ELSE app_config.public_config || $1::jsonb
       END,
       updated_at = now()
       RETURNING public_config`,
      [JSON.stringify(parsed.data)],
    )
    response.json(result.rows[0]?.public_config ?? parsed.data)
  } catch (error) {
    next(error)
  }
})
