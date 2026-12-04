import { Router, type RequestHandler } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { config } from './config.js';
import { collections, WORKSPACES } from './store.js';
import { getRedis } from './redis.js';
import { route } from './http-util.js';

// /__grader/*: the check's door into the system. Every route here calls the
// same functions the UI routes call; nothing is faked for the grader.

export const graderRouter = Router();

const requireGraderToken: RequestHandler = (req, res, next) => {
  const got = Buffer.from(req.header('x-grader-token') ?? '');
  const want = Buffer.from(config.graderToken);
  if (got.length !== want.length || !timingSafeEqual(got, want)) return res.status(401).json({ error: 'unauthorized' });
  next();
};
graderRouter.use(requireGraderToken);

// Delete all application data. Login sessions and the event seq counters stay:
// a seq must only go up, even across a reset.
graderRouter.post('/reset', route(async (_req, res) => {
  const c = await collections();
  await Promise.all([c.conversations.deleteMany({}), c.inbound.deleteMany({}), c.outbound.deleteMany({}), c.events.deleteMany({})]);
  const redis = getRedis();
  const keep = /^sb:(sess|oauth):/;
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', 'sb:*', 'COUNT', 500);
    cursor = next;
    const drop = keys.filter((k) => !keep.test(k));
    if (drop.length) await redis.del(...drop);
  } while (cursor !== '0');
  res.status(200).json({ ok: true });
}));

graderRouter.get('/snapshot', route(async (_req, res) => {
  const c = await collections();
  const out: Record<string, { contacts: Record<string, { inbound: string[]; assignee: string | null }>; outbound: Record<string, string> }> = {};
  for (const ws of WORKSPACES) out[ws] = { contacts: {}, outbound: {} };

  for (const conv of await c.conversations.find({}).toArray()) {
    if (!out[conv.ws]) continue;
    out[conv.ws].contacts[conv.contact] = { inbound: [], assignee: conv.assignee };
  }
  // Same order the UI shows: by when the customer wrote, ties by message id.
  const inbound = await c.inbound.find({}, { projection: { ws: 1, contact: 1, message_id: 1 } }).sort({ ws: 1, contact: 1, occurred_at: 1, message_id: 1 }).toArray();
  for (const m of inbound) {
    if (!out[m.ws]) continue;
    const contact = (out[m.ws].contacts[m.contact] ??= { inbound: [], assignee: null });
    contact.inbound.push(m.message_id);
  }
  for (const o of await c.outbound.find({}, { projection: { ws: 1, client_ref: 1, status: 1 } }).toArray()) {
    if (out[o.ws]) out[o.ws].outbound[o.client_ref] = o.status;
  }
  res.json({ workspaces: out });
}));
