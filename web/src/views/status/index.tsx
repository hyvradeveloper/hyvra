"use client";
import { S } from "@/content/new-strings";
import { toDisplay } from "@/lib/api/amounts";
import { api } from "@/lib/api/client";
import { Async } from "@/views/dashboard/async";
import { useQuery } from "@/views/dashboard/state";
import "@/views/dashboard/dashboard.css";

/** Public page: no sign-in. Every status.public field is shown; empty state before the first reward run. */
export function StatusView() {
  const st = useQuery(() => api["status.public"](), { every: 10_000 });
  return <div className="hyvra-dashboard"><div className="app"><main className="main">
    <header className="top"><h1>{S.statusTitle}</h1></header>
    <Async state={st}>{s => <div className="workspace-grid">
      <section className="panel"><h2>{S.statusBin}</h2><p data-field="bin">{s.binState}</p>
        {s.reloadsPaused && <p className="field-note" role="status">{S.reloadsPaused} {s.pauseReason ?? ""}</p>}</section>
      <section className="panel"><h2>{S.statusFloat}</h2>{s.float.map(f => <div className="detail-line" key={f.asset}><span>{f.asset}</span><strong>{toDisplay(f.raw, f.decimals)}</strong></div>)}</section>
      <section className="panel"><h2>{S.statusRun}</h2>
        {s.lastRun ? <div data-field="run">
          <div className="detail-line"><span>{S.statusEpoch}</span><strong>{s.lastRun.epoch}</strong></div>
          <div className="detail-line"><span>{s.lastRun.at}</span><strong /></div>
          {s.lastRun.routeTotals.map(r => <div className="detail-line" key={r.route}><span>{r.route}</span><strong>{toDisplay(r.raw, r.decimals)}</strong></div>)}
          {s.lastRun.txHashes.map(h => <p className="field-note" key={h}>{h}</p>)}
          <a className="text-link" href={s.lastRun.leavesUrl}>{S.statusLeaves}</a>
        </div> : <p data-loadable="empty">{S.statusNoRun}</p>}</section>
      <section className="panel"><h2>{S.statusPool}</h2><p data-field="pool">{toDisplay(s.poolSize.raw, s.poolSize.decimals)} {s.poolSize.asset}</p></section>
      <section className="panel"><h2>{S.statusCaps}</h2>
        <div className="detail-line"><span>{S.statusPerReload}</span><strong>{toDisplay(s.caps.perReload.raw, s.caps.perReload.decimals)}</strong></div>
        <div className="detail-line"><span>{S.statusPerDay}</span><strong>{toDisplay(s.caps.perDay.raw, s.caps.perDay.decimals)}</strong></div></section>
      <section className="panel"><h2>{S.statusPaymaster}</h2><p data-field="paymaster">{toDisplay(s.paymasterLeftToday.raw, s.paymasterLeftToday.decimals)} {s.paymasterLeftToday.asset}</p></section>
      <section className="panel full-width"><p data-field="stop">{s.programStopText}</p></section>
    </div>}</Async>
  </main></div></div>;
}
