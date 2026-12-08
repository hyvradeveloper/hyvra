"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { S } from "@/content/new-strings";
import { fromInput, renderNumber } from "@/lib/api/amounts";
import { api, isMissing } from "@/lib/api/client";
import type { BuiltUserOp, FundRoute, StatementRow } from "@/lib/api/types";
import { signUserOp } from "@/lib/passkey";
import { features, money, type WorkspaceTab } from "./account";
import { Async } from "./async";
import { accountNumber, errText, type PanelProps } from "./common";
import { CardPanels } from "./panels-card";
import { RewardsPanels } from "./panels-rewards";
import { useAction, useQuery } from "./state";

const TYPES = ["All", "Funding", "Card reload", "Payment", "Cashback"];

export function ActivityTable({ rows, filter = "All" }: { rows: StatementRow[]; filter?: string }) {
  const shown = rows.filter(t => filter === "All" || t.category === filter);
  return <div className="activity-table"><table><caption className="sr-only">Account transactions</caption><thead><tr><th>Transaction</th><th>Date</th><th>Status</th><th>Amount</th></tr></thead><tbody>
    {shown.map(t => { const neg = t.amount.raw.startsWith("-"); const abs = neg ? t.amount.raw.slice(1) : t.amount.raw;
      return <tr key={t.id}><td><strong>{t.title}</strong><small>{t.id}</small></td><td>{new Date(t.date).toLocaleDateString("en-GB", { day: "2-digit", month: "short", timeZone: "UTC" })}</td><td><span className="status-pill">{t.status}</span></td><td className="amount">{neg ? "−" : "+"}{money(renderNumber(abs, t.amount.decimals))}<small>{t.amount.asset}</small></td></tr>; })}
    {!shown.length && <tr><td colSpan={4}>No transactions in this category.</td></tr>}
  </tbody></table></div>;
}

function useStatements() {
  return useQuery(() => api["statements.list"](), { isEmpty: d => d.length === 0 });
}

function FundPanel({ notify }: PanelProps) {
  const routes = useQuery(() => api["fund.routes"]());
  const [copied, setCopied] = useState(false);
  return <section className="panel"><h2>Add funds</h2><p>Choose the amount to add to your Elysium balance.</p>
    <Async state={routes}>{list => { const own = list.find(r => r.id === "usdc_address"); const relay = list.find(r => r.id === "hyperevm_usdc_relay"); const swaps = list.filter(r => r.id.startsWith("swap_")); return <div>
      {own?.address && <><div className="detail-line"><span>{S.fundOwn}</span><strong>{own.address}</strong></div>
      <button type="button" className="action-secondary" onClick={() => { void navigator.clipboard?.writeText(own.address!); setCopied(true); notify(S.copied); }}>{copied ? S.copied : S.copy}</button></>}
      {relay && (relay.available && relay.url ? <a className="text-link" href={relay.url} target="_blank" rel="noreferrer">{S.fundRelay}</a> : <p className="field-note">{S.fundRelay} · {S.unavailable}</p>)}
      {swaps.map((r: FundRoute) => <p className="field-note" key={r.id}>{S.fundSwap} · {r.asset}{r.available ? "" : ` · ${S.unavailable}`}</p>)}
    </div>; }}</Async></section>;
}

/** BACKLOG 77.4: after a claim, re-read the account until the indexer has recorded the number (about a minute). */
export const NUMBER_POLL_MS = 3_000;
export const NUMBER_POLL_TRIES = 60;

/** An account with no number yet gets a button that claims one (account.claimNumber, signed like any other op). */
function AccountNumber({ account, refresh, online }: PanelProps) {
  const { run, running } = useAction();
  const [error, setError] = useState("");
  const [waiting, setWaiting] = useState(false);
  const has = account.me.number !== null;
  useEffect(() => {
    if (!waiting || has) return;
    let tries = 0;
    const timer = setInterval(() => { refresh(); if (++tries >= NUMBER_POLL_TRIES) { clearInterval(timer); setWaiting(false); } }, NUMBER_POLL_MS);
    return () => clearInterval(timer);
  }, [waiting, has, refresh]);
  const claim = () => run(async key => {
    setError("");
    try { const built = await api["account.claimNumber"](undefined, { key }); await signUserOp(built); refresh(); setWaiting(true); } catch (e) { setError(errText(e)); }
  });
  return <div className="detail-line"><span>Account number</span>{!has
    ? waiting ? <span>{S.pending}</span> : <><button type="button" className="action-secondary" disabled={!online || running} onClick={() => void claim()}>{S.claimNumber}</button>{error && <p className="form-error" role="alert">{error}</p>}</>
    : <strong>{accountNumber(account.me.number)}</strong>}</div>;
}

