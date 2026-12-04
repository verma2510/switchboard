import { useCallback, useEffect, useState } from 'react';
import { api, type ConversationRow } from './api';

const PAGE = 25;

// Conversation list, newest activity first. `version` changes whenever the
// live feed reports something; we then reload the rows already on screen.
export function Inbox(props: { workspace: string; me: string; selected: string | null; onSelect: (c: string) => void; version: number }) {
  const { workspace, version } = props;
  const [filter, setFilter] = useState<'open' | 'closed' | ''>('open');
  const [rows, setRows] = useState<ConversationRow[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [shown, setShown] = useState(PAGE);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await api.conversations(workspace, filter, null, Math.min(100, shown));
      setRows(r.items);
      setCursor(r.next_cursor);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [workspace, filter, shown]);

  // Debounced: a burst of 30 messages is one reload, not 30.
  useEffect(() => {
    const t = setTimeout(load, version === 0 ? 0 : 250);
    return () => clearTimeout(t);
  }, [load, version]);

  const more = async () => {
    if (!cursor) return;
    const r = await api.conversations(workspace, filter, cursor, PAGE);
    setRows((old) => [...old, ...r.items.filter((n) => !old.some((o) => o.contact === n.contact))]);
    setCursor(r.next_cursor);
    setShown((s) => s + PAGE);
  };

  return (
    <aside className="inbox">
      <div className="filters" role="tablist">
        {(['open', 'closed', ''] as const).map((f) => (
          <button key={f || 'all'} role="tab" aria-selected={filter === f} className={filter === f ? 'on' : ''} onClick={() => (setFilter(f), setShown(PAGE))}>
            {f || 'all'}
          </button>
        ))}
      </div>
      {error && <p className="error">Could not load: {error}</p>}
      {!error && rows.length === 0 && <p className="empty">No {filter} conversations yet.</p>}
      <ul>
        {rows.map((r) => (
          <li key={r.contact}>
            <button className={'row' + (props.selected === r.contact ? ' selected' : '')} onClick={() => props.onSelect(r.contact)}>
              <span className="contact">{r.contact}</span>
              <span className="when">{timeAgo(r.last_activity_at)}</span>
              <span className="meta">
                {r.status === 'closed' && <span className="tag">closed</span>}
                {r.assignee ? <span className={'tag' + (r.assignee === props.me ? ' mine' : '')}>{r.assignee === props.me ? 'you' : r.assignee}</span> : <span className="tag free">unassigned</span>}
              </span>
            </button>
          </li>
        ))}
      </ul>
      {cursor && (
        <button className="more" onClick={more}>
          Load more
        </button>
      )}
    </aside>
  );
}

function timeAgo(iso: string): string {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return 'now';
  if (s < 3600) return Math.floor(s / 60) + 'm';
  if (s < 86400) return Math.floor(s / 3600) + 'h';
  return new Date(iso).toLocaleDateString();
}
