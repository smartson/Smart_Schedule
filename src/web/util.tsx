import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { api } from './api';

// Times from the server are wall-clock milliseconds: read them with UTC fields.
export const fmt = (t?: number | null, withDay = true) => t == null ? '' :
  new Date(t).toLocaleString('en-CA', { timeZone: 'UTC', ...(withDay ? { weekday: 'short', month: 'short', day: 'numeric' } : {}), hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
export const fmtDate = (t?: number | null) => t == null ? '' : new Date(t).toLocaleDateString('en-CA', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });
export const fmtTime = (t: number) => new Date(t).toISOString().slice(11, 16);
export const toInput = (t: number) => new Date(t).toISOString().slice(0, 16);
export const DAY = 86_400_000;
export const dayStart = (t: number) => Math.floor(t / DAY) * DAY;

export function Priority({ p }: { p?: number | null }) {
  if (!p) return <span className="badge">untriaged</span>;
  return <span className={`badge p${p}`}>P{p}</span>;
}
export function Risk({ r }: { r: string }) {
  const label = r === 'past' ? 'past target' : r === 'high' ? 'at risk' : 'on track';
  return <span className={`badge ${r}`}>{label}</span>;
}
export function Source({ s }: { s: string }) {
  return s === 'hub' ? <span className="badge hub">hub</span> : <span className="badge">{s}</span>;
}

export interface AppState {
  me: any | null;
  now: number;
  siteId: string;
  setSiteId(s: string): void;
  sites: any[];
  refreshKey: number;
  refresh(): void;
  toast(msg: string, err?: boolean): void;
}
export const AppCtx = createContext<AppState>(null as any);
export const useApp = () => useContext(AppCtx);

/** Load data and reload whenever the app refreshes (after actions and live events). */
export function useLoad<T>(fn: () => Promise<T>, deps: unknown[] = []) {
  const { refreshKey, toast } = useApp();
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  const load = useCallback(() => {
    setLoading(true);
    fn().then(setData).catch(e => toast(e.message, true)).finally(() => setLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  useEffect(() => { load(); }, [load, refreshKey]);
  return { data, loading, reload: load, setData };
}

/** Run an action, show the outcome, refresh views. */
export function useAction() {
  const { toast, refresh } = useApp();
  const [busy, setBusy] = useState(false);
  const run = async <T,>(fn: () => Promise<T>, ok?: string | ((r: T) => string)) => {
    setBusy(true);
    try {
      const r = await fn();
      if (ok) toast(typeof ok === 'function' ? ok(r) : ok);
      refresh();
      return r;
    } catch (e: any) {
      toast(e.message, true);
      return undefined;
    } finally { setBusy(false); }
  };
  return { busy, run };
}

export const Empty = ({ children }: { children: React.ReactNode }) => <div className="empty">{children}</div>;
export { api };
