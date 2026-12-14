import { api } from '../api';
import { Empty, fmt, useLoad, useApp } from '../util';

/** What the central intake hub sees (FR-70 to FR-75, P3 guard). */
export function HubPage() {
  const { me } = useApp();
  const { data: status } = useLoad<any[]>(() => api('/sites/status'), []);
  const { data: shortNotice } = useLoad<any[]>(() => me.role === 'hub' ? api('/hub/short-notice') : Promise.resolve([]), []);
  return (
    <>
      <section className="card">
        <h2>Site status for routing</h2>
        <p className="muted">Projected 90th percentile wait from referral to scan, per priority, from each site’s ranked list and expected weeks. The P3 guard tells the hub not to route P3 to a site whose P4 list is past the threshold. Choosing a site stays with the hub’s router.</p>
        {!status ? <Empty>Loading…</Empty> : (
          <div className="scroll"><table>
            <thead><tr><th>Site</th><th>Area</th><th>Modality</th><th className="num">On list</th><th className="num">Past target</th><th className="num">P3 projected</th><th className="num">P4 projected</th><th>P3 guard</th></tr></thead>
            <tbody>{status.map(s => (
              <tr key={s.siteId + s.modality}>
                <td>{s.siteId} {s.siteName.replace(' (synthetic)', '')}</td><td>{s.area}</td><td>{s.modality}</td><td className="num">{s.listSize}</td><td className="num">{s.pastTarget}</td>
                <td className="num">{s.p3ProjectedWaitDays} d</td><td className="num">{s.p4ProjectedWaitDays} d</td>
                <td>{s.p3Guard ? <span className="badge past">on: no P3</span> : <span className="badge ok">off</span>}</td>
              </tr>))}
            </tbody>
          </table></div>
        )}
      </section>
      {me.role === 'hub' && (
        <section className="card">
          <h3>Short-notice slots offered to the hub (FR-74)</h3>
          {!shortNotice?.length ? <Empty>No unfilled short-notice slots right now.</Empty> : (
            <table><thead><tr><th>Site</th><th>Scanner</th><th>When</th><th className="num">Free slots</th></tr></thead>
              <tbody>{shortNotice.map(b => <tr key={b.id}><td>{b.site_name}</td><td>{b.scanner_id}</td><td>{fmt(b.start)}</td><td className="num">{b.slotIds.length}</td></tr>)}</tbody></table>
          )}
          <p className="muted">To fill one, open a hub referral under Requests and book it: the hub can book open and hub-reserve slots.</p>
        </section>
      )}
    </>
  );
}
