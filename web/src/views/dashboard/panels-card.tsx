"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Image from "next/image";
import { S } from "@/content/new-strings";
import { fromInput, renderNumber, toDisplay } from "@/lib/api/amounts";
import { api, ApiError } from "@/lib/api/client";
import type { CardCodes, CardDetails, QuoteView } from "@/lib/api/types";
import { signUserOp } from "@/lib/passkey";
import { money } from "./account";
import { errText, useCaps, withFresh, type PanelProps } from "./common";
import { useAction, useQuery, type ReloadPhase } from "./state";

export const STALE_MS = 20 * 60_000;
const PHASE_TEXT: Record<ReloadPhase, string> = { quoting: S.loading, signing: S.signing, pending: S.pending, filled: S.filled, refunded: S.refunded, failed: S.failed };

const TYPE_LABEL: Record<string, string> = { mastercard_online: S.cardTypeOnline, mastercard_applepay: S.cardTypeApplePay };
const typeLabel = (t: string) => TYPE_LABEL[t] ?? t;
const group4 = (n: string) => n.replace(/(\d{4})(?=\d)/g, "$1 ");

/**
 * BACKLOG 108: the card's email OTP and Apple Pay code. Every card shares one cardholder inbox, so the codes show
 * here, on demand only (each refresh is one supplier read). Component state only: gone on unmount.
 */
