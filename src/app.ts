import cors from 'cors'
import cookieParser from 'cookie-parser'
import express, { type ErrorRequestHandler } from 'express'
import { fileURLToPath } from 'node:url'
import { env } from './config/env.js'
import { optionalStudentSession, requireLearningAccess, requireStudentOrGuestLearningAccess, requireStudentSession } from './auth/middleware.js'
import { downloadAuthenticatedImage } from './cloudinary.js'
import { authRouter } from './routes/auth.js'
import { adminRouter } from './routes/admin.js'
import { configRouter } from './routes/config.js'
import { contentRouter } from './routes/content.js'
import { healthRouter } from './routes/health.js'
import { contactRouter } from './routes/contact.js'
import { paymentsRouter } from './routes/payments.js'
import { studentDataRouter } from './routes/studentData.js'
import { telegramRouter } from './routes/telegram.js'

export const app = express()
const courseAssetsDirectory = fileURLToPath(new URL('../assets/course/', import.meta.url))
const userAssetsDirectory = fileURLToPath(new URL('../assets/user-content/', import.meta.url))
const brandingAssetsDirectory = fileURLToPath(new URL('../assets/branding/', import.meta.url))
const userAssetsRouter = express.Router()

userAssetsRouter.use(requireStudentSession, requireLearningAccess)
userAssetsRouter.get('/:assetName', async (request, response, next) => {
  const asset = /^cld_([0-9a-f-]{36})\.(jpe?g|png|webp|gif)$/i.exec(request.params.assetName)
  if (!asset) {
    next()
    return
  }

  try {
    const image = await downloadAuthenticatedImage(`ngat_assets_${asset[1]}`, asset[2]!.toLowerCase())
    response.set({
      'Cache-Control': 'private, no-store',
      'Content-Type': image.contentType,
      'X-Content-Type-Options': 'nosniff',
    })
    response.send(image.image)
  } catch (error) {
    next(error)
  }
})
userAssetsRouter.use(express.static(userAssetsDirectory, {
  index: false,
  dotfiles: 'deny',
  immutable: true,
  maxAge: '1y',
}))

app.disable('x-powered-by')
app.use(cors({
  credentials: true,
  origin(origin, callback) {
    const localDevelopmentOrigin = env.NODE_ENV === 'development'
      && /^http:\/\/(?:localhost|127\.0\.0\.1):\d+$/.test(origin ?? '')
    if (!origin || env.CORS_ORIGINS.includes(origin) || localDevelopmentOrigin) {
      callback(null, true)
      return
    }
    callback(new Error('Origin is not allowed by CORS'))
  },
}))
app.use(express.json({ limit: '100kb' }))
app.use(cookieParser())

app.use('/api/v1/health', healthRouter)
app.use('/api/v1/config', configRouter)
app.use('/api/v1/auth', authRouter)
app.use('/api/v1/contact', contactRouter)
app.use('/api/v1/telegram', telegramRouter)
app.use('/api/v1/payments', paymentsRouter)
app.use('/api/v1/student-data', studentDataRouter)
app.use('/api/v1/branding-assets', express.static(brandingAssetsDirectory, {
  index: false,
  dotfiles: 'deny',
  immutable: true,
  maxAge: '1y',
}))
app.use('/api/v1/content/assets', optionalStudentSession, requireStudentOrGuestLearningAccess, express.static(courseAssetsDirectory, { index: false }))
app.use('/api/v1/content/user-assets', userAssetsRouter)
app.use('/api/v1/content', contentRouter)
app.use('/api/v1/admin', adminRouter)

app.use((_request, response) => {
  response.status(404).json({
    error: { code: 'NOT_FOUND', message: 'The requested API route was not found.' },
  })
})

const errorHandler: ErrorRequestHandler = (error: unknown, _request, response, _next) => {
  if (error instanceof SyntaxError && 'body' in error) {
    response.status(400).json({
      error: { code: 'INVALID_JSON', message: 'Request body must contain valid JSON.' },
    })
    return
  }

  if (typeof error === 'object' && error !== null && 'type' in error && error.type === 'entity.too.large') {
    response.status(413).json({
      error: { code: 'UPLOAD_TOO_LARGE', message: 'Images must be 5 MB or smaller.' },
    })
    return
  }

  console.error('Unhandled API error:', error)
  response.status(500).json({
    error: { code: 'INTERNAL_ERROR', message: 'The server could not complete the request.' },
  })
}

app.use(errorHandler)
