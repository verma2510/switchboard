# Decisions

## What I built

The product (login, webhook intake, inbox, claim, close/reopen, reply with
status, live updates, React UI), then made it survive. The core ideas:

- **Store first, then acknowledge.** A webhook gets 2xx only once MongoDB has
  it; a reply gets 202 only once it is in the outbox. Anything not yet stored
  is retried by its sender (Pigeon or the browser), so a crash loses nothing.
- **Idempotency keys everywhere.** Inbound rows are keyed by Pigeon's
  `message_id`, replies by `client_ref`, and every send to Pigeon carries
  `Idempotency-Key: client_ref`. Retries and duplicates hit the same row.
- **Leases, not locks.** Any copy's worker leases a due reply for 10 s. If
  that copy dies, the lease runs out and another copy sends it.
- **Shared state lives in MongoDB and Redis**: sessions, login state, the rate
  limit, `Retry-After` and the event `seq`. No copy holds anything another
  copy needs.

## What I cut, and why

Encrypted notes, Elasticsearch search and billing. The brief says to put
surviving failures ahead of features, so these come last. Also cut: contact
names, paging inside one thread (the newest 500 messages are shown), and a
dead-letter view for replies that keep failing.

## Assumptions where the brief is silent

- Anyone in the workspace may reply to a conversation, even one another agent
  has claimed; the UI shows who holds it. Claiming means "I'm on it", not a
  lock on replying.
- A new inbound message reopens a closed conversation.
- The holder can release a conversation; an admin can release anyone's.
- `/__grader/reset` keeps login sessions and the `seq` counters, so `seq`
  never goes backwards, even across a reset.
- Workspaces and roles are read from the `id_token` at login and kept for the
  session (8 h). A role change at the IdP applies from the next login.

## What I know is still wrong

- **No multi-document transactions** (compose runs a standalone MongoDB). A
  message and its event are separate writes. The webhook marks a message
  `evented` only after its event is written, so a crash in between replays the
  event on Pigeon's retry. A WebSocket frame can therefore arrive twice
  (the UI is not hurt by that), but never zero times.
- **A `seq` can be skipped.** If a copy dies between taking a seq number and
  writing its event, sockets wait 1.5 s for the gap and then move on. A write
  that is merely slower than 1.5 s would also be skipped on a live socket. The
  data is not lost (the UI reloads on the next frame), but that frame is.
- **Replies retry forever** on 5xx and timeouts, every 5 s at most. There is no
  limit, no alert and no way for an agent to cancel one.
- **Rate limit is conservative**: a bucket of 4 refilling 3.5/s, against
  Pigeon's 8 and 4/s, to absorb clock skew. That leaves some throughput unused.
- **CSRF** relies on `SameSite=Lax` cookies plus JSON-only bodies. There is
  no CSRF token.
- **The `events` collection grows without bound** (it needs a TTL index or
  trimming).
- **The local check on Windows.** `harness/check.js` kills instances with
  `process.kill(-pid)`, which does not work on Windows, so a local
  `npm run check:full` cannot really kill the server in levels 2 and 3.
  I ran a copy that kills the Windows way (taskkill plus the port owner) and
  got 75/75 on levels 1, 2, 3 and 5. The committed `CHECK_REPORT.json` comes
  from the unmodified harness.
