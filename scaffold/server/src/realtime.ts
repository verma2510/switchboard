import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket } from 'ws';
import { config } from './config.js';
import { roleIn, sessionFromCookieHeader } from './auth.js';
import { collections } from './store.js';
import { getRedis } from './redis.js';

// GET /ws?workspace=<id>[&after=<seq>]
//
// The database is the source of truth, not the pub/sub message:
//   - every change is an EventDoc with a per-workspace seq (see events.ts);
//   - Redis pub/sub only says "workspace X has something new", to every copy;
//   - each socket then reads events with seq > the last one it sent, in order.
// So a socket on copy A receives what copy B processed, a lost pub/sub message
// is caught by the periodic poll, and ?after=N replays from MongoDB.

const POLL_MS = 2000;
const GAP_WAIT_MS = 1500; // how long to wait for a missing seq before skipping it
const PING_MS = 25_000;

interface Conn {
  sock: WebSocket;
  ws: string;
  last: number; // highest seq sent to this socket
  busy: boolean;
  again: boolean;
  alive: boolean;
}

const conns = new Set<Conn>();

export function attachRealtime(server: Server): void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });

  server.on('upgrade', (req, socket, head) => {
    authorizeUpgrade(req)
      .then((r) => {
        if ('status' in r) return refuse(socket, r.status);
        wss.handleUpgrade(req, socket, head, (sock) => onOpen(sock, r.ws, r.after));
      })
      .catch(() => refuse(socket, 500));
  });

  // One subscriber connection per process, for all workspaces.
  const sub = getRedis().duplicate();
  sub.psubscribe('sb:events:*').catch((e) => console.error('realtime: psubscribe failed', e));
  sub.on('pmessage', (_pattern, channel) => {
    const ws = channel.slice('sb:events:'.length);
    for (const c of conns) if (c.ws === ws) pump(c);
  });

  // Safety net for lost pub/sub messages and skipped gaps.
  setInterval(() => conns.forEach(pump), POLL_MS).unref();
  // Drop sockets that stopped answering pings (half-open TCP).
  setInterval(() => {
    for (const c of conns) {
      if (!c.alive) {
        c.sock.terminate();
        continue;
      }
      c.alive = false;
      c.sock.ping();
    }
  }, PING_MS).unref();
}

type UpgradeOk = { ws: string; after: number | null };
async function authorizeUpgrade(req: IncomingMessage): Promise<UpgradeOk | { status: number }> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (url.pathname !== '/ws') return { status: 404 };
  // A browser always sends Origin; refuse other sites (cross-site WebSocket hijacking).
  const origin = req.headers.origin;
  if (origin && origin !== config.webOrigin && origin !== 'http://' + req.headers.host && origin !== 'https://' + req.headers.host) return { status: 403 };
  const user = await sessionFromCookieHeader(req.headers.cookie);
  if (!user) return { status: 401 };
  const ws = url.searchParams.get('workspace') ?? '';
  if (!roleIn(user, ws)) return { status: 403 };
  const a = url.searchParams.get('after');
  const after = a !== null && /^\d+$/.test(a) ? Number(a) : null;
  return { ws, after };
}

function refuse(socket: Duplex, status: number) {
  const text = { 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found' }[status] ?? 'Error';
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

async function onOpen(sock: WebSocket, ws: string, after: number | null) {
  // Without ?after the client wants live changes only: start at the current seq.
  const last = after ?? (await currentSeq(ws));
  const c: Conn = { sock, ws, last, busy: false, again: false, alive: true };
  conns.add(c);
  sock.on('pong', () => (c.alive = true));
  sock.on('close', () => conns.delete(c));
  sock.on('error', () => conns.delete(c));
  sock.on('message', () => undefined); // clients do not send us anything we act on
  sock.send(JSON.stringify({ type: 'hello', workspace: ws, after: last }));
  pump(c);
}

async function currentSeq(ws: string): Promise<number> {
  const c = await collections();
  const counter = await c.counters.findOne({ _id: 'events:' + ws });
  return counter?.seq ?? 0;
}

// Send every stored event after c.last, in seq order, without gaps. If a seq
// is missing (another copy took the number but has not written the row yet),
// wait for it; if it is still missing after GAP_WAIT_MS it was lost (that copy
// died in between) and we move on.
function pump(c: Conn): void {
  if (c.busy) {
    c.again = true;
    return;
  }
  c.busy = true;
  c.again = false;
  drain(c)
    .catch((e) => console.error('realtime: pump failed', e))
    .finally(() => {
      c.busy = false;
      if (c.again && conns.has(c)) pump(c);
    });
}

async function drain(c: Conn): Promise<void> {
  const col = (await collections()).events;
  for (;;) {
    if (c.sock.readyState !== WebSocket.OPEN) return;
    const batch = await col.find({ ws: c.ws, seq: { $gt: c.last } }).sort({ seq: 1 }).limit(200).toArray();
    if (!batch.length) return;
    for (const e of batch) {
      if (e.seq !== c.last + 1 && Date.now() - e.at.getTime() < GAP_WAIT_MS) {
        setTimeout(() => pump(c), 200); // give the missing one a moment
        return;
      }
      c.sock.send(JSON.stringify(e.frame));
      c.last = e.seq;
    }
    if (batch.length < 200) return;
  }
}
