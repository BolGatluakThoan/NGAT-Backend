import { randomUUID } from 'node:crypto';
import { access, copyFile, mkdir, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { load } from 'cheerio';
import JSON5 from 'json5';
import sanitizeHtml from 'sanitize-html';
import { z } from 'zod';
import { pool } from './pool.js';
const quizQuestionSchema = z.object({
    type: z.string().optional(),
    group: z.string().optional(),
    passage: z.string().optional(),
    q: z.string(),
    opts: z.array(z.string()).min(2),
    correct: z.number().int().min(0),
    explanation: z.string().optional(),
    diagram: z.string().optional(),
}).passthrough();
const practiceAnswerSchema = z.object({
    correct: z.union([z.string().regex(/^[A-Z]$/i), z.number().int().min(0)]),
    explanation: z.string().optional(),
}).passthrough();
const sourceRoot = path.resolve(process.argv[2] ?? '');
const assetRoot = fileURLToPath(new URL('../../assets/course/', import.meta.url));
const publicAssetPrefix = '/api/v1/content/assets';
const allowedTags = [
    'a', 'blockquote', 'br', 'caption', 'code', 'dd', 'div', 'dl', 'dt', 'em',
    'figcaption', 'figure', 'h1', 'h2', 'h3', 'h4', 'hr', 'i', 'img', 'li',
    'mark', 'ol', 'p', 'pre', 'section', 'small', 'span', 'strong', 'sub',
    'summary', 'sup', 'table', 'tbody', 'td', 'th', 'thead', 'tr', 'ul',
];
const allowedAttributes = {
    a: ['href', 'name', 'class', 'title'],
    '*': ['class', 'id', 'title', 'aria-label', 'role'],
    img: ['src', 'alt', 'width', 'height', 'loading'],
    td: ['colspan', 'rowspan'],
    th: ['colspan', 'rowspan', 'scope'],
};
function normalizedPath(filePath) {
    return path.resolve(filePath).toLowerCase();
}
function relativeSourceKey(filePath) {
    return path.relative(sourceRoot, filePath).split(path.sep).join('/');
}
function text(value) {
    return value.replace(/\s+/g, ' ').trim();
}
function durationFrom(value) {
    const match = value.match(/(\d+)\s*(?:min|mins|minutes)\b/i);
    return match ? Number(match[1]) : null;
}
function findArrayLiteral(source, variableName) {
    const assignment = new RegExp(`(?:var|const|let)\\s+${variableName}\\s*=\\s*\\[`).exec(source);
    if (!assignment)
        throw new Error(`Could not find ${variableName} in a mock exam.`);
    const start = assignment.index + assignment[0].lastIndexOf('[');
    let depth = 0;
    let quote = '';
    let escaped = false;
    let lineComment = false;
    let blockComment = false;
    for (let index = start; index < source.length; index += 1) {
        const character = source[index];
        const next = source[index + 1];
        if (lineComment) {
            if (character === '\n')
                lineComment = false;
            continue;
        }
        if (blockComment) {
            if (character === '*' && next === '/') {
                blockComment = false;
                index += 1;
            }
            continue;
        }
        if (quote) {
            if (escaped)
                escaped = false;
            else if (character === '\\')
                escaped = true;
            else if (character === quote)
                quote = '';
            continue;
        }
        if (character === '/' && next === '/') {
            lineComment = true;
            index += 1;
        }
        else if (character === '/' && next === '*') {
            blockComment = true;
            index += 1;
        }
        else if (character === '"' || character === '\'' || character === '`') {
            quote = character;
        }
        else if (character === '[') {
            depth += 1;
        }
        else if (character === ']') {
            depth -= 1;
            if (depth === 0)
                return source.slice(start, index + 1);
        }
    }
    throw new Error(`Could not find the end of ${variableName} in a mock exam.`);
}
async function extractExamQuestions(pagePath) {
    const $ = load(await readFile(pagePath, 'utf8'));
    const sourceScripts = $('script').toArray().map((element) => $(element).text()).join('\n');
    const questionGroups = ['VERBAL_QUESTIONS', 'QUANT_QUESTIONS', 'ANALYT_QUESTIONS', 'MIXED_QUESTIONS'];
    const questions = questionGroups.flatMap((groupName) => {
        const rawQuestions = JSON5.parse(findArrayLiteral(sourceScripts, groupName));
        const parsedQuestions = z.array(quizQuestionSchema).safeParse(rawQuestions);
        if (!parsedQuestions.success) {
            throw new Error(`The ${groupName} data in ${path.basename(pagePath)} is invalid: ${parsedQuestions.error.message}`);
        }
        for (const question of parsedQuestions.data) {
            if (question.correct >= question.opts.length) {
                throw new Error(`A ${groupName} answer index is invalid in ${path.basename(pagePath)}.`);
            }
        }
        return parsedQuestions.data;
    });
    if (questions.length === 0)
        throw new Error(`No mock exam questions were found in ${path.basename(pagePath)}.`);
    return questions;
}
async function extractPracticeQuiz(pagePath) {
    const $ = load(await readFile(pagePath, 'utf8'));
    const questionBlocks = $('.question-block').toArray();
    if (questionBlocks.length === 0)
        return null;
    const sourceScripts = $('script').toArray().map((element) => $(element).text()).join('\n');
    if (!/(?:var|const|let)\s+quizData\s*=\s*\[/.test(sourceScripts))
        return null;
    const rawAnswers = JSON5.parse(findArrayLiteral(sourceScripts, 'quizData'));
    const parsedAnswers = z.array(practiceAnswerSchema).safeParse(rawAnswers);
    if (!parsedAnswers.success) {
        throw new Error(`The quiz answer data in ${path.basename(pagePath)} is invalid: ${parsedAnswers.error.message}`);
    }
    if (parsedAnswers.data.length !== questionBlocks.length) {
        throw new Error(`The question and answer counts do not match in ${path.basename(pagePath)}.`);
    }
    const questions = questionBlocks.map((element, index) => {
        const block = $(element);
        const question = text(block.find('.question-text').first().text());
        const labels = block.find('.options label').toArray();
        const options = labels.map((label) => text($(label).text()).replace(/^[A-Z]\s*[.)]\s*/i, ''));
        const letters = labels.map((label, optionIndex) => {
            const radioValue = $(label).find('input[type="radio"]').first().attr('value');
            if (radioValue)
                return radioValue.toUpperCase();
            return String.fromCharCode(65 + optionIndex);
        });
        const answer = parsedAnswers.data[index];
        const correct = typeof answer.correct === 'number'
            ? answer.correct
            : letters.indexOf(answer.correct.toUpperCase());
        if (!question || options.length < 2 || options.some((option) => !option) || correct < 0 || correct >= options.length) {
            throw new Error(`A question or answer is invalid in ${path.basename(pagePath)} at question ${index + 1}.`);
        }
        return {
            q: question,
            opts: options,
            correct,
            ...(answer.explanation ? { explanation: answer.explanation } : {}),
        };
    });
    const timer = text($('#timerDisplay').first().text());
    const timerMatch = timer.match(/^(?:(\d+):)?(\d{1,2}):(\d{2})$/);
    const timerMinutes = timerMatch
        ? Number(timerMatch[1] ?? 0) * 60 + Number(timerMatch[2]) + (Number(timerMatch[3]) >= 30 ? 1 : 0)
        : null;
    const metadata = text($('.hero-card .meta-badge').first().text());
    const difficulty = metadata.match(/\b(beginner|intermediate|advanced|mixed level)\b/i)?.[1] ?? '';
    return {
        title: text($('.hero-card h1').first().text()),
        questions,
        instructions: text($('.hero-card .subhead').first().text()),
        difficulty,
        durationMinutes: timerMinutes ?? durationFrom(metadata),
    };
}
async function exists(filePath) {
    try {
        await access(filePath);
        return true;
    }
    catch {
        return false;
    }
}
async function copyLocalAsset(pagePath, rawUrl) {
    const cleanedUrl = rawUrl.split(/[?#]/, 1)[0] ?? '';
    if (!cleanedUrl || /^(?:https?:)?\/\//i.test(cleanedUrl) || /^(?:data|blob):/i.test(cleanedUrl)) {
        return /^(?:https?:\/\/)/i.test(rawUrl) ? rawUrl : null;
    }
    let decodedUrl = cleanedUrl;
    try {
        decodedUrl = decodeURIComponent(cleanedUrl);
    }
    catch {
        return null;
    }
    const localUrl = decodedUrl.startsWith('/') ? decodedUrl.slice(1) : decodedUrl;
    const resolvedPath = path.resolve(path.dirname(pagePath), localUrl);
    const relativePath = path.relative(sourceRoot, resolvedPath);
    if (relativePath.startsWith('..') || path.isAbsolute(relativePath))
        return null;
    const extension = path.extname(resolvedPath).toLowerCase();
    if (!['.gif', '.jpeg', '.jpg', '.png', '.svg', '.webp'].includes(extension))
        return null;
    if (!await exists(resolvedPath))
        return null;
    const destination = path.resolve(assetRoot, relativePath);
    await mkdir(path.dirname(destination), { recursive: true });
    if (!await exists(destination))
        await copyFile(resolvedPath, destination);
    const encodedPath = relativePath.split(path.sep).map(encodeURIComponent).join('/');
    return `${publicAssetPrefix}/${encodedPath}`;
}
function routeForLocalLink(pagePath, rawHref, sourceRoutes) {
    if (!rawHref || rawHref.startsWith('#') || /^(?:https?:|mailto:|tel:)/i.test(rawHref))
        return rawHref;
    const [pathPart, hashPart] = rawHref.split('#', 2);
    if (!pathPart)
        return rawHref;
    let decodedPath = pathPart;
    try {
        decodedPath = decodeURIComponent(pathPart);
    }
    catch {
        return '';
    }
    const targetPath = path.resolve(path.dirname(pagePath), decodedPath);
    const route = sourceRoutes.get(normalizedPath(targetPath));
    if (!route)
        return '';
    return `${route}${hashPart ? `#${hashPart}` : ''}`;
}
async function extractBodyHtml(pagePath, sourceRoutes) {
    const $ = load(await readFile(pagePath, 'utf8'));
    const $content = $('.lesson-wrapper').first().length
        ? $('.lesson-wrapper').first()
        : $('main').first().length
            ? $('main').first()
            : $('body');
    $content.find([
        'nav', 'footer', 'script', 'style', 'form', 'button', '.breadcrumb',
        '.lesson-nav', '.scroll-controls', '.progress-indicator', '.trial-badge',
    ].join(',')).remove();
    $content.find('a').each((_index, element) => {
        const anchor = $(element);
        const href = anchor.attr('href');
        if (href) {
            const localRoute = routeForLocalLink(pagePath, href, sourceRoutes);
            if (localRoute)
                anchor.attr('href', localRoute);
            else if (!href.startsWith('#') && !/^(?:https?:|mailto:|tel:)/i.test(href))
                anchor.removeAttr('href');
        }
    });
    for (const element of $content.find('img').toArray()) {
        const image = $(element);
        const src = image.attr('src');
        const rewrittenSrc = src ? await copyLocalAsset(pagePath, src) : null;
        if (rewrittenSrc)
            image.attr('src', rewrittenSrc);
        else
            image.remove();
    }
    return sanitizeHtml($content.html() ?? '', {
        allowedTags,
        allowedAttributes,
        allowedSchemes: ['http', 'https', 'mailto'],
    });
}
async function parseSubjectFolders() {
    const entries = await readdir(sourceRoot, { withFileTypes: true });
    const folders = entries
        .filter((entry) => entry.isDirectory() && /^PART_[IVX]+_/i.test(entry.name))
        .sort((left, right) => left.name.localeCompare(right.name, undefined, { numeric: true }));
    const plans = [];
    for (const [subjectIndex, folder] of folders.entries()) {
        const subjectPath = path.join(sourceRoot, folder.name);
        const subjectHtmlPath = path.join(subjectPath, 'index.html');
        if (!await exists(subjectHtmlPath))
            continue;
        const $ = load(await readFile(subjectHtmlPath, 'utf8'));
        const name = text($('.part-hero h1').first().text() || $('h1').first().text());
        if (!name)
            continue;
        const subject = {
            id: randomUUID(),
            sourceKey: `legacy:subject:${folder.name}`,
            sourcePath: subjectPath,
            name,
            description: name === 'Part II: Verbal Reasoning'
                ? 'Master the verbal reasoning section of the NGAT through vocabulary, grammar, analogies, reading comprehension, and critical reading.'
                : text($('.part-description').first().text()),
            displayOrder: subjectIndex,
            lessons: [],
        };
        const cards = $('a.lesson-card').toArray();
        const usedPaths = new Set();
        for (const cardElement of cards) {
            const href = $(cardElement).attr('href');
            if (!href || /^(?:https?:|#)/i.test(href))
                continue;
            const localHref = (href.split(/[?#]/, 1)[0] ?? '').replace(/%20/gi, ' ');
            const linkedPath = path.resolve(subjectPath, localHref);
            const targetPath = await exists(linkedPath)
                ? linkedPath
                : await exists(path.join(linkedPath, 'index.html'))
                    ? path.join(linkedPath, 'index.html')
                    : '';
            if (targetPath)
                usedPaths.add(normalizedPath(targetPath));
        }
        for (const entry of await readdir(subjectPath, { withFileTypes: true })) {
            let candidatePath = '';
            if (entry.isDirectory() && /^LESSON_/i.test(entry.name)) {
                candidatePath = path.join(subjectPath, entry.name, 'index.html');
            }
            else if (entry.isFile() && entry.name.toLowerCase().endsWith('.html') && entry.name.toLowerCase() !== 'index.html') {
                candidatePath = path.join(subjectPath, entry.name);
            }
            if (!candidatePath || !await exists(candidatePath) || usedPaths.has(normalizedPath(candidatePath)))
                continue;
            const candidatePage = load(await readFile(candidatePath, 'utf8'));
            const candidateTitle = text(candidatePage('.lesson-hero h1, .part-hero h1').first().text()
                || candidatePage('h1').first().text()
                || path.basename(candidatePath, path.extname(candidatePath)).replace(/[_-]+/g, ' '));
            const candidateSummary = text(candidatePage('.lesson-hero p, .part-description').first().text());
            const syntheticCard = $('<a class="lesson-card"></a>')
                .attr('href', path.relative(subjectPath, candidatePath).split(path.sep).join('/'));
            syntheticCard.append($('<div class="lesson-title"></div>').text(candidateTitle));
            syntheticCard.append($('<div class="lesson-desc"></div>').text(candidateSummary));
            syntheticCard.append($('<div class="lesson-meta"></div>').text(candidatePage('.lesson-meta, .meta-badge').text()));
            const syntheticElement = syntheticCard.get(0);
            if (syntheticElement?.type === 'tag')
                cards.push(syntheticElement);
        }
        for (const [lessonIndex, cardElement] of cards.entries()) {
            const card = $(cardElement);
            const href = card.attr('href');
            if (!href || /^(?:https?:|#)/i.test(href))
                continue;
            let decodedHref = href;
            try {
                decodedHref = decodeURIComponent(href);
            }
            catch {
                continue;
            }
            const linkedPath = path.resolve(subjectPath, decodedHref);
            const relativePath = path.relative(subjectPath, linkedPath);
            if (relativePath.startsWith('..') || path.isAbsolute(relativePath))
                continue;
            const lessonHtmlPath = await exists(linkedPath)
                ? linkedPath
                : await exists(path.join(linkedPath, 'index.html'))
                    ? path.join(linkedPath, 'index.html')
                    : '';
            if (!lessonHtmlPath)
                continue;
            const quizData = /^mock-exam-\d+\.html$/i.test(path.basename(lessonHtmlPath))
                ? await extractExamQuestions(lessonHtmlPath)
                : null;
            const practiceQuiz = /practice[_-]?questions\.html$/i.test(path.basename(lessonHtmlPath))
                ? await extractPracticeQuiz(lessonHtmlPath)
                : null;
            const lessonQuizData = quizData ?? practiceQuiz?.questions ?? null;
            const lesson = {
                id: randomUUID(),
                sourceKey: `legacy:lesson:${relativeSourceKey(lessonHtmlPath)}`,
                sourcePath: linkedPath,
                sourceHtmlPath: lessonHtmlPath,
                subjectId: subject.id,
                parentId: null,
                title: practiceQuiz?.title || text(card.find('.lesson-title').first().text() || card.text()),
                summary: text(card.find('.lesson-desc').first().text()),
                durationMinutes: durationFrom(card.find('.lesson-meta').text()),
                displayOrder: lessonIndex,
                thumbnailSource: card.find('img').first().attr('src') ?? null,
                bodyHtml: lessonQuizData ? '' : null,
                quizData: lessonQuizData,
                quizKind: quizData ? 'mock' : practiceQuiz ? 'practice' : null,
                quizInstructions: practiceQuiz?.instructions ?? '',
                quizDifficulty: practiceQuiz?.difficulty ?? '',
                quizDurationMinutes: practiceQuiz?.durationMinutes ?? null,
            };
            const linkedPage = load(await readFile(lessonHtmlPath, 'utf8'));
            const sublessonCards = linkedPage('a.sub-lesson-card').toArray();
            if (path.basename(lessonHtmlPath).toLowerCase() === 'index.html') {
                const importedChildPaths = new Set();
                for (const [childIndex, childElement] of sublessonCards.entries()) {
                    const childCard = linkedPage(childElement);
                    const childHref = childCard.attr('href');
                    if (!childHref || /^(?:https?:|#)/i.test(childHref))
                        continue;
                    let decodedChildHref = childHref;
                    try {
                        decodedChildHref = decodeURIComponent(childHref);
                    }
                    catch {
                        continue;
                    }
                    const childFile = decodedChildHref.split(/[?#]/, 1)[0] ?? '';
                    const childPath = path.resolve(path.dirname(lessonHtmlPath), childFile);
                    const childRelativePath = path.relative(subjectPath, childPath);
                    if (childRelativePath.startsWith('..') || path.isAbsolute(childRelativePath) || !await exists(childPath))
                        continue;
                    importedChildPaths.add(normalizedPath(childPath));
                    const mockQuestions = /^mock-exam-\d+\.html$/i.test(path.basename(childPath))
                        ? await extractExamQuestions(childPath)
                        : null;
                    const practiceQuiz = /practice[_-]?questions\.html$/i.test(path.basename(childPath))
                        ? await extractPracticeQuiz(childPath)
                        : null;
                    const childQuizData = mockQuestions ?? practiceQuiz?.questions ?? null;
                    const child = {
                        id: randomUUID(),
                        sourceKey: `legacy:lesson:${relativeSourceKey(childPath)}`,
                        sourcePath: childPath,
                        sourceHtmlPath: childPath,
                        subjectId: subject.id,
                        parentId: lesson.id,
                        title: practiceQuiz?.title || text(childCard.find('.sub-title').first().text() || childCard.text()),
                        summary: text(childCard.find('.sub-desc').first().text()),
                        durationMinutes: durationFrom(childCard.find('.sub-meta').text()),
                        displayOrder: childIndex,
                        thumbnailSource: null,
                        bodyHtml: childQuizData ? '' : null,
                        quizData: childQuizData,
                        quizKind: mockQuestions ? 'mock' : practiceQuiz ? 'practice' : null,
                        quizInstructions: practiceQuiz?.instructions ?? '',
                        quizDifficulty: practiceQuiz?.difficulty ?? '',
                        quizDurationMinutes: practiceQuiz?.durationMinutes ?? null,
                    };
                    subject.lessons.push(child);
                }
                const childFiles = (await readdir(path.dirname(lessonHtmlPath), { withFileTypes: true }))
                    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.html') && entry.name.toLowerCase() !== 'index.html')
                    .map((entry) => path.join(path.dirname(lessonHtmlPath), entry.name))
                    .sort((left, right) => path.basename(left).localeCompare(path.basename(right), undefined, { numeric: true }));
                for (const [childIndex, childPath] of childFiles.entries()) {
                    if (importedChildPaths.has(normalizedPath(childPath)))
                        continue;
                    const childPage = load(await readFile(childPath, 'utf8'));
                    const fallbackTitle = childPage('.hero-card h1, .lesson-hero h1').first().text() || childPage('h1').first().text();
                    const fallbackSummary = childPage('.hero-card .subhead, .lesson-hero p').first().text();
                    const fallbackDuration = childPage('.meta-badge, .lesson-meta').text();
                    const mockQuestions = /^mock-exam-\d+\.html$/i.test(path.basename(childPath))
                        ? await extractExamQuestions(childPath)
                        : null;
                    const practiceQuiz = /practice[_-]?questions\.html$/i.test(path.basename(childPath))
                        ? await extractPracticeQuiz(childPath)
                        : null;
                    const childQuizData = mockQuestions ?? practiceQuiz?.questions ?? null;
                    subject.lessons.push({
                        id: randomUUID(),
                        sourceKey: `legacy:lesson:${relativeSourceKey(childPath)}`,
                        sourcePath: childPath,
                        sourceHtmlPath: childPath,
                        subjectId: subject.id,
                        parentId: lesson.id,
                        title: text(fallbackTitle) || path.basename(childPath, path.extname(childPath)).replace(/[_-]+/g, ' '),
                        summary: text(fallbackSummary),
                        durationMinutes: durationFrom(fallbackDuration),
                        displayOrder: sublessonCards.length + childIndex,
                        thumbnailSource: null,
                        bodyHtml: childQuizData ? '' : null,
                        quizData: childQuizData,
                        quizKind: mockQuestions ? 'mock' : practiceQuiz ? 'practice' : null,
                        quizInstructions: practiceQuiz?.instructions ?? '',
                        quizDifficulty: practiceQuiz?.difficulty ?? '',
                        quizDurationMinutes: practiceQuiz?.durationMinutes ?? null,
                    });
                }
            }
            subject.lessons.push(lesson);
        }
        plans.push(subject);
    }
    return plans;
}
async function assignExistingIds(plans) {
    const subjectKeys = plans.map((subject) => subject.sourceKey);
    const lessonKeys = plans.flatMap((subject) => subject.lessons.map((lesson) => lesson.sourceKey));
    const existingSubjects = await pool.query('SELECT id, source_key FROM subjects WHERE source_key = ANY($1::text[])', [subjectKeys]);
    const existingLessons = await pool.query('SELECT id, source_key FROM lessons WHERE source_key = ANY($1::text[])', [lessonKeys]);
    const subjectIds = new Map(existingSubjects.rows.map((row) => [row.source_key, row.id]));
    const lessonIds = new Map(existingLessons.rows.map((row) => [row.source_key, row.id]));
    for (const subject of plans) {
        subject.id = subjectIds.get(subject.sourceKey) ?? subject.id;
        for (const lesson of subject.lessons) {
            lesson.subjectId = subject.id;
            const existingId = lessonIds.get(lesson.sourceKey);
            if (existingId)
                lesson.id = existingId;
        }
    }
    for (const subject of plans) {
        for (const lesson of subject.lessons) {
            if (!lesson.parentId)
                continue;
            const expectedParentIndex = normalizedPath(path.join(path.dirname(lesson.sourceHtmlPath), 'index.html'));
            const parent = subject.lessons.find((candidate) => candidate.parentId === null
                && normalizedPath(candidate.sourceHtmlPath) === expectedParentIndex);
            if (parent)
                lesson.parentId = parent.id;
        }
    }
}
async function buildSourceRoutes(plans) {
    const sourceRoutes = new Map();
    for (const subject of plans) {
        sourceRoutes.set(normalizedPath(path.join(subject.sourcePath, 'index.html')), `/learning/subjects/${subject.id}`);
        for (const lesson of subject.lessons) {
            sourceRoutes.set(normalizedPath(lesson.sourceHtmlPath), `/learning/lessons/${lesson.id}`);
            if (path.basename(lesson.sourceHtmlPath).toLowerCase() === 'index.html') {
                sourceRoutes.set(normalizedPath(path.join(lesson.sourcePath, 'index.html')), `/learning/lessons/${lesson.id}`);
            }
        }
    }
    return sourceRoutes;
}
async function prepareLessonContent(plans, sourceRoutes) {
    for (const subject of plans) {
        for (const lesson of subject.lessons) {
            const hasChildren = subject.lessons.some((candidate) => candidate.parentId === lesson.id);
            if (lesson.bodyHtml === null && (lesson.parentId !== null || !hasChildren)) {
                lesson.bodyHtml = await extractBodyHtml(lesson.sourceHtmlPath, sourceRoutes);
            }
        }
    }
}
async function importContent(plans) {
    const client = await pool.connect();
    let addedSubjects = 0;
    let addedLessons = 0;
    try {
        await client.query('BEGIN');
        for (const subject of plans) {
            const inserted = await client.query(`INSERT INTO subjects (id, name, description, display_order, is_published, source_key)
         VALUES ($1, $2, $3, $4, true, $5)
         ON CONFLICT (source_key) WHERE source_key IS NOT NULL DO NOTHING
         RETURNING id`, [subject.id, subject.name, subject.description, subject.displayOrder, subject.sourceKey]);
            addedSubjects += inserted.rowCount ?? 0;
            const orderedLessons = [...subject.lessons].sort((left, right) => Number(left.parentId !== null) - Number(right.parentId !== null));
            for (const lesson of orderedLessons) {
                const thumbnail = lesson.thumbnailSource
                    ? await copyLocalAsset(path.join(subject.sourcePath, 'index.html'), lesson.thumbnailSource)
                    : null;
                const content = {
                    ...(thumbnail ? { thumbnail } : {}),
                    ...(lesson.bodyHtml && !lesson.quizData ? { bodyHtml: lesson.bodyHtml } : {}),
                    ...(lesson.quizData ? {
                        quiz: lesson.quizData,
                        quizKind: lesson.quizKind ?? 'mock',
                        quizDurationMinutes: lesson.quizDurationMinutes ?? lesson.durationMinutes ?? 180,
                        ...(lesson.quizInstructions ? { quizInstructions: lesson.quizInstructions } : {}),
                        ...(lesson.quizDifficulty ? { quizDifficulty: lesson.quizDifficulty } : {}),
                    } : {}),
                };
                const insertedLesson = await client.query(`INSERT INTO lessons
           (id, subject_id, parent_id, title, summary, content, duration_minutes, display_order, is_published, source_key)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true, $9)
           ON CONFLICT (source_key) WHERE source_key IS NOT NULL DO NOTHING
           RETURNING id`, [
                    lesson.id, lesson.subjectId, lesson.parentId, lesson.title, lesson.summary,
                    JSON.stringify(content), lesson.durationMinutes, lesson.displayOrder, lesson.sourceKey,
                ]);
                addedLessons += insertedLesson.rowCount ?? 0;
                if (lesson.quizData) {
                    await client.query(`UPDATE lessons
             SET content = (content - 'bodyHtml') || jsonb_build_object(
               'quiz', $1::jsonb,
               'quizKind', $2::text,
               'quizDurationMinutes', $3::int,
               'quizInstructions', $4::text,
               'quizDifficulty', $5::text
             )
             WHERE source_key = $6 AND NOT (content ? 'quiz')`, [
                        JSON.stringify(lesson.quizData),
                        lesson.quizKind ?? 'mock',
                        lesson.quizDurationMinutes ?? lesson.durationMinutes ?? 180,
                        lesson.quizInstructions,
                        lesson.quizDifficulty,
                        lesson.sourceKey,
                    ]);
                    if (lesson.quizKind === 'practice') {
                        await client.query(`UPDATE lessons
               SET title = $1
               WHERE source_key = $2
                 AND content->>'quizKind' = 'practice'
                 AND lower(title) IN ('practice questions', 'practice quiz')`, [lesson.title, lesson.sourceKey]);
                    }
                }
            }
        }
        await client.query('COMMIT');
    }
    catch (error) {
        await client.query('ROLLBACK');
        throw error;
    }
    finally {
        client.release();
    }
    return { addedSubjects, addedLessons };
}
async function main() {
    if (!process.argv[2]) {
        throw new Error('Provide the reference app directory, for example: npm run db:import-legacy -- "C:\\Users\\AMU\\Documents\\app"');
    }
    if (!await exists(path.join(sourceRoot, 'index.html'))) {
        throw new Error(`The reference directory does not contain index.html: ${sourceRoot}`);
    }
    const plans = await parseSubjectFolders();
    if (plans.length === 0)
        throw new Error('No PART_* course folders with index.html were found.');
    await assignExistingIds(plans);
    const sourceRoutes = await buildSourceRoutes(plans);
    sourceRoutes.set(normalizedPath(path.join(sourceRoot, 'index.html')), '/');
    await prepareLessonContent(plans, sourceRoutes);
    const result = await importContent(plans);
    const pageCount = plans.reduce((count, subject) => count + subject.lessons.length, 0);
    console.log(`Imported ${result.addedSubjects} subjects and ${result.addedLessons} lessons (${pageCount} source lesson pages found).`);
    const quizLessons = plans.flatMap((subject) => subject.lessons).filter((lesson) => lesson.quizData);
    const examCount = quizLessons.filter((lesson) => lesson.quizKind === 'mock').length;
    const practiceCount = quizLessons.filter((lesson) => lesson.quizKind === 'practice').length;
    console.log(`Converted question data for ${examCount} mock exams and ${practiceCount} practice quizzes to JSON. Payment, licensing, and source scripts were not imported.`);
    await pool.end();
}
main().catch(async (error) => {
    console.error('Legacy course import failed:', error);
    await pool.end();
    process.exitCode = 1;
});
