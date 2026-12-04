import { randomUUID } from 'node:crypto';
import { config } from './config.js';
import { collections, isDuplicateKey, touchConversation, type OutboundDoc } from './store.js';
import { appendEvent } from './events.js';
import { acquireSendSlot, noteHealthy, noteRetryAfter, noteUnavailable } from './ratelimit.js';

// Replies go through a transactional outbox:
//
//   1. enqueueReply() writes the reply to MongoDB (status "queued") and only
//      then does the API answer 202. From that moment it cannot be lost.
//   2. A worker on every server copy leases due rows, sends them to Pigeon and
//      records the result. A lease expires, so if a copy dies mid-send another
//      copy picks the row up.
//   3. Every send carries Idempotency-Key = client_ref. A row may be sent more
//      than once (timeout, crash, lease expiry), but Pigeon delivers it once.

const WORKER_ID = randomUUID(); // identifies this process's leases
const LEASE_MS = 10_000; // longer than one send attempt (SEND_TIMEOUT_MS)
const SEND_TIMEOUT_MS = 4_000; // Pigeon sometimes takes 12 s; retrying with the key is cheaper
const MAX_IN_FLIGHT = 16;

export type EnqueueResult = { created: boolean; doc: OutboundDoc };

export async function enqueueReply(ws: string, contact: string, text: string, clientRef: string, author: string): Promise<EnqueueResult> {
  const c = await collections();
  const now = new Date();
  // Conversation first: if we die between the two writes, the retry of the
  // request (same client_ref) completes it.
  await touchConversation(ws, contact, now, false);
  const doc: OutboundDoc = {
    _id: ws + ':' + clientRef,
    ws,
    contact,
    client_ref: clientRef,
    text,
    author,
    status: 'queued',
    handed_off: false,
    attempts: 0,
    next_attempt_at: now,
    lease_until: new Date(0),
    lease_owner: null,
    pigeon_id: null,
    last_error: null,
    created_at: now,
    updated_at: now,
  };
  try {
    await c.outbound.insertOne(doc);
  } catch (e) {
    // Same client_ref asked again (even at the same instant): it is the same reply.
    if (!isDuplicateKey(e)) throw e;
    const existing = await c.outbound.findOne({ _id: doc._id });
    return { created: false, doc: existing! };
  }
  await appendEvent(ws, { type: 'message.outbound', contact, client_ref: clientRef, text, author, status: 'queued', created_at: now.toISOString() });
  kick();
  return { created: true, doc };
}

// ------------------------------------------------------------------ worker

let inFlight = 0;
let timer: NodeJS.Timeout | undefined;
let running = false;

export function startOutboxWorker(): void {
  running = true;
  schedule(0);
}

function kick() {
  if (running) schedule(0);
}

function schedule(ms: number) {
  if (timer) clearTimeout(timer);
  timer = setTimeout(pump, ms);
}

async function pump() {
  timer = undefined;
  try {
    while (inFlight < MAX_IN_FLIGHT) {
      const row = await leaseNext();
      if (!row) break;
      inFlight++;
      attemptSend(row)
        .catch((e) => console.error('outbox: send failed', row._id, e))
        .finally(() => {
          inFlight--;
          kick();
        });
    }
  } catch (e) {
    console.error('outbox: lease failed', e);
  }
  if (!timer) schedule(250); // poll: also picks up rows whose lease expired on a dead copy
}

async function leaseNext(): Promise<OutboundDoc | null> {
  const c = await collections();
  const now = new Date();
  return c.outbound.findOneAndUpdate(
    { handed_off: false, status: 'queued', next_attempt_at: { $lte: now }, lease_until: { $lte: now } },
    { $set: { lease_until: new Date(now.getTime() + LEASE_MS), lease_owner: WORKER_ID } },
    { sort: { next_attempt_at: 1 }, returnDocument: 'after' },
  );
}

