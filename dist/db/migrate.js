import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { pool } from './pool.js';
const migrationsDirectory = fileURLToPath(new URL('../../migrations/', import.meta.url));
async function migrate() {
    const client = await pool.connect();
    try {
        await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);
        const files = (await readdir(migrationsDirectory))
            .filter((filename) => /^\d+_[a-z0-9_]+\.sql$/.test(filename))
            .sort();
        for (const filename of files) {
            const { rowCount } = await client.query('SELECT filename FROM schema_migrations WHERE filename = $1', [filename]);
            if (rowCount)
                continue;
            const sql = await readFile(path.join(migrationsDirectory, filename), 'utf8');
            await client.query('BEGIN');
            try {
                await client.query(sql);
                await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [filename]);
                await client.query('COMMIT');
                console.log(`Applied migration ${filename}`);
            }
            catch (error) {
                await client.query('ROLLBACK');
                throw error;
            }
        }
        if (files.length === 0)
            console.log('No database migrations found.');
    }
    finally {
        client.release();
        await pool.end();
    }
}
migrate().catch((error) => {
    console.error('Database migration failed:', error);
    process.exitCode = 1;
});