function CardCode({ applePay, online }: { applePay: boolean; online: boolean }) {
  const [state, setState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [codes, setCodes] = useState<CardCodes["codes"]>([]);
  const [error, setError] = useState("");
  const load = async (kind: "card.otp" | "card.applePayCode") => {
    setState("loading"); setError("");
    try { const r = await api[kind](undefined, { noStore: true }); setCodes(r.codes); setState("ready"); }
    catch (e) { setCodes([]); setError(errText(e)); setState("error"); }
  };
  const latest = codes[0];
  return <div className="card-code" data-card-code><h3>{S.cardCodeTitle}</h3><p className="field-note">{S.cardCodeHelp}</p>
    <button className="action-secondary" disabled={!online || state === "loading"} onClick={() => void load("card.otp")}>{S.cardCodeRefresh}</button>
    {applePay && <button className="action-secondary" disabled={!online || state === "loading"} onClick={() => void load("card.applePayCode")}>{S.cardCodeApplePay}</button>}
    {!online && <p className="field-note" role="status">{S.cardCodeOffline}</p>}
    {state === "loading" && <p className="field-note" role="status">{S.loading}</p>}
    {state === "ready" && !latest && <p className="field-note" role="status">{S.cardCodeNone}</p>}
    {state === "ready" && latest && <div className="detail-line"><span>{latest.receivedAt ? `${S.cardCodeReceived} ${new Date(latest.receivedAt).toLocaleTimeString()}` : S.cardCodeTitle}</span><strong data-code>{latest.code}</strong></div>}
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
  const create = (key: string) => api["card.create"](chosen ? { cardType: chosen } : undefined, { key }).then(v => { setNotice(v.notice ?? ""); return v; });
  if (!card) return <section className="panel"><h2>Virtual card</h2>
    {offered.length > 1 && <fieldset className="card-types"><legend>{S.cardTypeLabel}</legend>
      {offered.map(t => <label key={t}><input type="radio" name="card-type" value={t} checked={chosen === t} onChange={() => setPick(t)} /> {typeLabel(t)}</label>)}</fieldset>}
    <button className="action-primary" disabled={!online || running} onClick={() => void act(create)}>{S.getCard}</button>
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

export function ReloadView({ account, refresh, online }: PanelProps) {
  const { run, running } = useAction();
  const [amount, setAmount] = useState("");
  const [quote, setQuote] = useState<QuoteView | null>(null);
  const [phase, setPhase] = useState<ReloadPhase | null>(null);
  const [orderId, setOrderId] = useState<string | null>(null);
  const [since, setSince] = useState(0);
  const [stale, setStale] = useState(false);
  const [buildNotice, setBuildNotice] = useState("");
  const [error, setError] = useState("");
  const card = account.card;
  const frozen = card?.status === "frozen";
  const getQuote = () => run(async () => {
    setError(""); setQuote(null);
    const raw = fromInput(amount);
    if (raw === null) return setError(S.badAmount);
    try { setQuote(await api["reload.quote"]({ amount: raw })); } catch (e) { setError(errText(e)); }
  });
  const confirm = () => run(async key => {
    if (!quote || !card) return;
    setError(""); setBuildNotice(""); setPhase("signing");
    try {
      // the exact quoted amount, not whatever is in the box now
      const built = await api["reload.build"]({ cardId: card.id, amount: quote.amount }, { key });
      setBuildNotice(built.notice?.message ?? "");
      await signUserOp(built);
      setOrderId(built.orderRef ?? null); setSince(Date.now()); setStale(false); setPhase("pending"); setQuote(null); setAmount("");
    } catch (e) { setPhase("failed"); setError(errText(e)); }
  });
  useEffect(() => {
    if (phase !== "pending" || !orderId) return;
    const poll = () => api["reload.status"]({ orderRef: orderId }).then(r => {
      if (r.status === "filled") { setPhase("filled"); refresh(); }
      else if (r.status === "refunded") { setPhase("refunded"); refresh(); }
      setStale(Date.now() - since > STALE_MS);
    }, () => { setStale(Date.now() - since > STALE_MS); });
    const t = setInterval(poll, 10_000); void poll();
    return () => clearInterval(t);
  }, [phase, orderId, since, refresh]);
  const refund = () => run(async key => {
    if (!orderId) return;
    try { const b = await api["reload.refund"]({ orderRef: orderId }, { key }); await signUserOp(b); setStale(false); } catch (e) { setError(e instanceof ApiError && e.code === "CONFLICT" ? S.refundNotReady : errText(e)); }
  });
  const status = useQuery(() => api["status.public"]());
  const paused = status.state === "ready" && status.data.program.active === "paused";
  const noGas = quote ? !quote.sponsored : false;
  const available = money(renderNumber(account.balance.balances.USDC.raw, account.balance.balances.USDC.decimals));
  return <section className="panel"><h2>Reload your card</h2><p>Keep the same card. Move funds from your account when you need them.</p>
    {paused && <p className="field-note" role="status">{S.reloadsPaused} {status.state === "ready" ? status.data.program.note : ""}</p>}
    {frozen && <p className="field-note">{S.frozenCard}</p>}
    <form onSubmit={e => { e.preventDefault(); void getQuote(); }}>
      <label>Amount · USDC<input inputMode="decimal" required value={amount} onChange={e => { setAmount(e.target.value); setQuote(null); }} placeholder="0.00" /></label>
      <p className="field-note">Available: {available} USDC</p>
      <button className="action-secondary" disabled={!online || running || paused || !card}>{S.quoteButton}</button>
    </form>
    {quote && <div data-quote>
      <div className="detail-line"><span>{S.quoteAmount}</span><strong>{toDisplay(quote.amount)} USDC</strong></div>
      <div className="detail-line"><span>{S.quoteFee}</span><strong>{toDisplay(quote.fee)} USDC</strong></div>
      <div className="detail-line"><span>{S.quoteTotal}</span><strong>{toDisplay(quote.total)} USDC</strong></div>
      {quote.amountOnCard !== undefined && <>
        <div className="detail-line"><span>{S.quoteCardFee} ({(quote.cardFeeBps ?? 0) / 100}%)</span><strong>{toDisplay(quote.cardFee ?? "0")} {S.usd}</strong></div>
        {quote.relayFee !== undefined && quote.relayFee !== "0" && <div className="detail-line" data-relay-fee><span>{S.quoteRelayFee}</span><strong>{toDisplay(quote.relayFee)} USDC</strong></div>}
        <div className="detail-line"><span>{S.quoteNetworkFee}</span><strong>{toDisplay(quote.networkFee ?? "0")} {S.usd}</strong></div>
        <div className="detail-line" data-on-card><span>{S.quoteOnCard}</span><strong>{toDisplay(quote.amountOnCard)} {S.usd}</strong></div></>}
      {noGas && <p className="field-note">{S.youPayGas}</p>}
      <button className="action-primary" disabled={!online || running || paused} onClick={() => void confirm()}>{S.confirmReload}</button></div>}
    {buildNotice && <p className="field-note" role="status" data-notice>{buildNotice}</p>}
    {phase && <p className="field-note" role="status" data-phase={phase}>{PHASE_TEXT[phase]}</p>}
    {phase === "pending" && stale && <div><p className="field-note">{S.refundAvailable}</p><button className="action-secondary" disabled={!online || running} onClick={() => void refund()}>{S.refundButton}</button></div>}
    {error && <p className="form-error" role="alert">{error}</p>}</section>;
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
  return <div className="workspace-grid"><CardView {...p} /><ReloadView {...p} /><AutoReload {...p} /></div>;
}
