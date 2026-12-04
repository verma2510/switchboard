import { Router, type Request, type RequestHandler } from 'express';
import { createHash, createPublicKey, randomBytes, verify as verifySig, type JsonWebKey } from 'node:crypto';
import { config } from './config.js';
import { getRedis } from './redis.js';
import { route } from './http-util.js';

// Login: OpenID Connect authorization code flow with PKCE (S256).
//
// Sessions live in Redis, not in process memory, so any server copy behind
// the load balancer can serve any request. The browser only holds an opaque
// random id in an HttpOnly cookie.

export type Role = 'admin' | 'agent';
export interface SessionUser {
  sub: string;
  name: string;
  email: string;
  workspaces: { id: string; role: Role }[];
}

const SESSION_COOKIE = 'sb_sid';
const STATE_COOKIE = 'sb_oauth';
const SESSION_TTL_S = 8 * 60 * 60;
const LOGIN_TTL_S = 10 * 60;
const secure = config.oidc.redirectUri.startsWith('https:');

const b64url = (b: Buffer) => b.toString('base64url');
const sessKey = (sid: string) => 'sb:sess:' + sid;
const loginKey = (state: string) => 'sb:oauth:' + state;

// ------------------------------------------------------------ IdP metadata
interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
}
let discovery: Promise<Discovery> | undefined;
function getDiscovery(): Promise<Discovery> {
  discovery ??= fetch(config.oidc.issuer + '/.well-known/openid-configuration', { signal: AbortSignal.timeout(5000) })
    .then((r) => {
      if (!r.ok) throw new Error('discovery ' + r.status);
      return r.json() as Promise<Discovery>;
    })
    .catch((e) => {
      discovery = undefined; // try again next time
      throw e;
    });
  return discovery;
}

let jwks: { at: number; keys: (JsonWebKey & { kid?: string })[] } | undefined;
async function getKey(kid: string | undefined): Promise<JsonWebKey | undefined> {
  const find = () => jwks?.keys.find((k) => !kid || k.kid === kid);
  // Refetch when the key is unknown (the IdP rotated) or the cache is old.
  if (!find() || Date.now() - (jwks?.at ?? 0) > 10 * 60_000) {
    const d = await getDiscovery();
    const r = await fetch(d.jwks_uri, { signal: AbortSignal.timeout(5000) });
    jwks = { at: Date.now(), keys: ((await r.json()) as { keys: JsonWebKey[] }).keys };
  }
  return find();
}

// Verifies an RS256 id_token: signature, issuer, audience, expiry and nonce.
async function verifyIdToken(token: string, nonce: string, issuer: string): Promise<Record<string, unknown>> {
  const [h, p, s] = token.split('.');
  if (!h || !p || !s) throw new Error('malformed id_token');
  const header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
  if (header.alg !== 'RS256') throw new Error('unexpected alg ' + header.alg);
  const jwk = await getKey(header.kid);
  if (!jwk) throw new Error('unknown signing key');
  const ok = verifySig('RSA-SHA256', Buffer.from(h + '.' + p), createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(s, 'base64url'));
  if (!ok) throw new Error('bad id_token signature');
  const claims = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
  const now = Math.floor(Date.now() / 1000);
  if (claims.iss !== issuer) throw new Error('wrong issuer');
  if (claims.aud !== config.oidc.clientId && !(Array.isArray(claims.aud) && claims.aud.includes(config.oidc.clientId))) throw new Error('wrong audience');
  if (typeof claims.exp !== 'number' || claims.exp < now - 60) throw new Error('id_token expired');
  if (claims.nonce !== nonce) throw new Error('nonce mismatch');
  return claims;
}

function parseWorkspaces(v: unknown): SessionUser['workspaces'] {
  if (!Array.isArray(v)) return [];
  return v
    .filter((w) => w && typeof w.id === 'string' && (w.role === 'admin' || w.role === 'agent'))
    .map((w) => ({ id: w.id as string, role: w.role as Role }));
}

// ------------------------------------------------------------------ cookies
export function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return undefined;
}

const cookieOpts = (maxAgeMs: number) => ({ httpOnly: true, sameSite: 'lax' as const, secure, path: '/', maxAge: maxAgeMs });

// ----------------------------------------------------------------- sessions
export async function sessionFromCookieHeader(header: string | undefined): Promise<SessionUser | null> {
  const sid = readCookie(header, SESSION_COOKIE);
  if (!sid || !/^[A-Za-z0-9_-]{20,100}$/.test(sid)) return null;
  const raw = await getRedis().get(sessKey(sid));
  return raw ? (JSON.parse(raw) as SessionUser) : null;
}

