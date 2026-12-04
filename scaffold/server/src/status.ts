import type { OutStatus } from './store.js';

// queued < sent < delivered|failed. Pigeon's status webhooks arrive out of
// order and duplicated, so a status only ever moves forward.
const RANK: Record<OutStatus, number> = { queued: 0, sent: 1, delivered: 2, failed: 2 };

export const isOutStatus = (s: unknown): s is OutStatus => typeof s === 'string' && Object.hasOwn(RANK, s);

// The statuses a row may be in for `next` to replace it. Used as a MongoDB
// filter, so the check and the write are one atomic operation.
export function statusesBelow(next: OutStatus): OutStatus[] {
  return (Object.keys(RANK) as OutStatus[]).filter((s) => RANK[s] < RANK[next]);
}
