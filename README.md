# Switchboard

A shared team inbox. Customers write to a business through Pigeon (a simulated
messaging provider); support agents sign in, see conversations arrive live,
claim them, reply and see each reply's delivery status. Several workspaces
share one deployment and never see each other's data.

Express + TypeScript server, React (Vite) app, MongoDB, Redis.

## Run it from a clean clone

Needs Node 22 and Docker.

```
npm run up                 # MongoDB, Redis, Pigeon, the mock IdP (Docker)
npm run doctor             # checks every port
npm run scaffold:install   # installs server and web dependencies

npm run scaffold:server    # API on http://localhost:4000
npm run scaffold:web       # app on http://localhost:5173  -> open this and sign in
```

All settings come from the environment, with the defaults in `.env.example`
(copy it to `.env` to change any). The server listens on `PORT`.

## Tests and checks

```
npm --prefix scaffold/server test   # unit + integration tests (needs MongoDB and Redis)
npm run check                       # level 1 of the automatic check (stop your dev server first)
npm run check:full                  # levels 1, 2, 3 and 5; writes CHECK_REPORT.json
```

## How it works

```
Pigeon --webhook--> /webhooks/pigeon --store--> MongoDB --event (seq)--> Redis pub/sub --> every copy --> WebSocket
agent reply --> /api/.../reply --store (outbox)--> 202 ... worker (any copy) --> Pigeon /v1/messages
```

| File (`scaffold/server/src`) | What it does |
| --- | --- |
| `webhook.ts`, `pigeon-signature.ts` | Verifies the signature and age, stores the event idempotently, answers 2xx only once stored |
| `outbox.ts`, `ratelimit.ts` | Stored replies sent by a leased worker with `Idempotency-Key`; per-workspace rate limit and `Retry-After` shared in Redis |
| `conversations.ts` | Atomic claim, release, close/reopen |
| `events.ts`, `realtime.ts` | Change feed with a per-workspace `seq`; WebSocket with `?after=` replay |
| `auth.ts`, `api.ts` | OIDC login with PKCE, Redis sessions, the UI's API with tenant checks |
| `grader.ts` | The check endpoints, calling the same functions as the UI |

Design decisions and known problems: [DECISIONS.md](DECISIONS.md).
