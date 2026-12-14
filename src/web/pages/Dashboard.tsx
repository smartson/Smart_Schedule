import { api } from '../api';
import { Empty, useApp, useLoad } from '../util';

/** Wait time and slot use (FR-80 to FR-85). */
export function DashboardPage() {
  const { siteId, me } = useApp();
  const scope = me.role === 'hub' || !me.site_id ? '' : siteId;
  const { data: d } = useLoad<any>(() => api(`/dashboard${scope ? `?siteId=${scope}` : ''}`), [scope]);
  if (!d) return <Empty>Loading…</Empty>;
  const used = (d.slots.next14.booked ?? 0), free = (d.slots.next14.free ?? 0);
  return (
    <>
      <h2>Dashboard · {scope || 'whole region'}</h2>
      <div className="kpis">
        <div className="kpi"><b>{d.list.size}</b><span>on the ranked list</span></div>
        <div className={`kpi ${d.list.pastTarget ? 'bad' : 'good'}`}><b>{d.list.pastTarget}</b><span>past target now</span></div>
        <div className={`kpi ${d.list.predictedBreaches4w ? 'bad' : 'good'}`}><b>{d.list.predictedBreaches4w}</b><span>predicted breaches, next 4 weeks</span></div>
        <div className="kpi"><b>{used + free ? Math.round((used / (used + free)) * 100) : 0}%</b><span>scanner slots booked, next 14 days</span></div>
        <div className="kpi"><b>{d.backfill.filled}/{d.backfill.freed}</b><span>freed slots refilled (30 days)</span></div>
        <div className="kpi"><b>{d.backfill.acceptanceRate ?? '—'}{d.backfill.acceptanceRate != null ? '%' : ''}</b><span>backfill offers accepted</span></div>
      </div>
      <section className="card">
        <h3>Wait times, completed exams, last {d.windowDays} days</h3>
        <p className="muted">Counted the WTIS way: referral received to scan, less patient-unavailable days. The headline is the share within target and the 90th percentile wait.</p>
        <table>
          <thead><tr><th>Modality</th><th>Priority</th><th className="num">Completed</th><th>Within target</th><th className="num">Median</th><th className="num">90th percentile</th></tr></thead>
          <tbody>{d.waits.map((w: any) => (
            <tr key={w.modality + w.priority}>
              <td>{w.modality}</td><td>{w.priority}</td><td className="num">{w.completed}</td>
              <td><div className="row" style={{ alignItems: 'center', gap: 8 }}><div className="bar" style={{ width: 140 }}><i style={{ width: `${w.pctWithinTarget}%`, background: w.pctWithinTarget < 60 ? 'var(--pf-danger)' : undefined }} /></div> {w.pctWithinTarget}%</div></td>
              <td className="num">{w.medianDays} d</td><td className="num">{w.p90Days} d</td>
            </tr>))}
          </tbody>
        </table>
      </section>
      <div className="layout" style={{ gridTemplateColumns: '1fr 1fr' }}>
        <section className="card">
          <h3>Hub and direct referrals (FR-85)</h3>
          <table><thead><tr><th>Source</th><th className="num">Referrals</th><th className="num">Completed</th><th className="num">Median wait</th><th className="num">90th pct</th></tr></thead>
            <tbody>{['hub', 'direct'].map(k => (
              <tr key={k}><td>{k}</td><td className="num">{d.referralsBySource[k] ?? 0}</td><td className="num">{d.bySource[k]?.completed ?? 0}</td><td className="num">{d.bySource[k]?.medianDays ?? '—'} d</td><td className="num">{d.bySource[k]?.p90Days ?? '—'} d</td></tr>
            ))}</tbody></table>
        </section>
        <section className="card">
          <h3>Slot use (FR-82, FR-83)</h3>
          <table><tbody>
            <tr><td>Booked, next 14 days</td><td className="num">{used}</td></tr>
            <tr><td>Free, next 14 days</td><td className="num">{free}</td></tr>
            <tr><td>Blocked, next 14 days</td><td className="num">{d.slots.next14.blocked ?? 0}</td></tr>
            <tr><td>Filled by backfill, 30 days</td><td className="num">{d.slots.filledByBackfill30d}</td></tr>
            <tr><td>Cancelled appointments (−30 to +14 days)</td><td className="num">{d.slots.appointments.cancelled ?? 0}</td></tr>
            <tr><td>No-shows (−30 to +14 days)</td><td className="num">{d.slots.appointments.no_show ?? 0}</td></tr>
            <tr><td>Backfill offers sent, 30 days</td><td className="num">{d.backfill.offersSent}</td></tr>
            <tr><td>Median minutes to fill</td><td className="num">{d.backfill.medianMinutesToFill ?? '—'}</td></tr>
            <tr><td>Freed slots passed to the hub</td><td className="num">{d.backfill.toHub}</td></tr>
          </tbody></table>
        </section>
      </div>
    </>
  );
}
