import { createHash } from 'node:crypto'
import { copyFile, mkdir, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { pool } from './pool.js'

type SubjectRow = {
  id: string
  name: string
  description: string
  image_url: string | null
  image_alt: string | null
  display_order: number
  lesson_count: number
  topic_count: number
}

type LessonRow = {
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
}

type ContentSubject = {
  id: string
  name: string
  description: string
  imageUrl: string | null
  imageAlt: string | null
  displayOrder: number
  lessonCount: number
  topicCount: number
}

type ContentChildLesson = {
  id: string
  title: string
  summary: string
  imageUrl: string | null
  imageAlt: string | null
  durationMinutes: number | null
  displayOrder: number
}

type ContentLesson = {
  id: string
  subjectId: string
  subjectName: string
  title: string
  summary: string
  content: Record<string, unknown>
  durationMinutes: number | null
  displayOrder: number
  parentId: string | null
  parentTitle: string | null
  children: ContentChildLesson[]
}

const courseAssetsDirectory = fileURLToPath(new URL('../../assets/course/', import.meta.url))
const clientPublicDirectory = process.env.OFFLINE_CONTENT_OUTPUT_DIR
  ? path.resolve(process.env.OFFLINE_CONTENT_OUTPUT_DIR)
  : fileURLToPath(new URL('../../../client/public/', import.meta.url))
const offlineAssetsDirectory = path.join(clientPublicDirectory, 'offline-assets')
const offlineBundlePath = path.join(clientPublicDirectory, 'offline-content.json')
const courseAssetPrefixes = ['/api/v1/content/assets/', '/content/assets/']
const imageSourcePattern = /(^|[\s])src\s*=\s*(["'])([^"']+)\2/gi
const copiedAssets = new Map<string, string>()
const pendingAssetCopies = new Map<string, Promise<string>>()

function courseAsset(value: string) {
  let pathname: string
  try {
    pathname = new URL(value, 'https://offline.invalid').pathname
  } catch {
    return undefined
  }
  const prefix = courseAssetPrefixes.find((item) => pathname.startsWith(item))
  if (!prefix) return undefined

  let relativePath: string
  try {
    relativePath = decodeURIComponent(pathname.slice(prefix.length))
  } catch {
    return undefined
  }
  const sourcePath = path.resolve(courseAssetsDirectory, relativePath)
  if (!sourcePath.startsWith(`${path.resolve(courseAssetsDirectory)}${path.sep}`)) {
    throw new Error(`Course asset path escapes the course assets directory: ${value}`)
  }
  return { relativePath, sourcePath }
}

async function localCourseAsset(value: string) {
  const asset = courseAsset(value)
  if (!asset) return undefined
  const existing = copiedAssets.get(asset.relativePath)
  if (existing) return existing
  const pending = pendingAssetCopies.get(asset.relativePath)
  if (pending) return pending

  const copy = (async () => {
    const metadata = await stat(asset.sourcePath).catch(() => undefined)
    if (!metadata?.isFile()) {
      throw new Error(`Referenced course image is missing from server/assets/course: ${asset.relativePath}`)
    }
    const extension = path.extname(asset.relativePath).toLowerCase()
    if (!/^\.(?:png|jpe?g|webp|gif|svg|avif)$/.test(extension)) {
      throw new Error(`Unsupported course image format: ${asset.relativePath}`)
    }

    const fileName = `${createHash('sha256').update(asset.relativePath).digest('hex').slice(0, 20)}${extension}`
    const localPath = `/offline-assets/${fileName}`
    await copyFile(asset.sourcePath, path.join(offlineAssetsDirectory, fileName))
    copiedAssets.set(asset.relativePath, localPath)
    return localPath
  })()
  pendingAssetCopies.set(asset.relativePath, copy)
  try {
    return await copy
  } finally {
    pendingAssetCopies.delete(asset.relativePath)
  }
}

async function rewriteAssetReferences(value: unknown): Promise<unknown> {
  if (typeof value === 'string') {
    const directAsset = await localCourseAsset(value)
    if (directAsset) return directAsset

    let rewritten = value
    const matches = [...value.matchAll(imageSourcePattern)]
    for (const match of matches.reverse()) {
      const localPath = await localCourseAsset(match[3]!)
      if (!localPath || match.index === undefined) continue
      rewritten = rewritten.slice(0, match.index)
        + `${match[1]}src=${match[2]}${localPath}${match[2]}`
        + rewritten.slice(match.index + match[0].length)
    }
    return rewritten
  }
  if (Array.isArray(value)) {
    return Promise.all(value.map((item) => rewriteAssetReferences(item)))
  }
  if (typeof value === 'object' && value !== null) {
    const entries = await Promise.all(Object.entries(value).map(async ([key, item]) => [
      key,
      await rewriteAssetReferences(item),
    ] as const))
    return Object.fromEntries(entries)
  }
  return value
}

async function exportOfflineContent() {
  const [subjectsResult, lessonsResult] = await Promise.all([
    pool.query<SubjectRow>(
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
    pool.query<LessonRow>(
      `SELECT l.id, l.subject_id, s.name AS subject_name, l.title, l.summary,
              l.content, l.duration_minutes, l.display_order,
              l.parent_id, parent.title AS parent_title
       FROM lessons l
       JOIN subjects s ON s.id = l.subject_id
       LEFT JOIN lessons parent ON parent.id = l.parent_id
       WHERE l.is_published = true
         AND s.is_published = true
         AND (l.parent_id IS NULL OR parent.is_published = true)
       ORDER BY s.display_order, l.display_order, l.title`,
    ),
  ])

  const subjects: ContentSubject[] = subjectsResult.rows.map((subject) => ({
    id: subject.id,
    name: subject.name,
    description: subject.description,
    imageUrl: subject.image_url,
    imageAlt: subject.image_alt,
    displayOrder: subject.display_order,
    lessonCount: subject.lesson_count,
    topicCount: subject.topic_count,
  }))
  const lessons: ContentLesson[] = lessonsResult.rows.map((lesson) => {
    const content = { ...lesson.content }
    const hasQuiz = Array.isArray(content.quiz) && content.quiz.length > 0
    delete content.quiz
    if (hasQuiz) content.guestQuizAvailable = true
    return {
      id: lesson.id,
      subjectId: lesson.subject_id,
      subjectName: lesson.subject_name,
      title: lesson.title,
      summary: lesson.summary,
      content,
      durationMinutes: lesson.duration_minutes,
      displayOrder: lesson.display_order,
      parentId: lesson.parent_id,
      parentTitle: lesson.parent_title,
      children: [],
    }
  })

  const childrenByParent = new Map<string, ContentChildLesson[]>()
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

  if (subjects.length === 0 || lessons.length === 0) {
    throw new Error('The database has no published course content to package.')
  }

  await mkdir(clientPublicDirectory, { recursive: true })
  await rm(offlineBundlePath, { force: true })
  await rm(offlineAssetsDirectory, { recursive: true, force: true })
  await mkdir(offlineAssetsDirectory, { recursive: true })

  const bundle = await rewriteAssetReferences({
    syncedAt: new Date().toISOString(),
    subjects,
    lessons,
  })
  await writeFile(offlineBundlePath, `${JSON.stringify(bundle)}\n`, 'utf8')
  console.log(
    `Exported ${subjects.length} course parts, ${lessons.length} lessons, `
    + `and ${copiedAssets.size} local course images for Android offline use.`,
  )
}

exportOfflineContent()
  .catch((error: unknown) => {
    console.error('Could not export offline course content:', error)
    process.exitCode = 1
  })
  .finally(async () => {
    await pool.end()
  })
