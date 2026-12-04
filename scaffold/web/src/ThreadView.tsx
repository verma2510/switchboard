import { useCallback, useEffect, useRef, useState } from 'react';
import { api, HttpError, type Message, type Thread } from './api';

type Outbound = Extract<Message, { kind: 'outbound' }>;

// One conversation: messages oldest first, assignment, close/reopen, reply.
export function ThreadView(props: { workspace: string; contact: string; me: string; isAdmin: boolean; version: number }) {
  const { workspace, contact, version } = props;
  const [thread, setThread] = useState<Thread | null>(null);
  const [pending, setPending] = useState<Outbound[]>([]); // typed here, not yet confirmed by the server
  const [text, setText] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const bottom = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    try {
      setThread(await api.thread(workspace, contact));
    } catch (e) {
      if (e instanceof HttpError && e.status === 404) setThread({ contact, assignee: null, status: 'open', messages: [] });
      else setNotice('Could not load the conversation: ' + (e as Error).message);
    }
  }, [workspace, contact]);

  useEffect(() => {
    setThread(null);
    setPending([]);
    setNotice(null);
  }, [workspace, contact]);

  useEffect(() => {
    const t = setTimeout(load, version === 0 ? 0 : 150);
    return () => clearTimeout(t);
  }, [load, version]);

  const messages = merge(thread?.messages ?? [], pending);
  useEffect(() => bottom.current?.scrollIntoView({ block: 'end' }), [messages.length]);

  // The client_ref is made once per message and reused on every retry, so a
  // flaky network can make us ask twice but the customer gets it once.
  const send = async () => {
    const body = text.trim();
    if (!body) return;
    const ref = crypto.randomUUID();
    const local: Outbound = { kind: 'outbound', id: ref, client_ref: ref, text: body, at: new Date().toISOString(), status: 'queued', author: props.me, local: 'sending' };
    setPending((p) => [...p, local]);
    setText('');
    const mark = (state: Outbound['local']) => setPending((p) => p.map((m) => (m.client_ref === ref ? { ...m, local: state } : m)));
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await api.reply(workspace, contact, body, ref);
        mark(undefined);
        load();
        return;
      } catch (e) {
        if (e instanceof HttpError && e.status >= 400 && e.status < 500) break; // will not get better
        mark('retrying');
        await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
      }
    }
    mark('error');
  };

  const act = async (fn: () => Promise<unknown>, conflict: string) => {
    try {
      await fn();
      setNotice(null);
    } catch (e) {
      setNotice(e instanceof HttpError && e.status === 409 ? conflict : (e as Error).message);
    }
    load();
  };

  if (!thread) return <section className="thread loading">Loading…</section>;
  const mine = thread.assignee === props.me;
  const held = thread.assignee && !mine;

  return (
    <section className="thread">
      <header>
        <div>
          <h2>{contact}</h2>
          <p className="sub">
            {thread.status === 'closed' ? 'Closed · ' : ''}
            {mine ? 'Assigned to you' : held ? 'Assigned to ' + thread.assignee : 'Unassigned'}
          </p>
        </div>
        <div className="actions">
          {!thread.assignee && <button onClick={() => act(() => api.claim(workspace, contact), 'Someone else claimed it first.')}>Claim</button>}
          {(mine || (held && props.isAdmin)) && <button onClick={() => act(() => api.unclaim(workspace, contact), 'Not yours to release.')}>Release</button>}
          {thread.status === 'open' ? (
            <button onClick={() => act(() => api.close(workspace, contact), '')}>Close</button>
          ) : (
            <button onClick={() => act(() => api.reopen(workspace, contact), '')}>Reopen</button>
          )}
        </div>
      </header>
      {notice && <p className="notice">{notice}</p>}
      <ol className="messages">
        {messages.map((m) => (
          <li key={m.kind + m.id} className={m.kind}>
            <div className="bubble">{m.text}</div>
            <div className="foot">
              {new Date(m.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
              {m.kind === 'outbound' && <StatusBadge m={m} />}
            </div>
          </li>
        ))}
        <div ref={bottom} />
      </ol>
      <form
        className="composer"
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        <textarea
          value={text}
          placeholder={held ? `Assigned to ${thread.assignee}. You can still reply.` : 'Write a reply…'}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              send();
            }
          }}
          maxLength={4096}
          rows={2}
        />
        <button type="submit" disabled={!text.trim()}>
          Send
        </button>
      </form>
    </section>
  );
}

function StatusBadge({ m }: { m: Outbound }) {
  const label = m.local === 'sending' ? 'sending…' : m.local === 'retrying' ? 'retrying…' : m.local === 'error' ? 'not sent' : m.status;
  return <span className={'status ' + (m.local === 'error' ? 'failed' : m.local ? 'queued' : m.status)}>{label}</span>;
}

// Server rows win; local rows stay until the server has them.
function merge(server: Message[], pending: Outbound[]): Message[] {
  const known = new Set(server.filter((m) => m.kind === 'outbound').map((m) => (m as Outbound).client_ref));
  return [...server, ...pending.filter((p) => !known.has(p.client_ref))];
}
