"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Image from "next/image";
import { S, fill } from "@/content/new-strings";
import { fromInput, renderNumber, toDisplay } from "@/lib/api/amounts";
import { api, ApiError } from "@/lib/api/client";
import type { CardCodes, CardDetails, CardPayBuilt, CardPaymentState, PendingIssue, TopupQuote } from "@/lib/api/types";
import { signUserOp } from "@/lib/passkey";
import { money } from "./account";
import { errText, useCaps, withFresh, type PanelProps } from "./common";
import { useAction, useQuery } from "./state";

const TYPE_LABEL: Record<string, string> = { mastercard_online: S.cardTypeOnline, mastercard_applepay: S.cardTypeApplePay };
const typeLabel = (t: string) => TYPE_LABEL[t] ?? t;
const group4 = (n: string) => n.replace(/(\d{4})(?=\d)/g, "$1 ");
const pad2 = (n: number) => String(n).padStart(2, "0");
/** mm:ss of what is left (never below 00:00). */
export const mmss = (ms: number) => { const s = Math.max(0, Math.floor(ms / 1000)); return `${pad2(Math.floor(s / 60))}:${pad2(s % 60)}`; };
const pct = (bps: number) => String(bps / 100);

/** The clock, ticking each second while `on`. */
function useNow(on: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { if (!on) return; const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, [on]);
  return now;
}

/**
 * BACKLOG 108: the card's email OTP and Apple Pay code. Every card shares one cardholder inbox, so the codes show
 * here, on demand only (each refresh is one supplier read). Component state only: gone on unmount.
 */
