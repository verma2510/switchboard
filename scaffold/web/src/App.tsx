import { useCallback, useEffect, useState } from 'react';
import { api, HttpError, type Me } from './api';
import { useFeed, type Frame } from './useFeed';
import { Inbox } from './Inbox';
import { ThreadView } from './ThreadView';
import './styles.css';

export function App() {
  const [me, setMe] = useState<Me | null | 'anon'>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .me()
      .then(setMe)
      .catch((e) => (e instanceof HttpError && e.status === 401 ? setMe('anon') : setError('Server not reachable. Is it running?')));
  }, []);

  if (error) return <Centered>{error}</Centered>;
  if (me === null) return <Centered>Loading…</Centered>;
  if (me === 'anon')
    return (
      <Centered>
        <h1>Switchboard</h1>
        <p>The shared inbox for your support team.</p>
        <a className="button" href="/auth/login">
          Sign in
        </a>
      </Centered>
    );
  if (me.workspaces.length === 0) return <Centered>You are signed in as {me.name}, but you are not a member of any workspace.</Centered>;
  return <Workspace me={me} />;
}

function Workspace({ me }: { me: Me }) {
  const [workspace, setWorkspace] = useState(me.workspaces[0].id);
  const [selected, setSelected] = useState<string | null>(null);
  const [listVersion, setListVersion] = useState(0);
  const [threadVersion, setThreadVersion] = useState(0);
  const role = me.workspaces.find((w) => w.id === workspace)?.role ?? 'agent';

  // Every frame means "something changed"; the views reload what they show.
  const onFrame = useCallback(
    (f: Frame) => {
      setListVersion((v) => v + 1);
      if (f.contact && f.contact === selected) setThreadVersion((v) => v + 1);
    },
    [selected],
  );
  const onReconnect = useCallback(() => {
    setListVersion((v) => v + 1);
    setThreadVersion((v) => v + 1);
  }, []);
  const feed = useFeed(workspace, onFrame, onReconnect);

  const logout = async () => {
    await api.logout();
    location.reload();
  };

  return (
    <div className="app">
      <nav className="top">
        <strong>Switchboard</strong>
        {me.workspaces.length > 1 ? (
          <select
            value={workspace}
            onChange={(e) => {
              setWorkspace(e.target.value);
              setSelected(null);
            }}
            aria-label="Workspace"
          >
            {me.workspaces.map((w) => (
              <option key={w.id} value={w.id}>
                {w.id}
              </option>
            ))}
          </select>
        ) : (
          <span className="ws">{workspace}</span>
        )}
        <span className={'feed ' + feed} title="Live updates">
          {feed === 'live' ? 'live' : feed === 'connecting' ? 'connecting…' : 'offline, reconnecting…'}
        </span>
        <span className="spacer" />
        <span className="who">
          {me.name} · {role}
        </span>
        <button className="link" onClick={logout}>
          Sign out
        </button>
      </nav>
      <main className="split">
        <Inbox key={workspace} workspace={workspace} me={me.sub} selected={selected} onSelect={setSelected} version={listVersion} />
        {selected ? (
          <ThreadView key={workspace + selected} workspace={workspace} contact={selected} me={me.sub} isAdmin={role === 'admin'} version={threadVersion} />
        ) : (
          <section className="thread empty">Pick a conversation.</section>
        )}
      </main>
    </div>
  );
}

function Centered({ children }: { children: React.ReactNode }) {
  return <div className="centered">{children}</div>;
}
