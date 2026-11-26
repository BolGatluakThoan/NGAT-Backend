import { Router } from 'express';
import { pool } from '../db/pool.js';
export const healthRouter = Router();
healthRouter.get('/', async (_request, response, next) => {
    try {
        await pool.query('SELECT 1');
        response.json({ status: 'ok', database: 'connected' });
    }
    catch (error) {
        console.error('Health check could not reach PostgreSQL:', error instanceof Error ? error.message : error);
        response.status(503).json({ status: 'unavailable', database: 'disconnected' });
    }
});
