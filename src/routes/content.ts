import { Router } from 'express'
import { z } from 'zod'
import { optionalStudentSession, requireStudentOrGuestLearningAccess } from '../auth/middleware.js'
import { pool } from '../db/pool.js'

export const contentRouter = Router()
contentRouter.use(optionalStudentSession, requireStudentOrGuestLearningAccess)

const uuidSchema = z.uuid()
const searchQuerySchema = z.string().trim().min(2).max(80)
const quizKindSchema = z.enum(['practice', 'mock'])

function validId(rawId: string) {
  const parsed = uuidSchema.safeParse(rawId)
  return parsed.success ? parsed.data : undefined
}

function lessonContentForRequest(content: Record<string, unknown>, isGuest: boolean) {
  if (!isGuest) return content
  const readableContent = { ...content }
  const hasQuiz = Array.isArray(readableContent.quiz) && readableContent.quiz.length > 0
  delete readableContent.quiz
  readableContent.guestQuizAvailable = hasQuiz
  return readableContent
}

contentRouter.get('/subjects', async (_request, response, next) => {
  try {
    const result = await pool.query<{
      id: string
      name: string
      description: string
      image_url: string | null
      image_alt: string | null
      display_order: number
      lesson_count: number
      topic_count: number
    }>(
      `SELECT s.id, s.name, s.description, s.image_url, s.image_alt, s.display_order,
              count(l.id)::int AS lesson_count,
              count(l.id) FILTER (WHERE l.parent_id IS NULL)::int AS topic_count
       FROM subjects s
       LEFT JOIN lessons l
         ON l.subject_id = s.id
        AND l.is_published = true
       WHERE s.is_published = true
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
        lessonCount: subject.lesson_count,
        topicCount: subject.topic_count,
      })),
    })
  } catch (error) {
    next(error)
  }
})

contentRouter.get('/offline-bundle', async (request, response, next) => {
  try {
    const [subjectsResult, lessonsResult] = await Promise.all([
      pool.query<{
        id: string
        name: string
        description: string
        image_url: string | null
        image_alt: string | null
        display_order: number
        lesson_count: number
        topic_count: number
      }>(
        `SELECT s.id, s.name, s.description, s.image_url, s.image_alt, s.display_order,
                count(l.id)::int AS lesson_count,
                count(l.id) FILTER (WHERE l.parent_id IS NULL)::int AS topic_count
         FROM subjects s
         LEFT JOIN lessons l
           ON l.subject_id = s.id
          AND l.is_published = true
         WHERE s.is_published = true
         GROUP BY s.id
         ORDER BY s.display_order, s.name`,
      ),
      pool.query<{
        id: string
        subject_id: string
        subject_name: string
        title: string
        summary: string
        content: Record<string, unknown>
        duration_minutes: number | null
        display_order: number
        parent_id: string | null
        parent_title: string | null
      }>(
        `SELECT l.id, l.subject_id, s.name AS subject_name, l.title, l.summary, l.content,
                l.duration_minutes, l.display_order, l.parent_id, parent.title AS parent_title
         FROM lessons l
         JOIN subjects s ON s.id = l.subject_id
         LEFT JOIN lessons parent ON parent.id = l.parent_id
         WHERE l.is_published = true
           AND s.is_published = true
           AND (l.parent_id IS NULL OR parent.is_published = true)
         ORDER BY s.display_order, l.display_order, l.title`,
      ),
    ])

    const subjects = subjectsResult.rows.map((subject) => ({
      id: subject.id,
      name: subject.name,
      description: subject.description,
      imageUrl: subject.image_url,
      imageAlt: subject.image_alt,
      displayOrder: subject.display_order,
      lessonCount: subject.lesson_count,
      topicCount: subject.topic_count,
    }))
    const lessons = lessonsResult.rows.map((lesson) => ({
      id: lesson.id,
      subjectId: lesson.subject_id,
      subjectName: lesson.subject_name,
      title: lesson.title,
      summary: lesson.summary,
      content: lessonContentForRequest(lesson.content, !request.student),
      durationMinutes: lesson.duration_minutes,
      displayOrder: lesson.display_order,
      parentId: lesson.parent_id,
      parentTitle: lesson.parent_title,
      children: [] as {
        id: string
        title: string
        summary: string
        imageUrl: string | null
        imageAlt: string | null
        durationMinutes: number | null
        displayOrder: number
      }[],
    }))
    const childrenByParent = new Map<string, typeof lessons[number]['children']>()
    for (const lesson of lessons) {
      if (!lesson.parentId) continue
      const children = childrenByParent.get(lesson.parentId) ?? []
      children.push({
        id: lesson.id,
        title: lesson.title,
        summary: lesson.summary,
        imageUrl: typeof lesson.content.imageUrl === 'string'
          ? lesson.content.imageUrl
          : typeof lesson.content.thumbnail === 'string' ? lesson.content.thumbnail : null,
        imageAlt: typeof lesson.content.imageAlt === 'string' ? lesson.content.imageAlt : null,
        durationMinutes: lesson.durationMinutes,
        displayOrder: lesson.displayOrder,
      })
      childrenByParent.set(lesson.parentId, children)
    }
    for (const lesson of lessons) {
      lesson.children = childrenByParent.get(lesson.id) ?? []
    }

    response.json({ syncedAt: new Date().toISOString(), subjects, lessons })
  } catch (error) {
    next(error)
  }
})

contentRouter.get('/search', async (request, response, next) => {
  const parsed = searchQuerySchema.safeParse(request.query.q)
  if (!parsed.success) {
    response.status(400).json({ error: { code: 'INVALID_SEARCH', message: 'Enter at least two characters to search.' } })
    return
  }

  try {
    const result = await pool.query<{
      id: string
      title: string
      summary: string
      image_url: string | null
      image_alt: string | null
      kind: 'subject' | 'lesson'
      quiz_kind: 'practice' | 'mock' | null
      subject_id: string
      subject_name: string
      parent_id: string | null
    }>(
      `SELECT matches.id, matches.title, matches.summary, matches.image_url, matches.image_alt, matches.kind,
              matches.subject_id, matches.subject_name, matches.parent_id
       FROM (
         SELECT s.id, s.name AS title, s.description AS summary,
                s.image_url, s.image_alt,
                'subject'::text AS kind, NULL::text AS quiz_kind, s.id AS subject_id, s.name AS subject_name,
                NULL::uuid AS parent_id, s.display_order, s.name AS sort_title
         FROM subjects s
         WHERE s.is_published = true
         UNION ALL
         SELECT l.id, l.title, l.summary,
                COALESCE(l.content->>'imageUrl', l.content->>'thumbnail') AS image_url,
                l.content->>'imageAlt' AS image_alt,
                'lesson'::text AS kind, l.content->>'quizKind' AS quiz_kind, l.subject_id, s.name AS subject_name,
                l.parent_id, l.display_order, l.title AS sort_title
         FROM lessons l
         JOIN subjects s ON s.id = l.subject_id
         LEFT JOIN lessons parent ON parent.id = l.parent_id
         WHERE l.is_published = true
           AND s.is_published = true
           AND (l.parent_id IS NULL OR parent.is_published = true)
       ) matches
       WHERE matches.title ILIKE $1 OR matches.summary ILIKE $1
          OR (lower($2::text) IN ('practice', 'mock') AND matches.quiz_kind = lower($2::text))
       ORDER BY CASE matches.kind WHEN 'subject' THEN 0 ELSE 1 END,
                matches.display_order, matches.sort_title
       LIMIT 30`,
      [`%${parsed.data}%`, parsed.data],
    )
    response.json({
      results: result.rows.map((item) => ({
        id: item.id,
        title: item.title,
        summary: item.summary,
        imageUrl: item.image_url,
        imageAlt: item.image_alt,
        kind: item.kind,
        quizKind: item.quiz_kind,
        subjectId: item.subject_id,
        subjectName: item.subject_name,
        parentId: item.parent_id,
      })),
    })
  } catch (error) {
    next(error)
  }
})

contentRouter.get('/quizzes', async (request, response, next) => {
  const parsed = quizKindSchema.safeParse(request.query.kind)
  if (!parsed.success) {
    response.status(400).json({ error: { code: 'INVALID_QUIZ_KIND', message: 'Choose practice or mock.' } })
    return
  }

  try {
    const result = await pool.query<{
      id: string
      title: string
      summary: string
      image_url: string | null
      image_alt: string | null
      subject_name: string
      duration_minutes: number | null
      display_order: number
      question_count: number
    }>(
      `SELECT l.id, l.title, l.summary,
              COALESCE(l.content->>'imageUrl', l.content->>'thumbnail') AS image_url,
              l.content->>'imageAlt' AS image_alt, s.name AS subject_name,
              CASE WHEN (l.content->>'quizDurationMinutes') ~ '^[0-9]+$'
                   THEN (l.content->>'quizDurationMinutes')::int
                   ELSE l.duration_minutes
              END AS duration_minutes,
              l.display_order,
              CASE WHEN jsonb_typeof(l.content->'quiz') = 'array'
                   THEN jsonb_array_length(l.content->'quiz') ELSE 0 END AS question_count
       FROM lessons l
       JOIN subjects s ON s.id = l.subject_id
       LEFT JOIN lessons parent ON parent.id = l.parent_id
       WHERE l.is_published = true
         AND s.is_published = true
         AND (l.parent_id IS NULL OR parent.is_published = true)
         AND jsonb_typeof(l.content->'quiz') = 'array'
         AND (
           l.content->>'quizKind' = $1
           OR ($1 = 'mock' AND s.name ILIKE '%mock examination%')
         )
       ORDER BY s.display_order, l.display_order, l.title`,
      [parsed.data],
    )
    response.json({
      quizzes: result.rows.map((quiz) => ({
        id: quiz.id,
        title: quiz.title,
        summary: quiz.summary,
        imageUrl: quiz.image_url,
        imageAlt: quiz.image_alt,
        subjectName: quiz.subject_name,
        durationMinutes: quiz.duration_minutes,
        displayOrder: quiz.display_order,
        questionCount: quiz.question_count,
      })),
    })
  } catch (error) {
    next(error)
  }
})

contentRouter.get('/subjects/:subjectId', async (request, response, next) => {
  const subjectId = validId(request.params.subjectId ?? '')
  if (!subjectId) {
    response.status(400).json({ error: { code: 'INVALID_ID', message: 'The requested subject ID is invalid.' } })
    return
  }

  try {
    const [subjectResult, lessonsResult] = await Promise.all([
      pool.query<{
        id: string
        name: string
        description: string
        image_url: string | null
        image_alt: string | null
        display_order: number
        lesson_count: number
        topic_count: number
      }>(
        `SELECT s.id, s.name, s.description, s.image_url, s.image_alt, s.display_order,
                (SELECT count(*)::int FROM lessons l WHERE l.subject_id = s.id AND l.is_published) AS lesson_count,
                (SELECT count(*)::int FROM lessons l WHERE l.subject_id = s.id AND l.parent_id IS NULL AND l.is_published) AS topic_count
         FROM subjects s
         WHERE s.id = $1 AND s.is_published = true`,
        [subjectId],
      ),
      pool.query<{
        id: string
        title: string
        summary: string
        image_url: string | null
        image_alt: string | null
        duration_minutes: number | null
        display_order: number
        child_count: number
        question_count: number
      }>(
        `SELECT l.id, l.title, l.summary,
                COALESCE(l.content->>'imageUrl', l.content->>'thumbnail') AS image_url,
                l.content->>'imageAlt' AS image_alt, l.duration_minutes, l.display_order,
                count(child.id)::int AS child_count,
                CASE WHEN jsonb_typeof(l.content -> 'quiz') = 'array'
                     THEN jsonb_array_length(l.content -> 'quiz') ELSE 0 END AS question_count
         FROM lessons l
         LEFT JOIN lessons child
           ON child.parent_id = l.id
          AND child.is_published = true
         WHERE l.subject_id = $1
           AND l.parent_id IS NULL
           AND l.is_published = true
         GROUP BY l.id
         ORDER BY l.display_order, l.title`,
        [subjectId],
      ),
    ])
    const subject = subjectResult.rows[0]
    if (!subject) {
      response.status(404).json({ error: { code: 'SUBJECT_NOT_FOUND', message: 'This course part is not available.' } })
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
        lessonCount: subject.lesson_count,
        topicCount: subject.topic_count,
      },
      lessons: lessonsResult.rows.map((lesson) => ({
        id: lesson.id,
        title: lesson.title,
        summary: lesson.summary,
        imageUrl: lesson.image_url,
        imageAlt: lesson.image_alt,
        durationMinutes: lesson.duration_minutes,
        displayOrder: lesson.display_order,
        childCount: lesson.child_count,
        questionCount: lesson.question_count,
      })),
    })
  } catch (error) {
    next(error)
  }
})

contentRouter.get('/lessons/:lessonId', async (request, response, next) => {
  const lessonId = validId(request.params.lessonId ?? '')
  if (!lessonId) {
    response.status(400).json({ error: { code: 'INVALID_ID', message: 'The requested lesson ID is invalid.' } })
    return
  }

  try {
    const lessonResult = await pool.query<{
      id: string
      subject_id: string
      subject_name: string
      title: string
      summary: string
      content: Record<string, unknown>
      duration_minutes: number | null
      display_order: number
      parent_id: string | null
      parent_title: string | null
    }>(
      `SELECT l.id, l.subject_id, s.name AS subject_name, l.title, l.summary, l.content,
              l.duration_minutes, l.display_order, l.parent_id, parent.title AS parent_title
       FROM lessons l
       JOIN subjects s ON s.id = l.subject_id
       LEFT JOIN lessons parent ON parent.id = l.parent_id
       WHERE l.id = $1
         AND l.is_published = true
         AND s.is_published = true
         AND (l.parent_id IS NULL OR parent.is_published = true)`,
      [lessonId],
    )
    const lesson = lessonResult.rows[0]
    if (!lesson) {
      response.status(404).json({ error: { code: 'LESSON_NOT_FOUND', message: 'This lesson is not available.' } })
      return
    }

    const childrenResult = await pool.query<{
      id: string
      title: string
      summary: string
      image_url: string | null
      image_alt: string | null
      duration_minutes: number | null
      display_order: number
    }>(
      `SELECT id, title, summary,
              COALESCE(content->>'imageUrl', content->>'thumbnail') AS image_url,
              content->>'imageAlt' AS image_alt, duration_minutes, display_order
       FROM lessons
       WHERE parent_id = $1 AND is_published = true
       ORDER BY display_order, title`,
      [lesson.id],
    )

    response.json({
      lesson: {
        id: lesson.id,
        subjectId: lesson.subject_id,
        subjectName: lesson.subject_name,
        title: lesson.title,
        summary: lesson.summary,
        content: lessonContentForRequest(lesson.content, !request.student),
        durationMinutes: lesson.duration_minutes,
        displayOrder: lesson.display_order,
        parentId: lesson.parent_id,
        parentTitle: lesson.parent_title,
        children: childrenResult.rows.map((child) => ({
          id: child.id,
          title: child.title,
          summary: child.summary,
          imageUrl: child.image_url,
          imageAlt: child.image_alt,
          durationMinutes: child.duration_minutes,
          displayOrder: child.display_order,
        })),
      },
    })
  } catch (error) {
    next(error)
  }
})
