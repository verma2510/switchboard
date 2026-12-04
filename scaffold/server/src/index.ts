import express from 'express';
import { createServer } from 'node:http';
import { config } from './config.js';
import { ensureIndexes } from './store.js';
import { getRedis } from './redis.js';
import { webhookRouter } from './webhook.js';
import { graderRouter } from './grader.js';
import { startOutboxWorker } from './outbox.js';
import { authRouter } from './auth.js';
import { apiRouter } from './api.js';
import { attachRealtime } from './realtime.js';

const app = express();
app.disable('x-powered-by');

// Ready = MongoDB indexes exist and Redis answers. Until then the load
// balancer (and the check) must not send traffic here.
let ready = false;
app.get('/healthz', (_req, res) => {
  res.status(ready ? 200 : 503).json({ ok: ready });
});

// Before express.json(): the webhook needs the raw bytes for its signature.
app.use(webhookRouter);
app.use(express.json({ limit: '64kb' }));
app.use('/__grader', graderRouter);
app.use(authRouter);
app.use('/api', apiRouter);

// Last resort: never leak a stack trace, never hang a request.
// Body-parser errors (bad JSON, too large, bad encoding) carry a 4xx status:
// keep it. A webhook must never get a 5xx for a request it cannot read.
app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const status = (err as { status?: number })?.status;
  if (res.headersSent) return;
  if (typeof status === 'number' && status >= 400 && status < 500) return res.status(status).json({ error: 'bad request' });
  console.error(err);
  res.status(500).json({ error: 'internal error' });
});

const server = createServer(app);
attachRealtime(server);
server.listen(config.port, () => {
  console.log(`server on http://localhost:${config.port}`);
});

async function init() {
  await ensureIndexes();
  await getRedis().ping();
  startOutboxWorker(); // also resumes replies a previous (killed) process left behind
  ready = true;
  console.log('ready');
}
init().catch((e) => {
  console.error('startup failed', e);
  process.exit(1);
});
