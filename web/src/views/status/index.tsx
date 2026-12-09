"use client";
import { S } from "@/content/new-strings";
import { decimalsOf, toDisplay } from "@/lib/api/amounts";
import { api } from "@/lib/api/client";
import { apiUrl } from "@/lib/api/origin";
import { Async } from "@/views/dashboard/async";
import { useQuery } from "@/views/dashboard/state";
import "@/views/dashboard/dashboard.css";

const usdc = (raw: string) => toDisplay(raw, 6);

/** Public page: no sign-in. Every status.public field is shown; empty state before the first reward run. */
export function StatusView() {
  const st = useQuery(() => api["status.public"](), { every: 10_000 });
  return <div className="hyvra-dashboard"><div className="app"><main className="main">
    <header className="top"><h1>{S.statusTitle}</h1></header>
    <Async state={st}>{s => <div className="workspace-grid">
      <section className="panel"><h2>{S.statusBin}</h2><p data-field="bin">{s.program.bin ?? s.program.active}</p>
        {s.program.active === "paused" && <p className="field-note" role="status">{S.reloadsPaused} {s.program.note}</p>}
        {s.program.active !== "paused" && s.program.note && <p className="field-note" data-field="stop">{s.program.note}</p>}</section>
      <section className="panel"><h2>{S.statusFloat}</h2>{s.floats.map(f => <div className="detail-line" key={`${f.chain}:${f.asset}`}><span>{f.chain} · {f.asset}</span><strong>{toDisplay(f.balance, decimalsOf(f.asset))}</strong></div>)}</section>
      <section className="panel"><h2>{S.statusRun}</h2>
        {s.lastRun ? <div data-field="run">
          <div className="detail-line"><span>{S.statusEpoch}</span><strong>{s.lastRun.epoch}</strong></div>
          <div className="detail-line"><span>{S.statusRunState}</span><strong>{s.lastRun.status}</strong></div>
          {s.lastRun.postedTx && <p className="field-note">{s.lastRun.postedTx}</p>}
          <a className="text-link" href={apiUrl(s.lastRun.leavesUrl)}>{S.statusLeaves}</a>
        </div> : <p data-loadable="empty">{S.statusNoRun}</p>}</section>
      <section className="panel"><h2>{S.statusPool}</h2><p data-field="pool">{usdc(s.pool.vaultUsdc)} USDC{s.pool.stale ? ` · ${S.statusStale}` : ""}</p></section>
      <section className="panel"><h2>{S.statusEscrow}</h2><p data-field="escrow">{s.escrow.openOrders} · {usdc(s.escrow.openUsdc)} USDC{s.escrow.stale ? ` · ${S.statusStale}` : ""}</p></section>
      <section className="panel"><h2>{S.statusCaps}</h2>
        <div className="detail-line"><span>{S.statusPerReload}</span><strong>{usdc(s.caps.perReload)}</strong></div>
        <div className="detail-line"><span>{S.statusPerAccountDay}</span><strong>{usdc(s.caps.perAccountDay)}</strong></div>
        <div className="detail-line"><span>{S.statusGlobalDay}</span><strong>{usdc(s.caps.globalDay)}</strong></div>
        <div className="detail-line"><span>{S.statusGlobalLeft}</span><strong>{usdc(s.caps.globalDayLeft)}</strong></div>
        {s.caps.stale && <p className="field-note">{S.statusStale}</p>}</section>
      {s.relayPayments && <section className="panel"><h2>{S.statusRelay}</h2><p data-field="relay">{s.relayPayments.inFlight} · {usdc(s.relayPayments.usdcIn)} USDC</p></section>}
      <section className="panel"><h2>{S.statusPaymaster}</h2><p data-field="paymaster">{usdc(s.sponsor.leftToday)} USDC</p></section>
      <section className="panel"><h2>{S.statusLag}</h2><p data-field="lag">{s.indexerLagSec < 0 ? S.statusNeverRan : s.indexerLagSec}</p></section>
    </div>}</Async>
  </main></div></div>;
}
