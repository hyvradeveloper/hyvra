"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { S } from "@/content/new-strings";
import { renderNumber } from "@/lib/api/amounts";
import { api } from "@/lib/api/client";
import type { Hex, HistoryRow, MenuItem } from "@/lib/api/types";
import { LinkError, signLink } from "@/lib/hyperlink";
import { signUserOp } from "@/lib/passkey";
import { money } from "./account";
import { Async } from "./async";
import { errText, type PanelProps } from "./common";
import { useAction, useQuery } from "./state";

const ADDRESS = /^0x[a-fA-F0-9]{40}$/;

/** The mix keys the server accepts; the USDC share goes to USDC or USDC_HL by the chosen route. */
function Picker({ menu, linked, notify, online }: { menu: MenuItem[]; linked: boolean; notify: (m: string) => void; online: boolean }) {
  const { run, running } = useAction();
  const [mix, setMix] = useState<Record<string, number>>({ HYPE: 100 });
  const [route, setRoute] = useState<"elysium:USDC" | "hypercore:USDC">("elysium:USDC");
  const [error, setError] = useState("");
  // BACKLOG 71.8: open on the saved mix (todo 21 finding 8: the picker always showed HYPE 100 after a reload).
  // USDC_HL is the USDC field with the HyperCore route. If the read fails the picker keeps its default.
  useEffect(() => {
    let live = true;
    api["rewards.getMix"]().then(r => {
      if (!live) return;
      const { USDC_HL: hl = 0, ...rest } = r.mix;
      setMix(hl > 0 ? { ...rest, USDC: (rest.USDC ?? 0) + hl } : rest);
      if (hl > 0 && !(rest.USDC > 0)) setRoute("hypercore:USDC");
    }, () => {});
    return () => { live = false; };
  }, []);
  const usdcKey = route === "hypercore:USDC" ? "USDC_HL" : "USDC";
  const offered = menu.filter(m => m.offered && m.asset !== "USDC" && m.asset !== "USDC_HL").map(m => m.asset).concat("USDC");
  const hl = menu.find(m => m.asset === "USDC_HL");
  const hlOk = !!hl?.offered && linked;
  const save = () => run(async key => {
    setError("");
    const out: Record<string, number> = {};
    for (const a of offered) { const v = a === "USDC" ? mix.USDC ?? 0 : mix[a] ?? 0; if (v > 0) out[a === "USDC" ? usdcKey : a] = v; }
    const vals = Object.values(out);
    if (!vals.length || vals.some(v => !Number.isInteger(v)) || vals.reduce((x, y) => x + y, 0) !== 100) return setError("Your allocations must total exactly 100%.");
    try { const r = await api["rewards.setMix"]({ mix: out }, { key }); notify(`${S.rewardSaved} ${r.appliesFromEpoch}.`); } catch (e) { setError(errText(e)); }
  });
  return <section className="panel"><h2>Reward allocation</h2><p>Split the next weekly payout across assets. Allocations must total 100%.</p>
    <form onSubmit={e => { e.preventDefault(); void save(); }}><div className="form-row">
      {menu.map(m => m.asset === "USDC_HL" ? null : <label key={m.asset}>{m.asset} · %<input type="number" min="0" max="100" step="1" disabled={!m.offered} value={mix[m.asset] ?? 0} onChange={e => setMix({ ...mix, [m.asset]: Number(e.target.value) })} />{!m.offered && <small>{S.notOffered}</small>}</label>)}</div>
      <label>USDC delivery route<select aria-label="USDC delivery route" value={route} onChange={e => setRoute(e.target.value as typeof route)}>
        <option value="elysium:USDC">Elysium</option><option value="hypercore:USDC" disabled={!hlOk}>HyperCore</option></select></label>
      {hl && !hlOk && <p className="field-note">{hl.reason === "needs_link" || !linked ? S.needsLink : S.notOffered}</p>}
      <div className="detail-line"><span>Weekly run</span><strong>Tuesday · 15:00 UTC</strong></div>
      <button className="action-primary" disabled={!online || running}>Save allocation</button>{error && <p className="form-error" role="alert">{error}</p>}</form></section>;
}

