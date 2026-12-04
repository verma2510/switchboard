import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { verifyPigeonSignature } from '../src/pigeon-signature.js';
import { isOutStatus, statusesBelow } from '../src/status.js';
import { backoff } from '../src/outbox.js';

const SECRET = 'whsec_test';
const sign = (body: string, t: number, secret = SECRET) => `t=${t},v1=${createHmac('sha256', secret).update(t + '.' + body).digest('hex')}`;
const now = 1_800_000_000;

test('signature: a genuine webhook is accepted', () => {
  const body = '{"id":"evt_1"}';
  assert.equal(verifyPigeonSignature(sign(body, now), Buffer.from(body), SECRET, now), 'ok');
});

test('signature: forged, tampered, missing and malformed are invalid', () => {
  const body = '{"id":"evt_1"}';
  assert.equal(verifyPigeonSignature(sign(body, now, 'wrong-secret'), Buffer.from(body), SECRET, now), 'invalid');
  assert.equal(verifyPigeonSignature(sign(body, now), Buffer.from(body + ' '), SECRET, now), 'invalid');
  assert.equal(verifyPigeonSignature(undefined, Buffer.from(body), SECRET, now), 'invalid');
  assert.equal(verifyPigeonSignature('garbage', Buffer.from(body), SECRET, now), 'invalid');
  assert.equal(verifyPigeonSignature(`t=${now},v1=zz`, Buffer.from(body), SECRET, now), 'invalid');
});

test('signature: the five-minute window, inclusive', () => {
  const body = '{}';
  assert.equal(verifyPigeonSignature(sign(body, now - 300), Buffer.from(body), SECRET, now), 'ok');
  assert.equal(verifyPigeonSignature(sign(body, now - 301), Buffer.from(body), SECRET, now), 'stale');
  assert.equal(verifyPigeonSignature(sign(body, now + 301), Buffer.from(body), SECRET, now), 'stale');
});

test('signature: the timestamp is covered by the MAC (cannot be refreshed by a replayer)', () => {
  const body = '{}';
  const old = sign(body, now - 3600);
  const refreshed = old.replace(`t=${now - 3600}`, `t=${now}`);
  assert.equal(verifyPigeonSignature(refreshed, Buffer.from(body), SECRET, now), 'invalid');
});

test('status: only moves forward', () => {
  assert.deepEqual(statusesBelow('queued'), []);
  assert.deepEqual(statusesBelow('sent'), ['queued']);
  assert.deepEqual(statusesBelow('delivered').sort(), ['queued', 'sent']);
  assert.deepEqual(statusesBelow('failed').sort(), ['queued', 'sent']);
  // delivered and failed are both final: neither replaces the other
  assert.ok(!statusesBelow('failed').includes('delivered'));
  assert.ok(!statusesBelow('delivered').includes('failed'));
});

test('status: unknown values are rejected', () => {
  assert.ok(isOutStatus('sent'));
  assert.ok(!isOutStatus('read'));
  assert.ok(!isOutStatus('constructor'));
  assert.ok(!isOutStatus(undefined));
});

test('backoff: grows, is capped, never zero', () => {
  for (let a = 1; a <= 20; a++) {
    const ms = backoff(a);
    assert.ok(ms >= 500 && ms <= 5250, `attempt ${a}: ${ms}`);
  }
  assert.ok(backoff(1) < 1000);
  assert.ok(backoff(10) >= 5000);
});
