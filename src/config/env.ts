import 'dotenv/config'
import { z } from 'zod'

const emptyToUndefined = (value: unknown) => (
  typeof value === 'string' && value.trim() === '' ? undefined : value
)

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  DATABASE_URL: z.string().url(),
  CORS_ORIGINS: z.string().default('http://localhost:5173,http://127.0.0.1:5173'),
  CLOUDINARY_CLOUD_NAME: z.string().optional(),
  CLOUDINARY_API_KEY: z.string().optional(),
  CLOUDINARY_API_SECRET: z.string().optional(),
  TELEGRAM_BOT_TOKEN: z.preprocess(emptyToUndefined, z.string().optional()),
  TELEGRAM_WEBHOOK_SECRET: z.preprocess(emptyToUndefined, z.string().min(16).optional()),
  NEON_AI_GATEWAY_BASE_URL: z.preprocess(emptyToUndefined, z.string().url().optional()),
  NEON_AI_GATEWAY_TOKEN: z.preprocess(emptyToUndefined, z.string().optional()),
  TELEGRAM_AGENT_MODEL: z.preprocess(emptyToUndefined, z.string().trim().min(1).default('claude-haiku-4-5')),
})

const parsed = envSchema.safeParse(process.env)

if (!parsed.success) {
  console.error('Invalid server environment configuration:', parsed.error.issues)
  throw new Error('Server environment configuration is invalid. Check server/.env.example.')
}

export const env = {
  ...parsed.data,
  CORS_ORIGINS: parsed.data.CORS_ORIGINS.split(',').map((origin) => origin.trim()).filter(Boolean),
}