function HyperLinkPanel({ notify, online, onChange }: { notify: (m: string) => void; online: boolean; onChange: () => void }) {
  const link = useQuery(() => api["hyper.get"]());
  const { run, running } = useAction();
  const [address, setAddress] = useState("");
  const [error, setError] = useState("");
  const sign = () => run(async key => {
    setError("");
    if (!ADDRESS.test(address)) return setError("Enter a valid 0x address with 40 hexadecimal characters.");
    try {
      const ch = await api["hyper.linkChallenge"]({ hyperAddress: address as Hex }, { key });
      const signature = await signLink(ch);
      const built = await api["hyper.link"]({ hyperAddress: address as Hex, signature, nonce: ch.message.nonce }, { key });
      await signUserOp(built);
      link.reload(); onChange(); notify("Your destination has been saved.");
    } catch (e) {
      if (e instanceof LinkError) setError({ NO_WALLET: S.linkNoWallet, CHAIN_MISMATCH: S.linkWrongChain, WALLET_NETWORK: S.linkSwitchNetwork, WRONG_SIGNER: S.linkWrongSigner }[e.code]);
      else setError(errText(e));
    }
  });
  const unlink = () => run(async key => { try { await signUserOp(await api["hyper.unlink"](undefined, { key })); link.reload(); onChange(); notify("Destination removed."); } catch (e) { setError(errText(e)); } });
  return <section className="panel"><h2>HyperCore destination</h2><p>Set the address you control for USDC deliveries.</p>
    <Async state={link}>{l => <div>
      {l.linked && <div className="detail-line"><span>{l.verified ? S.linkVerified : S.pending}</span><strong>{l.linked}</strong></div>}
      {l.pending && <p className="field-note">{l.pending.address}<br />{S.linkPendingUntil} {l.pending.availableAt}</p>}
      <form onSubmit={e => { e.preventDefault(); void sign(); }}>
        <label>HyperCore address<input value={address} onChange={e => setAddress(e.target.value)} placeholder="0x…" spellCheck={false} autoComplete="off" required /></label>
        <button className="action-primary" disabled={!online || running}>{S.linkSign}</button>
        {l.linked && <button type="button" className="action-secondary" disabled={!online || running} onClick={() => void unlink()}>{S.linkUnlink}</button>}
        {error && <p className="form-error" role="alert">{error}</p>}</form></div>}</Async></section>;
}

/** Epochs this account can claim now: published, with an Elysium leaf still unclaimed (BACKLOG 75). */
export function claimableEpochs(rows: HistoryRow[]): number[] {
  return [...new Set(rows.filter(r => r.epochStatus === "published" && r.status === "posted" && r.route.startsWith("elysium:")).map(r => r.epoch))];
}

export function RewardHistory({ notify, online }: { notify?: (m: string) => void; online?: boolean } = {}) {
  const rows = useQuery(() => api["rewards.history"](), { isEmpty: d => d.length === 0 });
  const { run, running } = useAction();
  const [error, setError] = useState("");
  const claim = (epoch: number) => run(async key => {
    setError("");
    try { await signUserOp(await api["rewards.claimBuild"]({ epoch }, { key })); rows.reload(); notify?.(S.claimDone); } catch (e) { setError(errText(e)); }
  });
  return <section className="panel full-width"><h2>Reward activity</h2>
    <Async state={rows}>{d => <div className="activity-table"><table><caption className="sr-only">Reward activity</caption><thead><tr><th>{S.statusEpoch}</th><th>{S.historyRoute}</th><th>{S.historyUnits}</th><th>{S.historyPrice}</th><th>{S.historyTx}</th></tr></thead><tbody>
      {d.map(r => <tr key={`${r.epoch}-${r.route}`}><td>{r.epoch}</td><td>{r.route}</td><td>{r.units}</td><td>{r.executedPrice ?? "–"}</td><td>{r.tx ?? r.status}</td></tr>)}</tbody></table>
      {claimableEpochs(d).map(e => <button key={e} type="button" className="action-secondary" disabled={online === false || running} onClick={() => void claim(e)}>{S.claimRewards} {e}</button>)}</div>}</Async>
    {error && <p className="form-error" role="alert">{error}</p>}
    <Link className="text-link" href="/perspective/">Explore reward delivery and account safeguards →</Link></section>;
}

function Accrued() {
  const rows = useQuery(() => api["rewards.history"]());
  return rows.state === "ready" ? <p className="field-note" data-accrued>{money(rows.data.reduce((s, r) => s + renderNumber(r.usdMicros), 0))} USDC</p> : null;
}

export function RewardsPanels({ notify, online, refresh }: PanelProps) {
  const menu = useQuery(() => api["rewards.menu"]());
  const link = useQuery(() => api["hyper.get"]().catch(() => null));
  const linked = link.state === "ready" && !!link.data?.verified;
  return <div className="workspace-grid">
    <section className="panel"><span className="eyebrow">Weekly reward run</span><h2>Your cashback, your choice.</h2><p>Choose the asset for your next payout.</p><Accrued />
      <Async state={menu}>{m => <div className="asset-options">{m.map(i => <button key={i.route} disabled aria-disabled><strong>{i.asset}</strong><span>{i.offered ? i.route : S.notOffered}</span></button>)}</div>}</Async></section>
    <HyperLinkPanel notify={notify} online={online} onChange={refresh} />
    <Async state={menu}>{m => <Picker menu={m} linked={linked} notify={notify} online={online} />}</Async>
    <RewardHistory notify={notify} online={online} />
  </div>;
}
