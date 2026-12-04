import { createHmac, timingSafeEqual } from 'node:crypto';

// Pigeon signs "<t>.<raw body>" with HMAC-SHA256 and sends
//   x-pigeon-signature: t=<unix seconds>,v1=<hex>
// Pure function, no I/O, so it is easy to test.

export const MAX_AGE_SECONDS = 5 * 60;

export type SignatureResult = 'ok' | 'invalid' | 'stale';

export function verifyPigeonSignature(header: string | undefined, rawBody: Buffer, secret: string, nowSeconds: number): SignatureResult {
  if (!header) return 'invalid';
  let t: number | undefined;
  const sigs: string[] = [];
  for (const part of header.split(',')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === 't' && /^\d+$/.test(v)) t = Number(v);
    else if (k === 'v1' && /^[0-9a-f]{64}$/i.test(v)) sigs.push(v.toLowerCase());
  }
  if (t === undefined || sigs.length === 0) return 'invalid';

  const expected = createHmac('sha256', secret).update(t + '.').update(rawBody).digest();
  const match = sigs.some((s) => timingSafeEqual(Buffer.from(s, 'hex'), expected));
  if (!match) return 'invalid';

  // Checked after the MAC, so a forger cannot learn anything from the answer.
  // Too far in the future is as suspicious as too old.
  if (Math.abs(nowSeconds - t) > MAX_AGE_SECONDS) return 'stale';
  return 'ok';
}
