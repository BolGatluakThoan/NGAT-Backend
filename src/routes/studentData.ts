import { Router } from 'express'
import { z } from 'zod'
import { requireStudentSession } from '../auth/middleware.js'
import { pool } from '../db/pool.js'

export const studentDataRouter = Router()
studentDataRouter.use(requireStudentSession)

const uuid = z.uuid()
const activitySchema = z.object({
  lessonId: uuid,
  completedAt: z.iso.datetime().nullable(),
  isBookmarked: z.boolean(),
  note: z.string().max(5000),
  updatedAt: z.iso.datetime(),
}).strict()
const attemptSchema = z.object({
  id: uuid,
  lessonId: uuid,
  kind: z.enum(['practice', 'mock']),
  answers: z.record(z.string().regex(/^\d+$/), z.number().int().nonnegative()),
  score: z.number().int().nonnegative(),
  totalQuestions: z.number().int().positive(),
  answeredQuestions: z.number().int().nonnegative(),
  elapsedSeconds: z.number().int().nonnegative(),
  submittedAt: z.iso.datetime(),
}).strict().refine((attempt) => (
  attempt.score <= attempt.totalQuestions
  && attempt.answeredQuestions <= attempt.totalQuestions
  && Object.keys(attempt.answers).length === attempt.answeredQuestions
), 'Quiz attempt totals are invalid.')
const syncSchema = z.object({
  activities: z.array(activitySchema).max(500),
  attempts: z.array(attemptSchema).max(100),
}).strict()
const displayNameSchema = z.object({
  expectedName: z.string().min(1).max(100),
  displayName: z.string().trim().min(1).max(100),
}).strict()

studentDataRouter.get('/', async (request, response, next) => {
  if (request.student!.role !== 'student') {
    response.status(403).json({ error: { code: 'STUDENT_REQUIRED', message: 'Student access is required.' } })
    return
  }
  try {
    const [activityResult, attemptResult] = await Promise.all([
      pool.query<{
        lesson_id: string
        completed_at: Date | null
        is_bookmarked: boolean
        note: string
        updated_at: Date
      }>(
        `SELECT lesson_id, completed_at, is_bookmarked, note, updated_at
         FROM student_lesson_activity WHERE account_id = $1`,
        [request.student!.id],
      ),
      pool.query<{
        id: string
        lesson_id: string
        quiz_kind: 'practice' | 'mock'
        answers: Record<string, number>
        score: number
        total_questions: number
        answered_questions: number
        elapsed_seconds: number
        submitted_at: Date
      }>(
        `SELECT id, lesson_id, quiz_kind, answers, score, total_questions,
                answered_questions, elapsed_seconds, submitted_at
         FROM student_quiz_attempts WHERE account_id = $1
         ORDER BY submitted_at DESC LIMIT 500`,
        [request.student!.id],
      ),
    ])
    response.json({
      displayName: request.student!.displayName,
      activities: activityResult.rows.map((item) => ({
        lessonId: item.lesson_id,
        completedAt: item.completed_at?.toISOString() ?? null,
        isBookmarked: item.is_bookmarked,
        note: item.note,
        updatedAt: item.updated_at.toISOString(),
      })),
      attempts: attemptResult.rows.map((item) => ({
        id: item.id,
        lessonId: item.lesson_id,
        kind: item.quiz_kind,
        answers: item.answers,
        score: item.score,
        totalQuestions: item.total_questions,
        answeredQuestions: item.answered_questions,
        elapsedSeconds: item.elapsed_seconds,
        submittedAt: item.submitted_at.toISOString(),
      })),
    })
  } catch (error) {
    next(error)
  }
})

studentDataRouter.put('/sync', async (request, response, next) => {
  if (request.student!.role !== 'student') {
    response.status(403).json({ error: { code: 'STUDENT_REQUIRED', message: 'Student access is required.' } })
    return
  }
  const parsed = syncSchema.safeParse(request.body)
  if (!parsed.success) {
    response.status(400).json({
      error: {
        code: 'INVALID_STUDENT_DATA',
        message: 'Study data is invalid.',
        details: parsed.error.issues.map((issue) => ({ field: issue.path.join('.'), message: issue.message })),
      },
    })
    return
  }

  const accountId = request.student!.id
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    for (const activity of parsed.data.activities) {
      await client.query(
        `INSERT INTO student_lesson_activity
           (account_id, lesson_id, completed_at, is_bookmarked, note, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (account_id, lesson_id) DO UPDATE
         SET completed_at = EXCLUDED.completed_at,
             is_bookmarked = EXCLUDED.is_bookmarked,
             note = EXCLUDED.note,
             updated_at = EXCLUDED.updated_at
         WHERE student_lesson_activity.updated_at < EXCLUDED.updated_at`,
        [accountId, activity.lessonId, activity.completedAt, activity.isBookmarked, activity.note, activity.updatedAt],
      )
    }
    for (const attempt of parsed.data.attempts) {
      await client.query(
        `INSERT INTO student_quiz_attempts
           (id, account_id, lesson_id, quiz_kind, answers, score, total_questions,
            answered_questions, elapsed_seconds, submitted_at)
         SELECT $1, $2, id, $4, $5, $6, $7, $8, $9, $10
         FROM lessons WHERE id = $3
         ON CONFLICT (id) DO NOTHING`,
        [
          attempt.id,
          accountId,
          attempt.lessonId,
          attempt.kind,
          JSON.stringify(attempt.answers),
          attempt.score,
          attempt.totalQuestions,
          attempt.answeredQuestions,
          attempt.elapsedSeconds,
          attempt.submittedAt,
        ],
      )
    }
    await client.query('COMMIT')
    response.json({ synced: true })
  } catch (error) {
    await client.query('ROLLBACK')
    next(error)
  } finally {
    client.release()
  }
})

studentDataRouter.patch('/profile', async (request, response, next) => {
  if (request.student!.role !== 'student') {
    response.status(403).json({ error: { code: 'STUDENT_REQUIRED', message: 'Student access is required.' } })
    return
  }
  const parsed = displayNameSchema.safeParse(request.body)
  if (!parsed.success) {
    response.status(400).json({ error: { code: 'INVALID_PROFILE', message: 'Enter a valid display name.' } })
    return
  }

  try {
    const result = await pool.query<{ display_name: string }>(
      `UPDATE student_accounts SET display_name = $3
       WHERE id = $1 AND (display_name = $2 OR display_name = $3)
       RETURNING display_name`,
      [request.student!.id, parsed.data.expectedName, parsed.data.displayName],
    )
    if (!result.rows[0]) {
      response.status(409).json({
        error: { code: 'PROFILE_CONFLICT', message: 'Your profile changed on another device. Review your name while online and try again.' },
      })
      return
    }
    response.json({ displayName: result.rows[0].display_name })
  } catch (error) {
    next(error)
  }
})