function CardCode({ applePay, online }: { applePay: boolean; online: boolean }) {
  const [state, setState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [codes, setCodes] = useState<CardCodes["codes"]>([]);
  const [error, setError] = useState("");
  const [label, setLabel] = useState<CardCodes["label"] | null>(null);
  const [windowMin, setWindowMin] = useState<number | null>(null);
  const load = async (kind: "card.otp" | "card.applePayCode") => {
    setState("loading"); setError("");
    try { const r = await api[kind](undefined, { noStore: true }); setCodes(r.codes); setLabel(r.label ?? null); setWindowMin(r.windowMinutes); setState("ready"); }
    catch (e) { setCodes([]); setLabel(null); setError(errText(e)); setState("error"); }
  };
  const latest = codes[0];
  // issue fee design 9: a code is good for the supplier's window after it arrived
  const expiresAt = latest?.receivedAt && windowMin ? Date.parse(latest.receivedAt) + windowMin * 60_000 : null;
  const now = useNow(expiresAt !== null);
  return <div className="card-code" data-card-code><h3>{S.cardCodeTitle}</h3><p className="field-note">{S.cardCodeHelp}</p>
    <button className="action-secondary" disabled={!online || state === "loading"} onClick={() => void load("card.otp")}>{S.cardCodeRefresh}</button>
    {applePay && <button className="action-secondary" disabled={!online || state === "loading"} onClick={() => void load("card.applePayCode")}>{S.cardCodeApplePay}</button>}
    {!online && <p className="field-note" role="status">{S.cardCodeOffline}</p>}
    {state === "loading" && <p className="field-note" role="status">{S.loading}</p>}
    {state === "ready" && !latest && <p className="field-note" role="status">{S.cardCodeNone}</p>}
    {state === "ready" && label && label.emailNumber !== null && <p className="field-note" data-code-label>{fill(S.cardCodeLabel, { n: label.emailNumber, last4: label.last4 ?? "" })}</p>}
    {state === "ready" && latest && <div className="detail-line"><span>{latest.receivedAt ? `${S.cardCodeReceived} ${new Date(latest.receivedAt).toLocaleTimeString()}` : S.cardCodeTitle}</span><strong data-code>{latest.code}</strong></div>}
    {state === "ready" && latest && expiresAt !== null && expiresAt > now && <p className="field-note" data-code-expires>{fill(S.cardCodeExpires, { time: mmss(expiresAt - now) })}</p>}
    {state === "error" && <p className="form-error" role="alert">{error}</p>}</div>;
}

function CardView({ account, refresh, online }: PanelProps) {
  const { run, running } = useAction();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [details, setDetails] = useState<CardDetails | null>(null);
  const types = useQuery(() => api["card.types"]());
  const [pick, setPick] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const hide = useCallback(() => { setDetails(null); clearTimeout(timer.current); }, []);
  // details live in component state only (never local storage): gone on hide, tab change (unmount) and after 60 s
  useEffect(() => hide, [hide]);
  const card = account.card;
  const frozen = card?.status === "frozen";
  const act = (fn: (key: string) => Promise<unknown>) => run(async key => { setError(""); try { await fn(key); refresh(); } catch (e) { setError(errText(e)); } });
  const show = () => act(async () => {
    const r = await withFresh(() => api["card.secrets"](undefined, { noStore: true }));
    setDetails(r);
    clearTimeout(timer.current); timer.current = setTimeout(hide, 60_000);
  });
  const offered = types.state === "ready" ? types.data.types : [];
  const chosen = pick ?? (types.state === "ready" ? types.data.defaultType : null);
  const [pay, setPay] = useState<Paying | null>(null);
  const reset = useCallback(() => setPay(null), []);
  // issue fee design 3: a live issue answers pending_payment; the account then pays the invoice itself (mock and the
  // sandbox still answer the card at once)
  const create = (key: string) => api["card.create"](chosen ? { cardType: chosen } : undefined, { key }).then(async v => {
    // a paid issue (after a reload) is followed, never built again: card.payBuild refuses a row that is not invoiced
    if (isPending(v)) { setPay(v.status === "pending_payment" ? await buildPay(v.paymentId, "issue") : { paymentId: v.paymentId, kind: "issue", built: null }); return v; }
    setNotice(v.notice ?? ""); return v;
  });
  if (!card) return <section className="panel"><h2>Virtual card</h2>
    {!pay && offered.length > 1 && <fieldset className="card-types"><legend>{S.cardTypeLabel}</legend>
      {offered.map(t => <label key={t}><input type="radio" name="card-type" value={t} checked={chosen === t} onChange={() => setPick(t)} /> {typeLabel(t)}</label>)}</fieldset>}
    {!pay && <button className="action-primary" disabled={!online || running} onClick={() => void act(create)}>{S.getCard}</button>}
    {pay && <PayStep pay={pay} online={online} refresh={refresh} onReset={reset} />}
    {error && <p className="form-error" role="alert">{error}</p>}</section>;
  return <section className="panel"><div className={`payment-card ${frozen ? "is-frozen" : ""}`}><Image src="/hyvra-mark.svg" width={55} height={55} alt="Hyvra" /><span>HYVRA NEOBANK</span><strong>•••• &nbsp; •••• &nbsp; •••• &nbsp; {card.last4}</strong><div><span>{frozen ? "Frozen" : "Active"}</span></div></div>
    {notice && <p className="field-note" role="status" data-notice>{notice}</p>}
    {card.notice && <p className="field-note">{card.notice}</p>}
    {card.cardType && <p className="field-note">{S.cardTypeLabel}: {typeLabel(card.cardType)}</p>}
    <button className="action-secondary" disabled={!online || running} onClick={() => void act(key => frozen ? withFresh(() => api["card.unfreeze"](undefined, { key })) : api["card.freeze"](undefined, { key }))}>{frozen ? "Unfreeze card" : "Freeze card"}</button>
    <button className="action-secondary" disabled={!online || running} onClick={() => details ? hide() : void show()}>{details ? S.hideDetails : S.showDetails}</button>
    {details && <div data-card-details>
      <div className="detail-line"><span>{S.cardNumber}</span><strong>{group4(details.number)}</strong></div>
      <div className="detail-line"><span>{S.cardExpiry}</span><strong>{details.expMonth}/{details.expYear.slice(-2)}</strong></div>
      <div className="detail-line"><span>{S.cardCvv}</span><strong>{details.cvv}</strong></div></div>}
    {error && <p className="form-error" role="alert">{error}</p>}
    <CardCode applePay={card.cardType === "mastercard_applepay"} online={online} /></section>;
}

type PayKind = "issue" | "topup";
type Paying = { paymentId: string; kind: PayKind; built: CardPayBuilt | null; hyvraFeeBps?: number };
type PayPhase = "ready" | "nothing" | CardPaymentState;
const DONE_STATES: PayPhase[] = ["done", "refunded", "expired", "review"];

/** Issue fee design 9: the status line of a card payment, from card.payment. */
function phaseText(phase: PayPhase, kind: PayKind): string {
  switch (phase) {
    case "invoiced": return S.payWaiting;
    case "deposited": return S.paySent;
    case "processing": return kind === "issue" ? S.payIssuing : S.payCrediting;
    case "done": return S.payDone;
    case "refunded": return S.payRefunded;
    case "expired": return S.payExpired;
    case "review": return S.payReview;
    case "nothing": return S.payNothingMoved;
    default: return "";
  }
}

/**
 * Issue fee design 3 steps 5-7: the built operation's own lines, the invoice countdown and one passkey prompt
 * (signUserOp sends it through account.submit), then card.payment until the payment settles.
 */
function PayStep({ pay, online, refresh, onReset }: { pay: Paying; online: boolean; refresh: () => void; onReset: () => void }) {
  const { run, running } = useAction();
  const [phase, setPhase] = useState<PayPhase>(pay.built ? "ready" : "invoiced");
  const [supportId, setSupportId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const built = pay.built;
  const counting = !!built && (phase === "ready" || phase === "invoiced");
  const now = useNow(counting);
  const left = built ? Date.parse(built.invoiceExpiresAt) - now : 0;
  const sign = () => run(async () => {
    if (!built) return;
    setError("");
    try { await signUserOp(built); setPhase("invoiced"); }
    catch (e) { setPhase("nothing"); setError(errText(e)); }
  });
  useEffect(() => {
    if (phase === "ready" || phase === "nothing" || DONE_STATES.includes(phase)) return;
    const poll = () => api["card.payment"]({ paymentId: pay.paymentId }).then(r => {
      setSupportId(r.supportId);
      setPhase(r.status);
      if (r.status === "done" || r.status === "refunded") refresh();
    }, () => {});
    const t = setInterval(poll, 5_000); void poll();
    return () => clearInterval(t);
  }, [phase, pay.paymentId, refresh]);
  const L = built?.lines;
  return <div data-pay-step={pay.kind}>
    {L && phase === "ready" && <>
      {L.issueFee !== undefined && <p className="detail-line" data-line="issue-fee"><span>{fill(S.payIssueFee, { amount: toDisplay(L.issueFee) })}</span></p>}
      {L.topupAmount !== undefined && <p className="detail-line" data-line="topup"><span>{fill(S.topupAmount, { amount: toDisplay(L.topupAmount) })}</span></p>}
      {L.hyvraFee !== undefined && L.hyvraFee !== "0" && <p className="detail-line" data-line="hyvra-fee"><span>{fill(S.topupHyvraFee, { pct: pct(pay.hyvraFeeBps ?? 0), amount: toDisplay(L.hyvraFee) })}</span></p>}
      <p className="detail-line" data-line="relay-fee"><span>{fill(S.payRelayFee, { amount: toDisplay(L.relayFee) })}</span></p>
      <p className="detail-line" data-line="total"><strong>{fill(S.payTotal, { amount: toDisplay(L.total) })}</strong></p>
      <p className="field-note">{S.payDirectNote}</p>
      {built && !built.sponsored && <p className="field-note">{S.youPayGas}</p>}
      {built?.notice && <p className="field-note" role="status" data-notice>{built.notice.message}</p>}
    </>}
    {counting && left > 0 && <p className="field-note" data-countdown>{fill(S.payWithin, { time: mmss(left) })}</p>}
    {L && phase === "ready" && <button className="action-primary" disabled={!online || running || left <= 0} onClick={() => void sign()}>{fill(S.payButton, { amount: toDisplay(L.total) })}</button>}
    {phase !== "ready" && <p className="field-note" role="status" data-pay-phase={phase}>{phaseText(phase, pay.kind)}</p>}
    {phase === "review" && supportId && <p className="field-note" data-support-id>{fill(S.paySupportId, { id: supportId })}</p>}
    {(phase === "nothing" || phase === "refunded" || phase === "expired") && <button className="action-secondary" disabled={!online} onClick={onReset}>{S.retry}</button>}
    {error && <p className="form-error" role="alert">{error}</p>}</div>;
}

/** Pays the card invoice of `paymentId` from the account: one recorded build (card.payBuild), shown before signing. */
const buildPay = async (paymentId: string, kind: PayKind, hyvraFeeBps?: number): Promise<Paying> =>
  ({ paymentId, kind, hyvraFeeBps, built: await api["card.payBuild"]({ paymentId }) });
const isPending = (v: unknown): v is PendingIssue => { const s = (v as PendingIssue | null)?.status; return s === "pending_payment" || s === "processing"; };

/**
 * Issue fee design 4: the account pays a top-up invoice itself (Relay to izipay, the Hyvra fee to FeeSplitter in
 * the same operation). The escrow reload form is gone; an old open escrow order keeps its refund button.
 */
export function TopupView({ account, refresh, online }: PanelProps) {
  const { run, running } = useAction();
  const [amount, setAmount] = useState("");
  const [quote, setQuote] = useState<TopupQuote | null>(null);
  const [pay, setPay] = useState<Paying | null>(null);
  const [error, setError] = useState("");
  const card = account.card;
  const frozen = card?.status === "frozen";
  const getQuote = () => run(async () => {
    setError(""); setQuote(null);
    const raw = fromInput(amount);
    if (raw === null) return setError(S.badAmount);
    try { setQuote(await api["card.topupQuote"]({ amount: raw })); } catch (e) { setError(errText(e)); }
  });
  const confirm = () => run(async key => {
    if (!quote || !card) return;
    setError("");
    try {
      // the exact quoted amount and the most the total may reach, not whatever is in the box now
      const t = await api["card.topup"]({ amount: quote.amount, maxTotal: quote.maxTotal }, { key });
      setPay(t.status === "pending_payment" ? await buildPay(t.paymentId, "topup", quote.hyvraFeeBps) : { paymentId: t.paymentId, kind: "topup", built: null });
      setQuote(null); setAmount("");
    } catch (e) { setError(errText(e)); }
  });
  const status = useQuery(() => api["status.public"]());
  const paused = status.state === "ready" && status.data.program.active === "paused";
  const available = money(renderNumber(account.balance.balances.USDC.raw, account.balance.balances.USDC.decimals));
  const reset = useCallback(() => setPay(null), []);
  return <section className="panel"><h2>Reload your card</h2><p>Keep the same card. Move funds from your account when you need them.</p>
    {paused && <p className="field-note" role="status">{S.reloadsPaused} {status.state === "ready" ? status.data.program.note : ""}</p>}
    {frozen && <p className="field-note">{S.frozenCard}</p>}
    {!pay && <form onSubmit={e => { e.preventDefault(); void getQuote(); }}>
      <label>{S.quoteAmount} · {S.usd}<input inputMode="decimal" required value={amount} onChange={e => { setAmount(e.target.value); setQuote(null); }} placeholder="0.00" /></label>
      <p className="field-note">Available: {available} USDC</p>
      <p className="field-note">{S.topupMin}</p>
      <button className="action-secondary" disabled={!online || running || paused || !card}>{S.quoteButton}</button>
    </form>}
    {quote && !pay && <div data-quote>
      <p className="detail-line" data-line="on-card"><span>{fill(S.topupOnCard, { amount: toDisplay(quote.onCard) })}</span></p>
      <p className="detail-line" data-line="izipay-fee"><span>{fill(S.topupIzipayFee, { pct: pct(quote.izipayFeeBps), amount: toDisplay(quote.izipayFee) })}</span></p>
      <p className="detail-line" data-line="network-fee"><span>{fill(S.topupNetworkFee, { amount: toDisplay(quote.networkFee) })}</span></p>
      <p className="detail-line" data-line="hyvra-fee"><span>{fill(S.topupHyvraFee, { pct: pct(quote.hyvraFeeBps), amount: toDisplay(quote.hyvraFee) })}</span></p>
      <p className="detail-line" data-line="relay-fee"><span>{fill(S.payRelayFee, { amount: toDisplay(quote.relayFee) })}</span></p>
      <p className="detail-line" data-line="total"><strong>{fill(S.payTotal, { amount: toDisplay(quote.total) })}</strong></p>
      <p className="field-note">{S.topupEta}</p>
      <button className="action-primary" disabled={!online || running || paused || frozen} onClick={() => void confirm()}>{S.confirmReload}</button></div>}
    {pay && <PayStep pay={pay} online={online} refresh={refresh} onReset={reset} />}
    {error && <p className="form-error" role="alert">{error}</p>}
    <EscrowRefund online={online} /></section>;
}

/**
 * An escrow order opened before direct top-ups (statements.list row kind reload, ref `reload:<id>:<tx>`, status
 * Pending) keeps its refund button; the server refuses one before its deadline (CONFLICT).
 */
function EscrowRefund({ online }: { online: boolean }) {
  const { run, running } = useAction();
  const [error, setError] = useState("");
  const rows = useQuery(() => api["statements.list"]());
  const open = rows.state === "ready" ? rows.data.find(r => r.kind === "reload" && (r.status === "Pending" || r.status === "open") && r.ref) : undefined;
  const orderId = open?.ref?.split(":")[1];
  if (!orderId || !/^\d+$/.test(orderId)) return null;
  const refund = () => run(async key => {
    setError("");
    try { const b = await api["reload.refund"]({ orderId }, { key }); await signUserOp(b); rows.reload(); }
    catch (e) { setError(e instanceof ApiError && e.code === "CONFLICT" ? S.refundNotReady : errText(e)); }
  });
  return <div data-escrow-refund><p className="field-note">{S.refundAvailable}</p>
    <button className="action-secondary" disabled={!online || running} onClick={() => void refund()}>{S.refundButton}</button>
    {error && <p className="form-error" role="alert">{error}</p>}</div>;
}

function AutoReload({ account, refresh, notify, online }: PanelProps) {
  const { run, running } = useAction();
  const caps = useCaps();
  const rule = account.autoreload?.rule ?? null;
  const [floor, setFloor] = useState(rule ? toDisplay(rule.floor) : "25.00");
  const [target, setTarget] = useState(rule ? toDisplay(rule.target) : "100.00");
  const [cap, setCap] = useState(rule ? toDisplay(rule.dailyCap) : "250.00");
  const [maxReload, setMaxReload] = useState(rule ? toDisplay(rule.maxPerReload) : "100.00");
  const [error, setError] = useState("");
  const save = () => run(async key => {
    setError("");
    const f = fromInput(floor, 6, true), t = fromInput(target), c = fromInput(cap), m = fromInput(maxReload);
    if (f === null || t === null || c === null || m === null) return setError(S.badAmount);
    const [F, T, C, M] = [BigInt(f), BigInt(t), BigInt(c), BigInt(m)];
    if (F >= T || C < T - F || M < T - F || M > C) return setError("The target must exceed the floor, and both limits must cover a reload from floor to target. The per-reload limit cannot exceed the daily cap.");
    if (caps && (M > BigInt(caps.perReload) || C > BigInt(caps.perAccountDay))) return setError(S.autoOverCap);
    if (!account.card) return;
    try {
      const built = await withFresh(() => api["autoreload.set"]({ cardId: account.card!.id, floor: f, target: t, dailyCap: c, maxPerReload: m }, { key }));
      await signUserOp(built); notify("Your auto-reload policy has been saved."); refresh();
    } catch (e) { setError(errText(e)); }
  });
  const clear = () => run(async key => {
    setError("");
    try { const built = await withFresh(() => api["autoreload.clear"](undefined, { key })); await signUserOp(built); refresh(); } catch (e) { setError(errText(e)); }
  });
  // issue fee step 10: while the server says auto-reload is off the panel is hidden; an old rule can still be cleared
  if (account.autoreload?.enabled === false) return rule ? <section className="panel full-width" data-autoreload-off><h2>Auto-reload policy</h2>
    <p className="field-note">{S.autoReloadOff}</p>
    <button type="button" className="action-secondary" disabled={!online || running} onClick={() => void clear()}>{S.autoClear}</button>
    {error && <p className="form-error" role="alert">{error}</p>}</section> : null;
  return <section className="panel full-width"><h2>Auto-reload policy</h2><p>Set a balance floor, a target and a daily limit for your card.</p>
    <form onSubmit={e => { e.preventDefault(); void save(); }}><div className="form-row">
      <label>Floor · USDC<input inputMode="decimal" value={floor} onChange={e => setFloor(e.target.value)} required /></label>
      <label>Target · USDC<input inputMode="decimal" value={target} onChange={e => setTarget(e.target.value)} required /></label>
      <label>Daily cap · USDC<input inputMode="decimal" value={cap} onChange={e => setCap(e.target.value)} required /></label>
      <label>Maximum per reload · USDC<input inputMode="decimal" value={maxReload} onChange={e => setMaxReload(e.target.value)} required /></label></div>
      <p className="field-note">Permission applies only to this card and expires after 90 days. Saving renews that period.</p>
      <button className="action-primary" disabled={!online || running || !account.card}>{S.autoSet}</button>
      {rule && <button type="button" className="action-secondary" disabled={!online || running} onClick={() => void clear()}>{S.autoClear}</button>}
      {error && <p className="form-error" role="alert">{error}</p>}</form></section>;
}

export function CardPanels(p: PanelProps) {
  return <div className="workspace-grid"><CardView {...p} /><TopupView {...p} /><AutoReload {...p} /></div>;
}
