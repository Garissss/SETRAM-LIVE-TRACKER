// Flux temps réel : WebSocket avec reconnexion, repli automatique sur polling REST.
import { useEffect, useRef, useState } from 'react';
import { api, getToken, routesParam, type LivePayload } from './api';

export type LiveMode = 'connecting' | 'ws' | 'poll' | 'offline';

export function useLive(routes: string[] | null) {
  const [payload, setPayload] = useState<LivePayload | null>(null);
  const [mode, setMode] = useState<LiveMode>('connecting');
  const routesRef = useRef(routes);
  routesRef.current = routes;
  const wsRef = useRef<WebSocket | null>(null);

  useEffect(() => {
    let closed = false;
    let failures = 0;
    let retryTimer: number | undefined;
    let pollTimer: number | undefined;

    const poll = async () => {
      window.clearTimeout(pollTimer);
      try {
        const data = await api<LivePayload>('/api/vehicles', { routes: routesParam(routesRef.current) });
        if (closed) return;
        setPayload(data);
        setMode((m) => (m === 'ws' ? m : 'poll'));
      } catch {
        if (!closed) setMode(navigator.onLine ? 'poll' : 'offline');
      }
      if (!closed && wsRef.current?.readyState !== WebSocket.OPEN) pollTimer = window.setTimeout(poll, 15000);
    };

    const connect = () => {
      if (closed) return;
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      const url = new URL(`${proto}://${location.host}/ws/live`);
      const r = routesParam(routesRef.current);
      if (r) url.searchParams.set('routes', r);
      const token = getToken();
      if (token) url.searchParams.set('token', token);
      const ws = new WebSocket(url);
      wsRef.current = ws;
      ws.onopen = () => {
        failures = 0;
        setMode('ws');
        window.clearTimeout(pollTimer);
      };
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === 'vehicles') setPayload(msg as LivePayload);
        } catch {
          /* message ignoré */
        }
      };
      ws.onclose = () => {
        if (closed) return;
        failures += 1;
        setMode(navigator.onLine ? 'poll' : 'offline');
        poll(); // continuité de service immédiate
        const delay = Math.min(30000, 1000 * 2 ** Math.min(failures, 5));
        retryTimer = window.setTimeout(connect, delay);
      };
    };

    connect();
    const onOnline = () => {
      if (wsRef.current?.readyState !== WebSocket.OPEN) {
        window.clearTimeout(retryTimer);
        connect();
      }
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible' && wsRef.current?.readyState !== WebSocket.OPEN) onOnline();
    };
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      closed = true;
      window.clearTimeout(retryTimer);
      window.clearTimeout(pollTimer);
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisible);
      wsRef.current?.close();
    };
  }, []);

  // Changement de filtre sans reconnexion
  const key = routes ? [...routes].sort().join(',') : '*';
  useEffect(() => {
    const ws = wsRef.current;
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ routes: routesRef.current }));
    else api<LivePayload>('/api/vehicles', { routes: routesParam(routesRef.current) }).then(setPayload).catch(() => {});
  }, [key]);

  return { payload, mode };
}

/** Horloge qui se met à jour toutes les `ms` millisecondes (secondes Unix). */
export function useNow(ms = 1000): number {
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now() / 1000), ms);
    return () => window.clearInterval(id);
  }, [ms]);
  return now;
}

/** Requête périodique simple (départs, correspondances…). */
export function usePolling<T>(fn: (() => Promise<T>) | null, deps: unknown[], intervalMs = 15000) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    if (!fn) {
      setData(null);
      return;
    }
    let cancelled = false;
    let timer: number | undefined;
    const run = async () => {
      setLoading(true);
      try {
        const d = await fn();
        if (!cancelled) {
          setData(d);
          setError(null);
        }
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (!cancelled) {
          setLoading(false);
          timer = window.setTimeout(run, intervalMs);
        }
      }
    };
    setData(null);
    run();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return { data, error, loading };
}
