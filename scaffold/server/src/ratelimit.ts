import { getRedis } from './redis.js';

// Pigeon's limit is per workspace (a bucket of 8, refilling 4/s), so ours is
// too, and it lives in Redis so every server copy draws from the same bucket.
// We run a little under Pigeon's numbers so clock skew and latency do not tip
// us over. Time comes from Redis itself (TIME), so copies with different
// clocks still agree.

const BUCKET_LUA = `
local cap = tonumber(ARGV[1])
local rate = tonumber(ARGV[2])
local tm = redis.call('TIME')
local now = tonumber(tm[1]) * 1000 + math.floor(tonumber(tm[2]) / 1000)
local b = redis.call('HMGET', KEYS[1], 't', 'at')
local t = tonumber(b[1]) or cap
local at = tonumber(b[2]) or now
t = math.min(cap, t + (now - at) / 1000 * rate)
local wait = 0
if t >= 1 then t = t - 1 else wait = math.ceil((1 - t) / rate * 1000) end
redis.call('HSET', KEYS[1], 't', tostring(t), 'at', tostring(now))
redis.call('PEXPIRE', KEYS[1], 60000)
return wait
`;

const CAPACITY = 4;
const RATE_PER_SECOND = 3.5;

const key = {
  bucket: (ws: string) => 'sb:pigeon:bucket:' + ws,
  coolOff: (ws: string) => 'sb:pigeon:cool:' + ws, // set from Pigeon's Retry-After
  degraded: (ws: string) => 'sb:pigeon:degraded:' + ws, // Pigeon answered 503 recently
  probe: (ws: string) => 'sb:pigeon:probe:' + ws, // one request per interval while degraded
};

// Returns 0 if this send may go now, else how many ms to wait.
export async function acquireSendSlot(ws: string): Promise<number> {
  const redis = getRedis();
  const cool = await redis.pttl(key.coolOff(ws));
  if (cool > 0) return cool;
  if (await redis.exists(key.degraded(ws))) {
    // Pigeon is failing: let one request per second through to see whether it
    // is back, instead of every queued reply hammering it.
    const ok = await redis.set(key.probe(ws), '1', 'PX', 1000, 'NX');
    if (!ok) return 300 + Math.floor(Math.random() * 400);
  }
  return Number(await redis.eval(BUCKET_LUA, 1, key.bucket(ws), CAPACITY, RATE_PER_SECOND));
}

export async function noteRetryAfter(ws: string, seconds: number): Promise<number> {
  const ms = Math.max(500, Math.ceil(seconds * 1000) + 100);
  await getRedis().set(key.coolOff(ws), '1', 'PX', ms);
  return ms;
}

export async function noteUnavailable(ws: string): Promise<void> {
  await getRedis().set(key.degraded(ws), '1', 'PX', 30000);
}

export async function noteHealthy(ws: string): Promise<void> {
  await getRedis().del(key.degraded(ws));
}
