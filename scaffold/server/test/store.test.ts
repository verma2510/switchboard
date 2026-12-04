// Integration tests against the real MongoDB and Redis from docker compose,
// in a separate database. These are the paths where a race would hurt.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

process.env.MONGO_URL = (process.env.MONGO_URL ?? 'mongodb://localhost:27017/switchboard').replace(/\/[^/]*$/, '/switchboard_test');

const { collections, ensureIndexes } = await import('../src/store.js');
const { claim } = await import('../src/conversations.js');
const { enqueueReply } = await import('../src/outbox.js');
const { storeInbound, applyStatus } = await import('../src/webhook.js');
const { getDb } = await import('../src/db.js');
const { getRedis } = await import('../src/redis.js');

before(async () => {
  await (await getDb()).dropDatabase();
  await ensureIndexes();
});
after(async () => {
  await (await getDb()).dropDatabase();
  getRedis().disconnect();
  process.exit(0); // the mongo client keeps the loop alive
});

test('claim: six agents at the same instant, exactly one wins', async () => {
  const results = await Promise.all(Array.from({ length: 6 }, (_, i) => claim('ws_acme', '+10000000001', 'agent_' + i)));
  assert.equal(results.filter((r) => r === 'ok').length, 1);
  const c = await collections();
  const conv = await c.conversations.findOne({ _id: 'ws_acme:+10000000001' });
  const winner = 'agent_' + results.indexOf('ok');
  assert.equal(conv?.assignee, winner);
  assert.equal(await claim('ws_acme', '+10000000001', winner), 'ok', 'the holder may claim again');
});

test('reply: the same client_ref at the same instant is one reply', async () => {
  const rs = await Promise.all(Array.from({ length: 5 }, () => enqueueReply('ws_acme', '+10000000002', 'hi', 'ref-same', 'u_ben')));
  assert.equal(rs.filter((r) => r.created).length, 1);
  const c = await collections();
  assert.equal(await c.outbound.countDocuments({ client_ref: 'ref-same' }), 1);
  assert.ok(await c.conversations.findOne({ _id: 'ws_acme:+10000000002' }), 'a reply to a new contact creates the conversation');
});

test('inbound: duplicates are stored once, order follows occurred_at not arrival', async () => {
  const t = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();
  // arrives out of order, with duplicates, some at the same instant
  await Promise.all([
    storeInbound('ws_acme', 'pmsg_c', '+10000000003', 'third', t(3)),
    storeInbound('ws_acme', 'pmsg_a', '+10000000003', 'first', t(1)),
    storeInbound('ws_acme', 'pmsg_c', '+10000000003', 'third', t(3)),
    storeInbound('ws_acme', 'pmsg_b', '+10000000003', 'second', t(2)),
    storeInbound('ws_acme', 'pmsg_a', '+10000000003', 'first', t(1)),
  ]);
  const c = await collections();
  const ids = (await c.inbound.find({ ws: 'ws_acme', contact: '+10000000003' }).sort({ occurred_at: 1, message_id: 1 }).toArray()).map((m) => m.message_id);
  assert.deepEqual(ids, ['pmsg_a', 'pmsg_b', 'pmsg_c']);
});

test('status: delivered before sent ends as delivered; unknown refs are ignored', async () => {
  await enqueueReply('ws_acme', '+10000000004', 'hello', 'ref-order', 'u_ben');
  await applyStatus('ws_acme', 'ref-order', 'delivered', 'pm_1');
  await applyStatus('ws_acme', 'ref-order', 'sent', 'pm_1');
  await applyStatus('ws_acme', 'ref-order', 'delivered', 'pm_1');
  await applyStatus('ws_acme', 'ref-never-sent', 'delivered', 'pm_2');
  const c = await collections();
  const row = await c.outbound.findOne({ _id: 'ws_acme:ref-order' });
  assert.equal(row?.status, 'delivered');
  assert.equal(row?.handed_off, true, 'a status proves Pigeon has it: never send again');
  assert.equal(await c.outbound.countDocuments({ client_ref: 'ref-never-sent' }), 0);
});

test('tenant isolation: the same contact in two workspaces is two conversations', async () => {
  await storeInbound('ws_acme', 'pmsg_x1', '+10000000005', 'acme', new Date().toISOString());
  await storeInbound('ws_globex', 'pmsg_x2', '+10000000005', 'globex', new Date().toISOString());
  await claim('ws_acme', '+10000000005', 'u_ben');
  const c = await collections();
  assert.equal((await c.conversations.findOne({ _id: 'ws_globex:+10000000005' }))?.assignee, null);
  assert.equal(await c.inbound.countDocuments({ ws: 'ws_globex', contact: '+10000000005' }), 1);
});
