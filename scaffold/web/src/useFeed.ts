import { useEffect, useRef, useState } from 'react';

// Live change feed for one workspace.
//
// Remembers the last seq it saw and reconnects with ?after=<seq>, so frames
// sent while the connection was down are replayed by the server: a dropped
// connection misses nothing. Reconnects back off from 0.5 s to 10 s.

export interface Frame {
  seq: number;
  type: string;
  contact?: string;
  [k: string]: unknown;
}
export type FeedState = 'connecting' | 'live' | 'offline';

export function useFeed(workspace: string | null, onFrame: (f: Frame) => void, onReconnect: () => void): FeedState {
  const [state, setState] = useState<FeedState>('connecting');
  const frameRef = useRef(onFrame);
  const reconnectRef = useRef(onReconnect);
  frameRef.current = onFrame;
  reconnectRef.current = onReconnect;

  useEffect(() => {
    if (!workspace) return;
    let last: number | null = null; // per workspace; reset when it changes
    let sock: WebSocket | null = null;
    let timer: number | undefined;
    let attempt = 0;
    let stopped = false;

    const connect = () => {
      setState('connecting');
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const url = `${proto}//${location.host}/ws?workspace=${encodeURIComponent(workspace)}` + (last !== null ? `&after=${last}` : '');
      sock = new WebSocket(url);
      sock.onopen = () => {
        if (attempt > 0) reconnectRef.current(); // state may have moved while we were away
        attempt = 0;
        setState('live');
      };
      sock.onmessage = (m) => {
        let f: Frame;
        try {
          f = JSON.parse(m.data);
        } catch {
          return;
        }
        if (f.type === 'hello' && last === null && typeof f.after === 'number') last = f.after;
        if (typeof f.seq !== 'number') return;
        if (last !== null && f.seq <= last) return; // already seen
        last = f.seq;
        frameRef.current(f);
      };
      sock.onclose = () => {
        if (stopped) return;
        setState('offline');
        attempt++;
        timer = window.setTimeout(connect, Math.min(10_000, 500 * 2 ** Math.min(attempt, 5)));
      };
    };
    connect();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      sock?.close();
    };
  }, [workspace]);

  return state;
}