declare module 'express-serve-static-core' {
  interface Request {
    user?: SessionUser;
  }
}

export const requireSession: RequestHandler = (req, res, next) => {
  sessionFromCookieHeader(req.headers.cookie)
    .then((user) => {
      if (!user) return res.status(401).json({ error: 'not signed in' });
      req.user = user;
      next();
    })
    .catch(next);
};

export const roleIn = (user: SessionUser, ws: unknown): Role | null => user.workspaces.find((w) => w.id === ws)?.role ?? null;

// The workspace comes from ?workspace= or the JSON body. 403 if not a member.
export const requireMember: RequestHandler = (req, res, next) => {
  const ws = (req.query.workspace ?? req.body?.workspace) as unknown;
  if (typeof ws !== 'string' || !ws) return res.status(400).json({ error: 'workspace is required' });
  if (!roleIn(req.user!, ws)) return res.status(403).json({ error: 'not a member of this workspace' });
  next();
};

export const workspaceOf = (req: Request) => String(req.query.workspace ?? req.body?.workspace);

// ------------------------------------------------------------------- routes
export const authRouter = Router();

authRouter.get('/auth/login', route(async (_req, res) => {
  const d = await getDiscovery();
  const state = b64url(randomBytes(24));
  const nonce = b64url(randomBytes(24));
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  // In Redis, not memory: the callback may land on another server copy.
  await getRedis().set(loginKey(state), JSON.stringify({ verifier, nonce }), 'EX', LOGIN_TTL_S);
  // Binds the login to this browser, so nobody can finish their login in it (login CSRF).
  res.cookie(STATE_COOKIE, state, cookieOpts(LOGIN_TTL_S * 1000));
  const u = new URL(d.authorization_endpoint);
  u.search = new URLSearchParams({
    response_type: 'code',
    client_id: config.oidc.clientId,
    redirect_uri: config.oidc.redirectUri,
    scope: 'openid profile email',
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  }).toString();
  res.redirect(302, u.toString());
}));

authRouter.get('/auth/callback', route(async (req, res) => {
  const code = typeof req.query.code === 'string' ? req.query.code : '';
  const state = typeof req.query.state === 'string' ? req.query.state : '';
  if (!code || !state || readCookie(req.headers.cookie, STATE_COOKIE) !== state) return res.status(400).send('Login expired or was started in another browser. Please sign in again.');
  // GETDEL: a state can be used once.
  const pending = await getRedis().getdel(loginKey(state));
  if (!pending) return res.status(400).send('Login expired. Please sign in again.');
  const { verifier, nonce } = JSON.parse(pending) as { verifier: string; nonce: string };

  const d = await getDiscovery();
  const tr = await fetch(d.token_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: config.oidc.redirectUri,
      client_id: config.oidc.clientId,
      client_secret: config.oidc.clientSecret,
      code_verifier: verifier,
    }),
    signal: AbortSignal.timeout(5000),
  });
  if (!tr.ok) return res.status(401).send('Login failed at the identity provider.');
  const tokens = (await tr.json()) as { id_token?: string };
  let claims: Record<string, unknown>;
  try {
    claims = await verifyIdToken(String(tokens.id_token ?? ''), nonce, d.issuer);
  } catch (e) {
    console.warn('id_token rejected:', (e as Error).message);
    return res.status(401).send('Login failed.');
  }
  const user: SessionUser = {
    sub: String(claims.sub),
    name: String(claims.name ?? claims.sub),
    email: String(claims.email ?? ''),
    workspaces: parseWorkspaces(claims.workspaces),
  };
  // A fresh session id on every login (no session fixation).
  const old = readCookie(req.headers.cookie, SESSION_COOKIE);
  if (old) await getRedis().del(sessKey(old));
  const sid = b64url(randomBytes(32));
  await getRedis().set(sessKey(sid), JSON.stringify(user), 'EX', SESSION_TTL_S);
  res.clearCookie(STATE_COOKIE, { path: '/' });
  res.cookie(SESSION_COOKIE, sid, cookieOpts(SESSION_TTL_S * 1000));
  res.redirect(302, config.webOrigin + '/');
}));

authRouter.post('/auth/logout', route(async (req, res) => {
  const sid = readCookie(req.headers.cookie, SESSION_COOKIE);
  if (sid) await getRedis().del(sessKey(sid));
  res.clearCookie(SESSION_COOKIE, { path: '/' });
  res.status(204).end();
}));
