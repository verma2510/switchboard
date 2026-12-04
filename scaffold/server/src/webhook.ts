import express, { Router } from 'express';
import { config } from './config.js';
import { verifyPigeonSignature } from './pigeon-signature.js';
import { collections, isWorkspace, touchConversation, isDuplicateKey, type OutStatus } from './store.js';
import { appendEvent } from './events.js';

// POST /webhooks/pigeon
//
// Rule of the endpoint: answer 2xx only once the event is safely in MongoDB
// (or was already there). Pigeon retries anything else, so a crash between
// receiving and storing loses nothing.

export const webhookRouter = Router();

// Raw body: the signature is over the exact bytes, not over re-serialised JSON.
webhookRouter.post('/webhooks/pigeon', express.raw({ type: () => true, limit: '256kb' }), async (req, res) => {
  const raw: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  const sig = verifyPigeonSignature(req.header('x-pigeon-signature'), raw, config.pigeon.webhookSecret, Math.floor(Date.now() / 1000));
  if (sig !== 'ok') return res.status(401).json({ error: sig === 'stale' ? 'timestamp too old' : 'bad signature' });

  let ev: any;
  try {
    ev = JSON.parse(raw.toString('utf8'));
  } catch {
    return res.status(400).json({ error: 'body is not JSON' });
  }
  if (!ev || typeof ev !== 'object' || typeof ev.type !== 'string') return res.status(400).json({ error: 'not an event' });

  // Events for a workspace we do not serve, or of a type we do not know: accept and ignore.
  if (!isWorkspace(ev.workspace)) return res.status(200).json({ ignored: 'unknown workspace' });

  try {
    if (ev.type === 'message.inbound') {
      const d = ev.data;
      if (!d || typeof d.message_id !== 'string' || typeof d.from !== 'string') return res.status(400).json({ error: 'bad message.inbound' });
      await storeInbound(ev.workspace, d.message_id, d.from, typeof d.text === 'string' ? d.text : '', ev.occurred_at);
      return res.status(200).json({ ok: true });
    }
    if (ev.type === 'message.status') {
      const d = ev.data;
      if (!d || typeof d !== 'object') return res.status(400).json({ error: 'bad message.status' });
      await applyStatus(ev.workspace, d.client_ref, d.status, d.message_id);
      return res.status(200).json({ ok: true });
    }
    return res.status(200).json({ ignored: 'unknown type' });
  } catch (e) {
    // Storage failed: say so, so Pigeon retries. (Only reached after the
    // signature and body checks, which never answer 5xx.)
    console.error('webhook store failed', e);
    return res.status(503).json({ error: 'try again' });
  }
});

export async function storeInbound(ws: string, messageId: string, from: string, text: string, occurredAt: unknown): Promise<void> {
  const c = await collections();
  const at = parseDate(occurredAt);
  const _id = ws + ':' + messageId;
  try {
    // Keyed on the message id: duplicates and retries hit the same row.
    await c.inbound.updateOne(
      { _id },
      { $setOnInsert: { ws, contact: from, message_id: messageId, text, occurred_at: at, received_at: new Date(), evented: false } },
      { upsert: true },
    );
  } catch (e) {
    if (!isDuplicateKey(e)) throw e; // a concurrent duplicate inserted it first: fine
  }
  // Side effects run until they have run once. If we crashed after the insert
  // last time, Pigeon's retry lands here and finishes the job. Worst case a
  // frame is emitted twice (the UI dedupes by message_id); never zero times.
  const row = await c.inbound.findOne({ _id }, { projection: { evented: 1 } });
  if (row?.evented) return;
  await touchConversation(ws, from, at, true);
  await appendEvent(ws, { type: 'message.inbound', contact: from, message_id: messageId, text, occurred_at: at.toISOString() });
  await c.inbound.updateOne({ _id }, { $set: { evented: true } });
}

// queued < sent < delivered|failed. Statuses arrive out of order and
// duplicated, so a status only ever moves forward.
const RANK: Record<OutStatus, number> = { queued: 0, sent: 1, delivered: 2, failed: 2 };

export async function applyStatus(ws: string, clientRef: unknown, status: unknown, pigeonId: unknown): Promise<void> {
  if (typeof clientRef !== 'string' || typeof status !== 'string' || !(status in RANK)) return; // nothing we can use
  const next = status as OutStatus;
  const lower = (Object.keys(RANK) as OutStatus[]).filter((s) => RANK[s] < RANK[next]);
  const c = await collections();
  const doc = await c.outbound.findOneAndUpdate(
    { _id: ws + ':' + clientRef, status: { $in: lower } },
    // A status webhook proves Pigeon has the message: the worker must not send it again.
    { $set: { status: next, handed_off: true, updated_at: new Date(), ...(typeof pigeonId === 'string' ? { pigeon_id: pigeonId } : {}) } },
    { returnDocument: 'after' },
  );
  // No row moved: a message we never sent, or a stale/duplicate status. Ignore.
  if (doc) await appendEvent(ws, { type: 'message.status', contact: doc.contact, client_ref: clientRef, status: next });
}

function parseDate(v: unknown): Date {
  const d = typeof v === 'string' ? new Date(v) : new Date(NaN);
  return Number.isNaN(d.getTime()) ? new Date() : d;
}