// Give the row back, to be tried again after `delayMs`. Only if we still own it.
async function release(row: OutboundDoc, delayMs: number, extra: Partial<OutboundDoc> = {}) {
  const c = await collections();
  const now = Date.now();
  await c.outbound.updateOne(
    { _id: row._id, lease_owner: WORKER_ID },
    { $set: { ...extra, next_attempt_at: new Date(now + delayMs), lease_until: new Date(0), lease_owner: null, updated_at: new Date(now) } },
  );
}

async function attemptSend(row: OutboundDoc): Promise<void> {
  const wait = await acquireSendSlot(row.ws);
  if (wait > 0) return release(row, wait); // rate limit or Retry-After: not an attempt

  const c = await collections();
  await c.outbound.updateOne({ _id: row._id }, { $inc: { attempts: 1 } });
  const result = await sendToPigeon(row);

  if (result.kind === 'accepted') {
    await noteHealthy(row.ws);
    // Pigeon has it. handed_off stops every copy from sending it again. The
    // status stays as it is: sent/delivered/failed arrive by webhook.
    await c.outbound.updateOne(
      { _id: row._id },
      { $set: { handed_off: true, pigeon_id: result.id, lease_until: new Date(0), lease_owner: null, last_error: null, updated_at: new Date() } },
    );
    return;
  }
  if (result.kind === 'rate_limited') {
    const ms = await noteRetryAfter(row.ws, result.retryAfter);
    return release(row, ms, { last_error: '429' });
  }
  if (result.kind === 'rejected') {
    // 4xx other than 429: sending again will not help.
    const done = await c.outbound.findOneAndUpdate(
      { _id: row._id, status: 'queued' },
      { $set: { status: 'failed', handed_off: true, last_error: result.error, lease_until: new Date(0), lease_owner: null, updated_at: new Date() } },
    );
    if (done) await appendEvent(row.ws, { type: 'message.status', contact: row.contact, client_ref: row.client_ref, status: 'failed' });
    return;
  }
  // Unavailable or timed out. A timeout may mean Pigeon accepted it and is slow
  // to say so; the retry carries the same Idempotency-Key, so it cannot double.
  if (result.kind === 'unavailable') await noteUnavailable(row.ws);
  return release(row, backoff(row.attempts + 1), { last_error: result.error });
}

// 0.5 s, 1 s, 2 s, 4 s, then every 5 s, with jitter so copies do not sync up.
export function backoff(attempt: number): number {
  const base = Math.min(5000, 500 * 2 ** Math.max(0, attempt - 1));
  return base + Math.floor(Math.random() * 250);
}

type SendResult =
  | { kind: 'accepted'; id: string | null }
  | { kind: 'rate_limited'; retryAfter: number }
  | { kind: 'unavailable'; error: string }
  | { kind: 'rejected'; error: string };

async function sendToPigeon(row: OutboundDoc): Promise<SendResult> {
  const apiKey = config.pigeon.apiKeys[row.ws];
  if (!apiKey) return { kind: 'rejected', error: 'no api key for workspace' };
  let res: Response;
  try {
    res = await fetch(config.pigeon.url + '/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + apiKey, 'idempotency-key': row.client_ref },
      body: JSON.stringify({ to: row.contact, text: row.text, client_ref: row.client_ref }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
  } catch (e) {
    return { kind: 'unavailable', error: (e as Error).name === 'TimeoutError' ? 'timeout' : 'network' };
  }
  const body = (await res.json().catch(() => ({}))) as { id?: string };
  if (res.ok) return { kind: 'accepted', id: typeof body.id === 'string' ? body.id : null };
  if (res.status === 429) return { kind: 'rate_limited', retryAfter: Number(res.headers.get('retry-after')) || 2 };
  if (res.status >= 500 || res.status === 408) return { kind: 'unavailable', error: String(res.status) };
  return { kind: 'rejected', error: String(res.status) };
}
