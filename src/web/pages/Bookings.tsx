import { useState } from 'react';
import { api } from '../api';
import { Empty, Priority, Source, fmt, fmtDate, useApp, useLoad } from '../util';
import { RequestPanel } from './RequestPanel';

export function Bookings() {
  const { siteId, me } = useApp();
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('');
  const [sel, setSel] = useState<string | null>(null);
  const scope = me.role === 'hub' ? '' : `siteId=${siteId}&`;
  const { data } = useLoad<any[]>(() => api(`/requests?${scope}q=${encodeURIComponent(q)}${status ? `&status=${status}` : ''}`), [siteId, q, status]);
  return (
    <div className="layout">
      <section className="card">
        <div className="row" style={{ marginBottom: 10 }}>
          <h2 className="grow">Requests{me.role === 'hub' ? ' (hub referrals, all sites)' : ` · ${siteId}`}</h2>
          <label className="field">Search<input value={q} onChange={e => setQ(e.target.value)} placeholder="name, request or hub ID" /></label>
          <label className="field">Status
            <select value={status} onChange={e => setStatus(e.target.value)}>
              <option value="">Any open</option>
              {['requested', 'waitlisted', 'offered', 'booked', 'confirmed', 'checked_in', 'no_show', 'removed', 'cancelled'].map(s => <option key={s}>{s}</option>)}
            </select>
          </label>
        </div>
        {!data?.length ? <Empty>No matching requests.</Empty> : (
          <div className="scroll"><table>
            <thead><tr><th>Patient</th><th>Site</th><th>Priority</th><th>Exam</th><th>Source</th><th>Status</th><th>Referral</th><th>Appointment</th></tr></thead>
            <tbody>{data.map(r => (
              <tr key={r.id} className={`click ${sel === r.id ? 'selected' : ''}`} onClick={() => setSel(r.id)} tabIndex={0} onKeyDown={e => e.key === 'Enter' && setSel(r.id)}>
                <td>{r.display_name}<div className="muted mono">{r.hub_referral_id ?? r.id}</div></td><td>{r.site_id}</td><td><Priority p={r.priority} /></td><td>{r.exam_code}</td>
                <td><Source s={r.source} /></td><td>{r.status}</td><td>{fmtDate(r.referral_at)}</td><td>{fmt(r.appt_start)}</td>
              </tr>))}
            </tbody>
          </table></div>
        )}
      </section>
      <aside className="card">{sel ? <RequestPanel id={sel} /> : <Empty>Select a request.</Empty>}</aside>
    </div>
  );
}
