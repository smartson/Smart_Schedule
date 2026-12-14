import { useEffect, useState } from 'react';
import { api, post } from '../api';
import { DAY, Empty, Priority, dayStart, fmt, fmtDate, fmtTime, toInput, useAction, useApp, useLoad } from '../util';
import { RequestPanel } from './RequestPanel';

export function CalendarPage() {
  const { siteId, now } = useApp();
  const { data: resources } = useLoad<any[]>(() => api(`/resources?siteId=${siteId}`), [siteId]);
  const scanners = (resources ?? []).filter(r => r.type === 'scanner');
  const [resId, setResId] = useState('');
  const [day, setDay] = useState(0);
  const [sel, setSel] = useState<string | null>(null);
  useEffect(() => { if (scanners.length && !scanners.some(s => s.id === resId)) setResId(scanners[0].id); }, [resources]);
  useEffect(() => { if (now && !day) setDay(dayStart(now)); }, [now]);
  const { data } = useLoad<any>(() => resId && day ? api(`/calendar?resourceId=${resId}&from=${toInput(day)}&to=${toInput(day + DAY)}`) : Promise.resolve(null), [resId, day]);
  const slots: any[] = data?.slots ?? [];
  const counts = slots.reduce((a: any, s) => ({ ...a, [s.state]: (a[s.state] ?? 0) + 1 }), {});

  return (
    <div className="layout">
      <section className="card">
        <div className="row" style={{ marginBottom: 10 }}>
          <div className="grow">
            <h2>Shared calendar · {fmtDate(day)}</h2>
            <div className="muted">Every party books these slots with a hold, then a versioned commit (BR-04, BR-05). Calendar version {data?.version ?? '—'}.</div>
          </div>
          <label className="field">Scanner
            <select value={resId} onChange={e => setResId(e.target.value)}>
              {scanners.map(s => <option key={s.id} value={s.id}>{s.id} · {s.name}</option>)}
            </select>
          </label>
          <button onClick={() => setDay(d => d - DAY)} aria-label="Previous day">‹ Day</button>
          <button onClick={() => setDay(dayStart(now))}>Today</button>
          <button onClick={() => setDay(d => d + DAY)} aria-label="Next day">Day ›</button>
        </div>
        <div className="muted" style={{ marginBottom: 8 }}>
          {counts.free ?? 0} free · {counts.booked ?? 0} booked · {counts.held ?? 0} held · {counts.blocked ?? 0} blocked.
          Tags: <span className="alloc p12_reserve">P1/P2 reserve</span> <span className="alloc hub_reserve">hub reserve</span> <span className="alloc contrast_block">contrast block</span> (released tags show as open).
        </div>
        {!slots.length ? <Empty>No slots on this day.</Empty> : (
          <div className="cal scroll" role="list">
            {slots.map(s => (
              <div key={s.id} style={{ display: 'contents' }} role="listitem">
                <div className="t">{fmtTime(s.start)}</div>
                <div className={`s ${s.state}`} onClick={() => s.request_id && setSel(s.request_id)} style={{ cursor: s.request_id ? 'pointer' : 'default' }}>
                  <span style={{ minWidth: 52 }}>{s.state}</span>
                  {s.allocation !== 'open' && <span className={`alloc ${s.effective_allocation}`} title={`tagged ${s.allocation}`}>{s.effective_allocation === 'open' ? `${s.allocation.replace('_', ' ')} (released)` : s.allocation.replace('_', ' ')}</span>}
                  {s.request_id && <><Priority p={s.priority} /> <span>{s.display_name}</span> <span className="muted">{s.exam_code}{s.source === 'hub' ? ' · hub' : ''}</span></>}
                  {s.block_reason && <span className="muted">{s.block_reason}</span>}
                  <span className="muted mono" style={{ marginLeft: 'auto' }}>v{s.version}</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
      <aside className="card">
        <Downtime resourceId={resId} day={day} />
        <h3>Booking detail</h3>
        {sel ? <RequestPanel id={sel} /> : <Empty>Select a booked slot to see the patient’s request.</Empty>}
      </aside>
    </div>
  );
}

function Downtime({ resourceId, day }: { resourceId: string; day: number }) {
  const { me } = useApp();
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [reason, setReason] = useState('unplanned repair');
  const [result, setResult] = useState<any>(null);
  const { busy, run } = useAction();
  useEffect(() => { if (day) { setStart(toInput(day + 13 * 3600_000)); setEnd(toInput(day + 17 * 3600_000)); } }, [day]);
  if (!['clerk', 'manager'].includes(me.role)) return null;
  return (
    <fieldset>
      <legend>Scanner downtime (BR-44)</legend>
      <div className="row">
        <label className="field">From<input type="datetime-local" value={start} onChange={e => setStart(e.target.value)} /></label>
        <label className="field">To<input type="datetime-local" value={end} onChange={e => setEnd(e.target.value)} /></label>
        <label className="field grow">Reason<input value={reason} onChange={e => setReason(e.target.value)} /></label>
        <button className="danger" disabled={busy || !resourceId} onClick={async () => setResult(await run(() => post(`/resources/${resourceId}/downtime`, { start, end, reason }), r => `${r.blocked} slots blocked, ${r.results.length} appointments re-matched`))}>Mark down and re-match</button>
      </div>
      {result?.results?.length ? (
        <table style={{ marginTop: 8 }}><thead><tr><th>Request</th><th>Was</th><th>Now</th></tr></thead><tbody>
          {result.results.map((x: any) => <tr key={x.requestId}><td className="mono">{x.requestId}</td><td>{fmt(x.from)}</td><td>{x.to ? `${fmt(x.to)}${x.meetsTarget ? '' : ' (after target)'}` : <b>unplaced{x.pastTarget ? ', hub alerted' : ''}</b>}</td></tr>)}
        </tbody></table>
      ) : null}
    </fieldset>
  );
}
