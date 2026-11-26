import { app } from './app.js';
import { env } from './config/env.js';
import { pool } from './db/pool.js';
const server = app.listen(env.PORT, () => {
    console.log(`NGAT API listening on http://localhost:${env.PORT}`);
});
function shutdown(signal) {
    console.log(`${signal} received; shutting down NGAT API`);
    server.close((error) => {
        if (error) {
            console.error('HTTP server shutdown failed:', error.message);
            process.exitCode = 1;
        }
        void pool.end();
    });
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
