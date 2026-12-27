import { createApp } from './app.js';

const port = Number(process.env.PORT || 3000);
const { app, db, close } = createApp({
  dbPath: process.env.DB_PATH || 'tasleem.db',
  allowPrivate: process.env.ALLOW_PRIVATE_ENDPOINTS === '1',
  worker: process.env.WORKER !== '0',
  workerIntervalMs: Number(process.env.WORKER_INTERVAL_MS || 1000),
});

const server = app.listen(port, () => {
  console.log(`tasleem-webhooks on http://localhost:${port}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => {
      close();
      process.exit(0);
    });
  });
}
