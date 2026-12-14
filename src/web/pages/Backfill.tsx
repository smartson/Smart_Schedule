import { api } from '../api';
import { Empty, fmt, useApp, useLoad } from '../util';

/** Freed slots and their offer waves (BR-45, BR-46, FR-50 to FR-54). */
export function BackfillPage() {
  const { siteId } = useApp();
  const { data } = useLoad<any[]>(() => api(`/backfills?siteId=${siteId}`), [siteId]);
  return (
    <section className="card">
      <h2>Backfill · {siteId}</h2>
      <p className="muted">When a slot is freed, the app holds it and offers it in waves to ranked short-notice patients whose request fits. The first to accept books it; their old slot is backfilled in turn. Past the notice cutoff, the slot goes to the hub. Cancel an appointment or mark scanner downtime to see it run, and use the clock buttons to let offers expire.</p>
      {!data?.length ? <Empty>No freed slots yet.</Empty> : (
        <table>
          <thead><tr><th>Freed slot</th><th>Scanner</th><th>Cause</th><th>Status</th><th className="num">Wave</th><th>Offers</th></tr></thead>
          <tbody>{data.map(b => (
            <tr key={b.id}>
              <td>{fmt(b.start)}–{fmt(b.end, false)}</td><td>{b.scanner_id}</td><td>{b.outcome}</td>
              <td><span className={`badge ${b.status === 'filled' ? 'ok' : b.status === 'hub_offered' ? 'hub' : ''}`}>{b.status.replace('_', ' ')}</span></td>
              <td className="num">{b.wave}</td>
              <td>{b.offers.map((o: any) => <div key={o.id}>w{o.wave} · {o.display_name} · <b>{o.status}</b></div>)}</td>
            </tr>))}
          </tbody>
        </table>
      )}
    </section>
  );
}
