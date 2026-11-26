import { createHash, randomBytes } from 'node:crypto';
import { env } from '../config/env.js';
export const SESSION_COOKIE = 'ngat_session';
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export function createSessionToken() {
    return randomBytes(32).toString('base64url');
}
export function hashSessionToken(token) {
    return createHash('sha256').update(token).digest('hex');
}
const cookieOptions = {
    httpOnly: true,
    secure: env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/api/v1',
};
export function setSessionCookie(response, token) {
    response.clearCookie(SESSION_COOKIE, { ...cookieOptions, path: '/api/v1/auth' });
    response.cookie(SESSION_COOKIE, token, { ...cookieOptions, maxAge: SESSION_TTL_MS });
}
export function clearSessionCookie(response) {
    response.clearCookie(SESSION_COOKIE, cookieOptions);
    response.clearCookie(SESSION_COOKIE, { ...cookieOptions, path: '/api/v1/auth' });
}
