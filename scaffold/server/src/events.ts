import { collections } from './store.js';
import { getRedis } from './redis.js';

// The change feed behind the WebSocket.
//
// Every change gets the next seq for its workspace from a counter in MongoDB
// ($inc is atomic, so two server copies never hand out the same number), is
// stored in `events` (so a client that reconnects with ?after=N can be replayed
// from the database), and is then announced on Redis pub/sub so every copy can
// push it to the sockets it holds.

export const channel = (ws: string) => 'sb:events:' + ws;

export async function appendEvent(ws: string, frame: Record<string, unknown> & { type: string }): Promise<number> {
  const c = await collections();
  const counter = await c.counters.findOneAndUpdate({ _id: 'events:' + ws }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: 'after' });
  const seq = counter!.seq;
  await c.events.insertOne({ ws, seq, at: new Date(), frame: { ...frame, seq } });
  // Best effort: if the publish is lost, sockets still catch up on their next poll.
  await getRedis().publish(channel(ws), String(seq)).catch(() => undefined);
  return seq;
}
