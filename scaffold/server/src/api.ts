import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { requireMember, requireSession, roleIn, workspaceOf } from './auth.js';
import { route } from './http-util.js';
import { collections, convId, isWorkspace } from './store.js';
import { enqueueReply } from './outbox.js';
import { claim, setStatus, unclaim } from './conversations.js';

// The UI's API. Every route needs a session; every route that touches a
// workspace checks membership first, and every query filters on that
// workspace, so one tenant can never read another's rows.

export const apiRouter = Router();
apiRouter.use(requireSession);

apiRouter.get('/me', (req, res) => {
  const u = req.user!;
  res.json({ sub: u.sub, name: u.name, email: u.email, workspaces: u.workspaces });
});

// Inbox: newest activity first, keyset pagination (stable while new
// messages arrive, unlike skip/offset).
apiRouter.get('/conversations', requireMember, route(async (req, res) => {
  const ws = workspaceOf(req);
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
  const filter: Record<string, unknown> = { ws };
  if (req.query.status === 'open' || req.query.status === 'closed') filter.status = req.query.status;
  const cursor = decodeCursor(req.query.cursor);
  if (cursor) filter.$or = [{ last_activity_at: { $lt: cursor.t } }, { last_activity_at: cursor.t, _id: { $gt: cursor.id } }];

  const c = await collections();
  const rows = await c.conversations.find(filter).sort({ last_activity_at: -1, _id: 1 }).limit(limit + 1).toArray();
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  res.json({
    items: page.map((r) => ({ contact: r.contact, assignee: r.assignee, status: r.status, last_activity_at: r.last_activity_at })),
    next_cursor: rows.length > limit && last ? encodeCursor(last.last_activity_at, last._id) : null,
  });
}));

// One conversation, messages oldest first (inbound and our replies merged).
apiRouter.get('/conversations/:contact', requireMember, route(async (req, res) => {
  const ws = workspaceOf(req);
  const contact = req.params.contact;
  const c = await collections();
  const conv = await c.conversations.findOne({ _id: convId(ws, contact) });
  if (!conv) return res.status(404).json({ error: 'no such conversation' });
  const [ins, outs] = await Promise.all([
    c.inbound.find({ ws, contact }).sort({ occurred_at: 1, message_id: 1 }).limit(500).toArray(),
    c.outbound.find({ ws, contact }).sort({ created_at: 1 }).limit(500).toArray(),
  ]);
  const messages = [
    ...ins.map((m) => ({ kind: 'inbound' as const, id: m.message_id, text: m.text, at: m.occurred_at })),
    ...outs.map((m) => ({ kind: 'outbound' as const, id: m.client_ref, client_ref: m.client_ref, text: m.text, at: m.created_at, status: m.status, author: m.author })),
  ].sort((a, b) => a.at.getTime() - b.at.getTime() || (a.id < b.id ? -1 : 1));
  res.json({ contact, assignee: conv.assignee, status: conv.status, messages });
}));

// The browser makes the client_ref (a UUID) before sending, and re-sends the
// same one if the request fails, so a retried click is still one reply.
apiRouter.post('/conversations/:contact/reply', requireMember, route(async (req, res) => {
  const ws = workspaceOf(req);
  const { text } = req.body ?? {};
  const clientRef = typeof req.body?.client_ref === 'string' && /^[A-Za-z0-9_-]{8,100}$/.test(req.body.client_ref) ? req.body.client_ref : randomUUID();
  if (typeof text !== 'string' || !text.trim() || text.length > 4096) return res.status(400).json({ error: 'text is required (max 4096 chars)' });
  if (!isWorkspace(ws)) return res.status(404).json({ error: 'unknown workspace' });
  const r = await enqueueReply(ws, req.params.contact, text, clientRef, req.user!.sub);
  res.status(202).json({ client_ref: clientRef, status: r.doc.status });
}));

apiRouter.post('/conversations/:contact/claim', requireMember, route(async (req, res) => {
  const r = await claim(workspaceOf(req), req.params.contact, req.user!.sub);
  res.status(r === 'ok' ? 200 : 409).json({ result: r });
}));

// The holder can release; an admin can release anyone's.
apiRouter.post('/conversations/:contact/unclaim', requireMember, route(async (req, res) => {
  const ws = workspaceOf(req);
  const ok = await unclaim(ws, req.params.contact, req.user!.sub, roleIn(req.user!, ws) === 'admin');
  res.status(ok ? 200 : 409).json({ ok });
}));

apiRouter.post('/conversations/:contact/close', requireMember, route(async (req, res) => {
  const ok = await setStatus(workspaceOf(req), req.params.contact, 'closed');
  res.status(ok ? 200 : 404).json({ ok });
}));

apiRouter.post('/conversations/:contact/reopen', requireMember, route(async (req, res) => {
  const ok = await setStatus(workspaceOf(req), req.params.contact, 'open');
  res.status(ok ? 200 : 404).json({ ok });
}));

function encodeCursor(t: Date, id: string) {
  return Buffer.from(JSON.stringify({ t: t.getTime(), id })).toString('base64url');
}
function decodeCursor(v: unknown): { t: Date; id: string } | null {
  if (typeof v !== 'string' || !v) return null;
  try {
    const o = JSON.parse(Buffer.from(v, 'base64url').toString('utf8'));
    return typeof o.t === 'number' && typeof o.id === 'string' ? { t: new Date(o.t), id: o.id } : null;
  } catch {
    return null;
  }
}