function PayPanel({ account, refresh, notify, online }: PanelProps) {
  const { run, running } = useAction();
  const [recipient, setRecipient] = useState("");
  const [amount, setAmount] = useState("");
  const [found, setFound] = useState<string | null>(null);
  const [error, setError] = useState("");
  const own = accountNumber(account.me.number);
  const norm = recipient.trim().toUpperCase();
  const lookup = () => run(async () => {
    setError(""); setFound(null);
    if (norm === own) return setError(S.selfPay);
    try { const r = await api["pay.lookup"]({ number: norm }); if (r.found) setFound(r.number); else setError(S.recipientNotFound); } catch (e) { setError(errText(e)); }
  });
  const send = () => run(async key => {
    setError("");
    if (!found || found !== norm) return setError(S.lookupFirst);
    if (found === own) return setError(S.selfPay);
    const raw = fromInput(amount);
    if (raw === null) return setError(S.badAmount);
    try {
      const built: BuiltUserOp = await api["pay.build"]({ number: found, amount: raw }, { key });
      await signUserOp(built);
      setAmount(""); notify(`Payment to ${found} completed.`); refresh();
    } catch (e) { setError(errText(e)); }
  });
  return <section className="panel"><h2>Pay a Hyvra user</h2><p>Send from your available balance using a Hyvra account number.</p>
    <form onSubmit={e => { e.preventDefault(); void send(); }}>
      <label>Recipient<input value={recipient} onChange={e => { setRecipient(e.target.value); setFound(null); }} placeholder="HYVRA-00001086" required /></label>
      <button type="button" className="action-secondary" disabled={!online || running || !norm} onClick={() => void lookup()}>{S.lookup}</button>
      {found && <p className="field-note">{S.resolved} {found}</p>}
      <label>Amount · USDC<input inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value)} required placeholder="0.00" /></label>
      <button className="action-primary" disabled={!online || running}>Send payment</button>
      {error && <p className="form-error" role="alert">{error}</p>}
    </form></section>;
}

function RecentActivity() {
  const rows = useStatements();
  return <section className="panel"><h2>Recent activity</h2><Async state={rows}>{d => <ActivityTable rows={d.slice(0, 4)} />}</Async></section>;
}

function ActivityPanel({ notify, online }: PanelProps) {
  const rows = useStatements();
  const [filter, setFilter] = useState("All");
  const { run, running } = useAction();
  const exportCsv = () => run(async () => {
    try {
      const { csv, filename } = await api["statements.csv"]();
      const href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
      const a = document.createElement("a"); a.href = href; a.download = filename; a.click(); setTimeout(() => URL.revokeObjectURL(href), 1000);
      notify("Your statement is ready.");
    } catch (e) { notify(errText(e)); }
  });
  return <section className="panel full-width"><div className="panel-heading"><div><span className="eyebrow">Your account</span><h2>Activity & statements</h2></div><button className="action-secondary" disabled={!online || running} onClick={() => void exportCsv()}>Export statement</button></div>
    <label className="filter-label">Transaction type<select aria-label="Transaction type" value={filter} onChange={e => setFilter(e.target.value)}>{TYPES.map(v => <option key={v}>{v}</option>)}</select></label>
    <Async state={rows}>{d => <ActivityTable rows={d} filter={filter} />}</Async></section>;
}

function SettingsPanel({ account, refresh, notify, online }: PanelProps) {
  const [name, setName] = useState("");
  const [alerts, setAlerts] = useState(true);
  const { run, running } = useAction();
  return <div className="workspace-grid"><section className="panel"><h2>Profile & preferences</h2>
    <form onSubmit={e => { e.preventDefault(); void run(async key => { try { await api["account.settings"]({ name: name.trim(), notifications: alerts }, { key }); notify("Your preferences have been saved."); } catch (err) { notify(isMissing(err) ? S.settingsUnavailable : errText(err)); } }); }}>
      <label>Display name<input value={name} maxLength={40} placeholder="Your display name" onChange={e => setName(e.target.value)} /></label>
      <label className="check-line"><input type="checkbox" checked={alerts} onChange={e => setAlerts(e.target.checked)} />Account activity notifications</label>
      <button className="action-primary" disabled={!online || running}>Save changes</button></form></section>
    <section className="panel"><h2>Account details</h2>
      <div className="detail-line"><span>Account</span><strong>{accountNumber(account.me.number)}</strong></div>
      <div className="detail-line"><span>Network</span><strong>Elysium</strong></div>
      <div className="detail-line"><span>{S.accountAddress}</span><strong>{account.me.address}</strong></div>
      <button type="button" className="action-secondary" disabled={!online || running} onClick={() => void run(async () => { try { await api["auth.logout"](); refresh(); } catch (err) { notify(errText(err)); } })}>{S.signOut}</button>
      <Link className="text-link" href="/perspective/">Read about account controls →</Link></section></div>;
}

export function WorkspacePanel({ tab, ...p }: PanelProps & { tab: WorkspaceTab }) {
  const { account } = p;
  if (tab === "balance") return <div className="workspace-grid">
    <section className="panel balance-panel"><span className="eyebrow">Elysium account</span><h2>Available balance</h2>
      <p className="account-amount"><>{money(renderNumber(account.balance.balances.USDC.raw, account.balance.balances.USDC.decimals))} <small>USDC</small></></p>
      <p>Your spending account, separate from your card.</p><AccountNumber {...p} /></section>
    <FundPanel {...p} /><PayPanel {...p} /><RecentActivity /></div>;
  if (tab === "cards") return <CardPanels {...p} />;
  if (tab === "rewards") return <RewardsPanels {...p} />;
  if (tab === "activity") return <ActivityPanel {...p} />;
  if (tab === "technology") return <div className="workspace-grid">{features.map((f, i) => <section className="panel feature-panel" key={f.title}><span className="eyebrow">{String(i + 1).padStart(2, "0")} / {f.label}</span><h2>{f.title}</h2><p>{f.description}</p></section>)}<section className="panel"><h2>A closer look</h2><p>Explore account recovery, delivery safeguards, fee allocation and the architecture behind Hyvra.</p><Link className="action-primary" href="/perspective/">Explore the system →</Link></section></div>;
  if (tab === "settings") return <SettingsPanel {...p} />;
  return null;
}
