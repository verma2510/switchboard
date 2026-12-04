import type { Collection, Db } from 'mongodb';
import { getDb } from './db.js';
import { config } from './config.js';

// The workspaces this deployment serves: one per Pigeon API key in the env.
export const WORKSPACES = Object.keys(config.pigeon.apiKeys);
export const isWorkspace = (ws: unknown): ws is string => typeof ws === 'string' && WORKSPACES.includes(ws);

// One conversation per (workspace, contact). _id = "<ws>:<contact>".
export interface ConversationDoc {
  _id: string;
  ws: string;
  contact: string;
  assignee: string | null;
  status: 'open' | 'closed';
  last_activity_at: Date;
  created_at: Date;
}

// A message a contact sent us. _id = "<ws>:<pigeon message_id>", so a
// duplicated webhook can never create a second row.
export interface InboundDoc {
  _id: string;
  ws: string;
  contact: string;
  message_id: string;
  text: string;
  occurred_at: Date;
  received_at: Date;
  evented?: boolean; // true once its WebSocket frame was written
}

// A reply an agent sent. _id = "<ws>:<client_ref>": the same client_ref is
// always the same reply. It doubles as the outbox row the send worker drains.
export type OutStatus = 'queued' | 'sent' | 'delivered' | 'failed';
export interface OutboundDoc {
  _id: string;
  ws: string;
  contact: string;
  client_ref: string;
  text: string;
  author: string;
  status: OutStatus;
  // outbox bookkeeping
  handed_off: boolean; // Pigeon answered 200 at least once: never send again
  attempts: number;
  next_attempt_at: Date;
  lease_until: Date; // a worker holds the row until then
  lease_owner: string | null;
  pigeon_id: string | null;
  last_error: string | null;
  created_at: Date;
  updated_at: Date;
}

// The WebSocket change feed. seq goes up by one per workspace.
export interface EventDoc {
  ws: string;
  seq: number;
  at: Date;
  frame: Record<string, unknown> & { seq: number; type: string };
}

export interface CounterDoc {
  _id: string;
  seq: number;
}

export interface Collections {
  conversations: Collection<ConversationDoc>;
  inbound: Collection<InboundDoc>;
  outbound: Collection<OutboundDoc>;
  events: Collection<EventDoc>;
  counters: Collection<CounterDoc>;
}

let cols: Collections | undefined;

export async function collections(): Promise<Collections> {
  if (cols) return cols;
  const db: Db = await getDb();
  cols = {
    conversations: db.collection<ConversationDoc>('conversations'),
    inbound: db.collection<InboundDoc>('inbound'),
    outbound: db.collection<OutboundDoc>('outbound'),
    events: db.collection<EventDoc>('events'),
    counters: db.collection<CounterDoc>('counters'),
  };
  return cols;
}

export async function ensureIndexes(): Promise<void> {
  const c = await collections();
  await Promise.all([
    c.conversations.createIndex({ ws: 1, last_activity_at: -1, _id: 1 }), // inbox, newest first
    c.inbound.createIndex({ ws: 1, contact: 1, occurred_at: 1, message_id: 1 }), // thread order
    c.outbound.createIndex({ ws: 1, contact: 1, created_at: 1 }),
    c.outbound.createIndex({ handed_off: 1, status: 1, next_attempt_at: 1 }), // outbox scan
    c.events.createIndex({ ws: 1, seq: 1 }, { unique: true }),
  ]);
}

export const convId = (ws: string, contact: string) => ws + ':' + contact;

// Make sure the conversation exists and bump its activity time. Safe to call
// concurrently: the upsert is on _id, and $max never moves time backwards.
export async function touchConversation(ws: string, contact: string, at: Date, reopen: boolean): Promise<void> {
  const c = await collections();
  // A field may not be in both $set and $setOnInsert, so "status" goes in one.
  const update = reopen
    ? { $setOnInsert: { ws, contact, assignee: null, created_at: new Date() }, $set: { status: 'open' as const }, $max: { last_activity_at: at } }
    : { $setOnInsert: { ws, contact, assignee: null, created_at: new Date(), status: 'open' as const }, $max: { last_activity_at: at } };
  try {
    await c.conversations.updateOne({ _id: convId(ws, contact) }, update, { upsert: true });
  } catch (e) {
    if (!isDuplicateKey(e)) throw e;
    // two upserts raced to insert; the other one won, so apply ours as an update
    await touchConversation(ws, contact, at, reopen);
  }
}

export const isDuplicateKey = (e: unknown) => (e as { code?: number })?.code === 11000;
