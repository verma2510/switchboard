import { collections, convId, isDuplicateKey } from './store.js';
import { appendEvent } from './events.js';

// Assignment rules, shared by the UI routes and /__grader/claim.

async function ensureConversation(ws: string, contact: string): Promise<void> {
  const c = await collections();
  const now = new Date();
  try {
    await c.conversations.updateOne(
      { _id: convId(ws, contact) },
      { $setOnInsert: { ws, contact, assignee: null, status: 'open', last_activity_at: now, created_at: now } },
      { upsert: true },
    );
  } catch (e) {
    if (!isDuplicateKey(e)) throw e; // created by a concurrent request
  }
}

// Atomic: one conditional update decides the winner. MongoDB applies updates
// to one document one at a time, so of six agents racing only the first sees
// assignee == null; the others no longer match and get 'taken'.
export async function claim(ws: string, contact: string, agent: string): Promise<'ok' | 'taken'> {
  await ensureConversation(ws, contact);
  const c = await collections();
  const r = await c.conversations.updateOne(
    { _id: convId(ws, contact), $or: [{ assignee: null }, { assignee: agent }] },
    { $set: { assignee: agent } },
  );
  if (r.matchedCount === 0) return 'taken';
  if (r.modifiedCount === 1) await appendEvent(ws, { type: 'conversation.assigned', contact, assignee: agent });
  return 'ok';
}

// Only the holder may let go (an admin may too: the caller decides).
export async function unclaim(ws: string, contact: string, agent: string, force: boolean): Promise<boolean> {
  const c = await collections();
  const r = await c.conversations.updateOne(force ? { _id: convId(ws, contact) } : { _id: convId(ws, contact), assignee: agent }, { $set: { assignee: null } });
  if (r.modifiedCount === 1) await appendEvent(ws, { type: 'conversation.assigned', contact, assignee: null });
  return r.matchedCount === 1;
}

export async function setStatus(ws: string, contact: string, status: 'open' | 'closed'): Promise<boolean> {
  const c = await collections();
  const r = await c.conversations.updateOne({ _id: convId(ws, contact) }, { $set: { status } });
  if (r.modifiedCount === 1) await appendEvent(ws, { type: 'conversation.status', contact, status });
  return r.matchedCount === 1;
}
