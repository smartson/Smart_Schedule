import { useState } from 'react';
import { api, post } from '../api';
import { Empty, Priority, Risk, Source, fmtDate, useAction, useApp, useLoad } from '../util';
import { RequestPanel } from './RequestPanel';

export function WaitList() {
  const { siteId, me } = useApp();
  const [modality, setModality] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const { data, loading } = useLoad<any[]>(() => api(`/waitlist?siteId=${siteId}${modality ? `&modality=${modality}` : ''}`), [siteId, modality]);
  const { busy, run } = useAction();
  const rows = data ?? [];
  const past = rows.filter(r => r.breachRisk === 'past').length;

  return (
    <div className="layout">
      <section className="card">
        <div className="row" style={{ marginBottom: 10 }}>
          <div className="grow">
            <h2>Ranked wait list · {siteId}</h2>
            <div className="muted">P3 and P4 ranked by days left to target, then referral date (FR-11). {rows.length} waiting, {past} past target.</div>
          </div>
          <label className="field">Modality
            <select value={modality} onChange={e => setModality(e.target.value)}>
              <option value="">All</option><option>MRI</option><option>CT</option>
            </select>
          </label>
          {me.role !== 'radiologist' && (
            <button className="primary" disabled={busy} onClick={() => run(() => post(`/sites/${siteId}/replan`), r => `Re-plan: ${r.booked} booked, ${r.offered} offered, ${r.skipped} not ready`)}>
              Run re-plan now
            </button>
          )}
        </div>
        {loading && !data ? <Empty>Loading…</Empty> : !rows.length ? <Empty>No one is waiting.</Empty> : (
          <div className="scroll">
            <table>
              <thead><tr>
                <th className="num">#</th><th>Patient</th><th>Priority</th><th>Exam</th><th>Source</th>
                <th className="num">Waited</th><th className="num">To target</th><th>Expected week</th><th>Validated</th><th>Status</th>
              </tr></thead>
              <tbody>
                {rows.map(r => (
                  <tr key={r.id} className={`click ${selected === r.id ? 'selected' : ''}`} onClick={() => setSelected(r.id)}
                    tabIndex={0} onKeyDown={e => e.key === 'Enter' && setSelected(r.id)}>
                    <td className="num">{r.rank}</td>
                    <td>{r.patientName}{r.rankAdjustDays ? <span className="muted" title={r.rankAdjustReason}> · override</span> : null}</td>
                    <td><Priority p={r.priority} /></td>
                    <td>{r.examName}</td>
                    <td><Source s={r.source} /></td>
                    <td className="num">{r.daysWaited} d{r.pausedDays ? <span className="muted"> (+{r.pausedDays} paused)</span> : null}</td>
                    <td className="num">{r.daysToTarget} d</td>
                    <td>{r.expectedWeek ? fmtDate(r.expectedWeek) : '—'}</td>
                    <td>{r.validated ? (r.shortNoticeHours ? `yes, ${r.shortNoticeHours} h notice` : 'yes') : <span className="muted">not yet</span>}</td>
                    <td><Risk r={r.breachRisk} /> {r.status === 'offered' && <span className="badge">offered</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <aside className="card drawer" aria-label="Request detail">
        {selected ? <RequestPanel id={selected} /> : <Empty>Select a patient to see the detail, find slots and take actions.</Empty>}
      </aside>
    </div>
  );
}
