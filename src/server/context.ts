import { EventEmitter } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { DB, afterCommit, get, run } from './db.ts';
import { fromRealDate } from './time.ts';

/** Who is acting. `party` is the booking party type from the design. */
export type Party = 'app' | 'clerk' | 'hub' | 'patient' | 'other_system' | 'manager' | 'radiologist';
export interface Actor {
  id: string;
  name: string;
  party: Party;
  siteId?: string | null;
}

export const SYSTEM: Actor = { id: 'system', name: 'Smart Schedule', party: 'app' };

export interface Ctx {
  db: DB;
  bus: EventEmitter;
  now(): number;
}

/**
 * Clock. In demo mode (default) time is virtual and stored in the database, so the
 * demo can be fast-forwarded. Set CLOCK=system to use the real time in APP_TIMEZONE.
 */
export function makeCtx(db: DB, mode = process.env.CLOCK || 'virtual'): Ctx {
  const bus = new EventEmitter();
  bus.setMaxListeners(200);
  return {
    db,
    bus,
    now() {
      if (mode === 'system') return fromRealDate(new Date());
      const row = get<{ value: string }>(db, `SELECT value FROM meta WHERE key='clock'`);
      return row ? Number(row.value) : fromRealDate(new Date());
    },
  };
}

export function setClock(ctx: Ctx, t: number) {
  run(ctx.db, `INSERT INTO meta(key,value) VALUES('clock',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, String(t));
}

export function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

/** Append-only, hash-chained audit trail (FR-95). */
export function audit(ctx: Ctx, actor: Actor, action: string, entity: string, entityId: string | null, detail: unknown = {}) {
  const prev = get<{ hash: string }>(ctx.db, `SELECT hash FROM audit ORDER BY seq DESC LIMIT 1`)?.hash ?? 'genesis';
  const at = ctx.now();
  const d = JSON.stringify(detail ?? {});
  const hash = createHash('sha256').update(`${prev}|${at}|${actor.id}|${action}|${entity}|${entityId}|${d}`).digest('hex');
  run(ctx.db, `INSERT INTO audit(at,actor,action,entity,entity_id,detail,prev_hash,hash) VALUES(?,?,?,?,?,?,?,?)`,
    at, actor.id, action, entity, entityId, d, prev, hash);
}

export interface AppEvent {
  seq?: number;
  id: string;
  type: string;
  siteId: string | null;
  entity: string;
  entityId: string;
  hub: boolean;
  payload: Record<string, unknown>;
  actor: string;
  reason?: string | null;
  at: number;
}

/**
 * Publish a change event to every subscribed party (BR-08, FR-71). Events are stored
 * first and emitted on the bus; the API streams them over server-sent events.
 */
export function publish(ctx: Ctx, actor: Actor, type: string, entity: string, entityId: string,
  payload: Record<string, unknown>, opts: { siteId?: string | null; hub?: boolean; reason?: string | null } = {}) {
  const ev: AppEvent = {
    id: newId('ev'), type, siteId: opts.siteId ?? null, entity, entityId, hub: !!opts.hub,
    payload, actor: `${actor.party}:${actor.id}`, reason: opts.reason ?? null, at: ctx.now(),
  };
  const r = run(ctx.db, `INSERT INTO events(id,type,site_id,entity,entity_id,hub,payload,actor,reason,at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
    ev.id, ev.type, ev.siteId, ev.entity, ev.entityId, ev.hub ? 1 : 0, JSON.stringify(payload), ev.actor, ev.reason ?? null, ev.at);
  ev.seq = Number(r.lastInsertRowid);
  // Emit after the surrounding transaction commits so subscribers never see rolled-back changes.
  afterCommit(ctx.db, () => ctx.bus.emit('event', ev));
  return ev;
}

export class AppError extends Error {
  constructor(public status: number, public code: string, message: string, public detail?: unknown) {
    super(message);
  }
}
