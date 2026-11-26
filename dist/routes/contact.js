import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { pool } from '../db/pool.js';
export const contactRouter = Router();
const messageSchema = z.object({
    name: z.string().trim().min(1).max(100),
    email: z.string().trim().email().max(254).optional(),
    phone: z.string().trim().regex(/^\+[1-9][0-9]{7,14}$/, 'Use an international phone number, such as +251912345678.').optional(),
    message: z.string().trim().min(1).max(3000),
}).strict().refine((message) => message.email !== undefined || message.phone !== undefined, {
    message: 'Provide an email address or a phone number so the team can reply.',
    path: ['email'],
});
const contactLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 5,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: { code: 'RATE_LIMITED', message: 'Too many messages. Please try again later.' } },
});
contactRouter.post('/', contactLimiter, async (request, response, next) => {
    const parsed = messageSchema.safeParse(request.body);
    if (!parsed.success) {
        response.status(400).json({
            error: {
                code: 'VALIDATION_ERROR',
                message: 'Check the submitted information.',
                details: parsed.error.issues.map((issue) => ({ field: issue.path.join('.'), message: issue.message })),
            },
        });
        return;
    }
    try {
        const result = await pool.query(`INSERT INTO contact_messages (name, email, phone, message)
       VALUES ($1, $2, $3, $4)
       RETURNING id, created_at`, [parsed.data.name, parsed.data.email?.toLowerCase() ?? null, parsed.data.phone ?? null, parsed.data.message]);
        response.status(201).json({ received: true, submittedAt: result.rows[0].created_at });
    }
    catch (error) {
        next(error);
    }
});
