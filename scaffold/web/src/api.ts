// Thin typed client for the server API. Same origin (Vite proxies /api, /auth
// and /ws), so the session cookie goes along on its own.

export type Role = 'admin' | 'agent';
export interface Me {
  sub: string;
  name: string;
  email: string;
  workspaces: { id: string; role: Role }[];
}
export interface ConversationRow {
  contact: string;
  assignee: string | null;
  status: 'open' | 'closed';
  last_activity_at: string;
}
export type OutStatus = 'queued' | 'sent' | 'delivered' | 'failed';
export type Message =
  | { kind: 'inbound'; id: string; text: string; at: string }
  | { kind: 'outbound'; id: string; client_ref: string; text: string; at: string; status: OutStatus; author: string; local?: 'sending' | 'retrying' | 'error' };
export interface Thread {
  contact: string;
  assignee: string | null;
  status: 'open' | 'closed';
  messages: Message[];
}

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new HttpError(res.status, (data as { error?: string }).error ?? res.statusText);
  return data as T;
}

const q = (ws: string) => '?workspace=' + encodeURIComponent(ws);
const c = (contact: string) => '/api/conversations/' + encodeURIComponent(contact);

export const api = {
  me: () => call<Me>('GET', '/api/me'),
  logout: () => fetch('/auth/logout', { method: 'POST', credentials: 'same-origin' }),
  conversations: (ws: string, status: string, cursor: string | null, limit: number) =>
    call<{ items: ConversationRow[]; next_cursor: string | null }>(
      'GET',
      '/api/conversations' + q(ws) + '&limit=' + limit + (status ? '&status=' + status : '') + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''),
    ),
  thread: (ws: string, contact: string) => call<Thread>('GET', c(contact) + q(ws)),
  reply: (ws: string, contact: string, text: string, client_ref: string) => call<{ client_ref: string; status: OutStatus }>('POST', c(contact) + '/reply', { workspace: ws, text, client_ref }),
  claim: (ws: string, contact: string) => call('POST', c(contact) + '/claim', { workspace: ws }),
  unclaim: (ws: string, contact: string) => call('POST', c(contact) + '/unclaim', { workspace: ws }),
  close: (ws: string, contact: string) => call('POST', c(contact) + '/close', { workspace: ws }),
  reopen: (ws: string, contact: string) => call('POST', c(contact) + '/reopen', { workspace: ws }),
};
