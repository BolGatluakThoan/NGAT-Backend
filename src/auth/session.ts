import { createHash, randomBytes } from 'node:crypto'
import type { CookieOptions, Response } from 'express'
import { env } from '../config/env.js'

export const SESSION_COOKIE = 'ngat_session'
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000

export function createSessionToken() {
  return randomBytes(32).toString('base64url')
}

export function hashSessionToken(token: string) {
  return createHash('sha256').update(token).digest('hex')
}

const cookieOptions: CookieOptions = {
  httpOnly: true,
  secure: env.NODE_ENV === 'production',
  sameSite: env.NODE_ENV === 'production' ? 'none' : 'lax',
  path: '/api/v1',
}

export function setSessionCookie(response: Response, token: string) {
  response.clearCookie(SESSION_COOKIE, { ...cookieOptions, path: '/api/v1/auth' })
  response.cookie(SESSION_COOKIE, token, { ...cookieOptions, maxAge: SESSION_TTL_MS })
}

export function clearSessionCookie(response: Response) {
  response.clearCookie(SESSION_COOKIE, cookieOptions)
  response.clearCookie(SESSION_COOKIE, { ...cookieOptions, path: '/api/v1/auth' })
}
