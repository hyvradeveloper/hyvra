"use client";

import Link from "next/link";
import Image from "next/image";
import { useEffect, useId, useRef, useState, type Dispatch, type SetStateAction, type ReactNode } from "react";
import { motion, useReducedMotion } from "motion/react";
import { animated, useSpring } from "@react-spring/web";
import { useStill } from "@/hooks/use-motion-off";
import "./dashboard.css";
import { SocialButtons } from "@/components/ui/social-buttons";
import { features as sections, initialAccount, applyAutoReload, isAccount, money, tabs, type Account, type WorkspaceTab } from "./account";
import { WorkspacePanel } from "./panels";

const balances = {
  D: { amount: "125.00", count: 8, period: "Today" },
  W: { amount: "486.25", count: 14, period: "This week" },
  M: { amount: "1,274.50", count: 20, period: "This month" },
};
const assets = {
  HYPE: { network: "Elysium" },
  kHYPE: { network: "Elysium" },
  USDC: { network: "Elysium / HyperCore" },
};

type IconName = "home" | "play" | "balance" | "key" | "card" | "reward" | "search" | "left" | "right" | "menu" | "activity" | "settings";
function Icon({ name }: { name: IconName }) {
  const paths: Record<IconName, ReactNode> = {
    home: <path fill="currentColor" stroke="none" d="M12 3 3 10.5V20a1 1 0 0 0 1 1h5v-6h6v6h5a1 1 0 0 0 1-1v-9.5z"/>,
    play: <path fill="currentColor" stroke="none" d="M7 3.5v17L21 12z"/>,
    balance: <><rect x="3" y="3" width="18" height="18" rx="5"/><path d="m6.5 14 3-3 2.5 2.5 5.5-5"/></>,
    activity: <><rect x="3.5" y="4.5" width="17" height="16" rx="4"/><path d="M8 2.5V6m8-3.5V6M3.5 10h17"/></>,
    settings: <><circle cx="12" cy="12" r="3"/><path d="M12 2.5l1.6 2.4 2.8-.6.8 2.8 2.7 1-.8 2.8L21 12l-1.9 1.9.8 2.8-2.7 1-.8 2.8-2.8-.6L12 21.5l-1.6-2.4-2.8.6-.8-2.8-2.7-1 .8-2.8L3 12l1.9-1.9-.8-2.8 2.7-1 .8-2.8 2.8.6z"/></>,
    key: <><circle cx="8" cy="10" r="5"/><path d="m12 14 7 7m-3-3 3-3m-1 5 3-3"/></>,
    card: <><rect x="3" y="5" width="18" height="14" rx="3"/><path d="M3 10h18m-14 5h4"/></>,
    reward: <><path d="M3 9h18v4H3zM5 13v8h14v-8M12 9v12"/><path d="M12 9c-8 0-6-8-2-5 1 1 2 5 2 5s1-4 2-5c4-3 6 5-2 5Z"/></>,
    search: <><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4.5 4.5"/></>,
    left: <path d="m15 5-7 7 7 7"/>,
    right: <path d="m9 5 7 7-7 7"/>,
    menu: <path d="M4 7h16M4 12h16M4 17h16"/>,
  };
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name]}</svg>;
}

function PanelEntrance({ children }: { children: ReactNode }) {
  const still = useStill();
  const style = useSpring({ from: { opacity: 0, y: 8 }, to: { opacity: 1, y: 0 }, immediate: still, config: { tension: 300, friction: 30, clamp: true } });
  return <animated.div className="dashboard-panels" style={style}>{children}</animated.div>;
}

export function Dashboard() {
  const [range, setRange] = useState<keyof typeof balances>("D");
  const [account, setAccount] = useState<Account>(initialAccount);
  const updateAccount: Dispatch<SetStateAction<Account>> = action => setAccount(previous => applyAutoReload(typeof action === "function" ? action(previous) : action));
  const [ready, setReady] = useState(false);
  const [tab, setTab] = useState<WorkspaceTab>("overview");
  const [message, setMessage] = useState("");
  const asset = account.reward;
  const setAsset = (reward: keyof typeof assets) => { setAccount(a => ({ ...a, reward, rewardMix: undefined, stockReward: undefined })); setMessage(`${reward} selected for the next weekly run.`); };
  const [slide, setSlide] = useState(0);
  const [query, setQuery] = useState("");
  const [searched, setSearched] = useState(false);
  const [railOpen, setRailOpen] = useState(false);
  const [videoError, setVideoError] = useState(false);
  const reduce = useReducedMotion();
  const heading = useId();
  const player = useRef<HTMLVideoElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const episode = sections[slide];
  const balance = balances[range];
  const reward = assets[asset];
  const searchResults = query.trim() ? sections.filter((item) => `${item.title} ${item.label} ${item.description}`.toLowerCase().includes(query.trim().toLowerCase())) : [];
  const changeSlide = (offset: number) => setSlide((i) => (i + offset + sections.length) % sections.length);
  const playVideo = () => {
    dialog.current?.showModal();
    void player.current?.play().catch(() => {});
  };
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
    try { const saved: unknown = JSON.parse(localStorage.getItem("hyvra-account-v1") || "null"); if (isAccount(saved)) setAccount(applyAutoReload({ ...saved, name: /\bjustin\b/i.test(saved.name) ? "" : saved.name, transactions: saved.transactions.map(t => t.id === "HYV-1041" && t.amount === 225 ? { ...t, amount: 211.6 } : t.id === "HYV-1043" ? { ...t, date: "2026-12-01T15:00:00.000Z" } : t) })); } catch { /* Start with the account defaults if storage is unavailable. */ }
    setReady(true);
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  useEffect(() => { if (ready) { try { localStorage.setItem("hyvra-account-v1", JSON.stringify(account)); } catch { /* Browsing remains available without storage. */ } } }, [account, ready]);
  useEffect(() => { if (!message) return; const timer = setTimeout(() => setMessage(""), 5000); return () => clearTimeout(timer); }, [message]);
  const navigate = (next: WorkspaceTab) => { setTab(next); setRailOpen(false); setSearched(false); window.history.pushState(null, "", `#${next}`); window.scrollTo({ top: 0, behavior: "instant" }); };
  useEffect(() => {
    const go = () => {
      const next = location.hash.slice(1);
      setTab(tabs.find(t => t.id === next)?.id ?? "overview");
    };
    go();
    window.addEventListener("hashchange", go);
    window.addEventListener("popstate", go);
    return () => { window.removeEventListener("hashchange", go); window.removeEventListener("popstate", go); };
  }, []);
  const openFeature = (index: number) => {
    setSlide(index);
    setSearched(false);
    setRailOpen(false);
    navigate("technology");
  };

  return (
    <div className="hyvra-dashboard">
      <div className="app">
        <nav className={`rail ${railOpen ? "is-open" : ""}`} aria-label="Dashboard">
          <Link className="logo" href="/" aria-label="Hyvra landing page"><Image src="/hyvra-mark.svg" alt="" width={45} height={45} /></Link>
          {tabs.map((item, i) => <a key={item.id} className={`nav-b ${tab === item.id ? "active" : ""}`} data-more={i > 3 ? true : undefined} href={`#${item.id}`} aria-label={item.label} title={item.label} aria-current={tab === item.id ? "page" : undefined} onClick={e => { e.preventDefault(); navigate(item.id); }}><Icon name={item.icon as IconName} /><span className="nav-tip">{item.label}</span></a>)}
          <div className="rule" />
          <button className="nav-b" data-more aria-label="Play walkthrough" onClick={playVideo}><Icon name="play" /></button>
          <div className="sp" />
          <Link className="nav-b out" href="/" aria-label="Back to landing page"><Icon name="left" /></Link>
          <button className="nav-b nav-b--menu" type="button" aria-label="Show dashboard navigation" aria-expanded={railOpen} onClick={() => setRailOpen(!railOpen)}><Icon name="menu" /></button>
        </nav>

        <main className="main">
          <header className="top">
            <div><h1>{tab === "overview" ? "Hyvra Dashboard" : tabs.find(t => t.id === tab)?.label}</h1><p className="sub">{account.name ? `Welcome back, ${account.name}.` : "Welcome back."}</p></div>
            <div className="tools">
              <form className="search" role="search" onSubmit={(e) => { e.preventDefault(); setSearched(true); }}>
                <Icon name="search" />
                <input value={query} onFocus={() => setSearched(!!query.trim())} onChange={(e) => { setQuery(e.target.value); setSearched(!!e.target.value.trim()); }} onKeyDown={(e) => { if (e.key === "Escape") setSearched(false); }} placeholder="Find a feature" aria-label="Find a feature" />
                {searched && <div className="search-results">
                  {!searchResults.length && <p>No features match your search.</p>}
                  {searchResults.map((result) => <button key={result.title} type="button" onClick={() => openFeature(sections.indexOf(result))}>{result.title}</button>)}
                </div>}
              </form>
              <SocialButtons className="dashboard-socials" />
              <Link className="upg" href="/">Home</Link>
            </div>
          </header>

          <PanelEntrance key={tab}>{tab !== "overview" ? <WorkspacePanel key={`${tab}-${ready}`} tab={tab} account={account} update={updateAccount} notify={setMessage} /> : <><div className="rowA">
            <section className="card hero" aria-labelledby="walkthrough-title">
              <div className="hero-photo" aria-hidden="true" />
              <Image className="video-card-mark" src="/hyvra-mark.svg" alt="" width={42} height={42} />
              <h2 id="walkthrough-title">Meet Hyvra<br />Neobank.</h2>
              <button className="play" aria-label="Play 20-second Hyvra walkthrough" onClick={playVideo}><Icon name="play" /></button>
              <div className="explore">Watch walkthrough</div>
              <div className="join"><p>One virtual card. Weekly cashback.</p><small>20-second product walkthrough</small></div>
              <button className="trial" onClick={() => openFeature(0)}>Explore the technology <i><Icon name="right" /></i></button>
            </section>

            <section className="card hydra" id="balance" aria-labelledby="balance-title">
              <h3 id="balance-title">Account balance</h3>
              <p>Your USDC balance in your smart account on Elysium.</p>
              <span className="well">{balance.period}</span>
              <div className="cups" aria-hidden="true">
                {Array.from({ length: 24 }, (_, i) => (
                  <motion.span key={i} className="balance-cell" animate={{ opacity: i < balance.count ? 1 : 0.24 }} transition={{ duration: reduce ? 0 : 0.25 }}>
                    <Icon name="card" />
                  </motion.span>
                ))}
              </div>
              <div className="big" aria-live="polite"><b>{money(account.balance)}</b><span>USDC</span></div>
              <div className="rng" role="group" aria-label="Balance period">
                {(["D", "W", "M"] as const).map((value) => <button key={value} aria-label={balances[value].period} aria-pressed={range === value} onClick={() => setRange(value)}>{value}</button>)}
              </div>
            </section>
          </div>

          <div className="rowB">
            <section className="card sleep" id="technology" aria-labelledby="technology-title">
              <span className="chip"><Icon name="key" /></span>
              <h3 id="technology-title">How Hyvra works</h3>
              <div className="sbox" aria-live="polite">
                <span className="tag">{episode.label}</span>
                <h4>{episode.title}</h4>
                <p>{episode.description}</p>
              </div>
              <div className="pg"><span>{slide + 1}<small>/{sections.length}</small></span><div>
                <button aria-label="Previous feature" onClick={() => changeSlide(-1)}><Icon name="left" /></button>
                <button aria-label="Next feature" onClick={() => changeSlide(1)}><Icon name="right" /></button>
              </div></div>
            </section>

            <section className="card cal" id="rewards" aria-labelledby="rewards-title">
              <div className="hd"><span className="chip"><Icon name="reward" /></span><h3 id="rewards-title">Weekly cashback</h3></div>
              <div className="sr"><span>Accrued value</span><span>{reward.network}</span></div>
              <div className="cb" aria-live="polite">{money(account.transactions.filter(t => t.category === "Cashback").reduce((sum,t) => sum + t.amount, 0))}<small> USDC</small></div>
              <div className="bars" aria-hidden="true">{Array.from({ length: 30 }, (_, i) => <i key={i} className={i < (asset === "USDC" ? 25 : asset === "kHYPE" ? 18 : 21) ? "on" : ""} />)}</div>
              <div className="mac reward-choice" role="group" aria-label="Reward asset">
                {(Object.keys(assets) as (keyof typeof assets)[]).map((item) => <button key={item} aria-pressed={!account.rewardMix && !account.stockReward && asset === item} onClick={() => setAsset(item)}>{item}</button>)}
              </div>
            </section>

            <section className="card wt" aria-labelledby="card-title">
              <div className="hd"><span className="chip"><Icon name="card" /></span><h3 id="card-title">Virtual card</h3></div>
              <div className="sr2"><span>Reload policy</span><span>{account.autoReload ? "Enabled" : "Opt-in"}</span></div>
              <svg className="spark" viewBox="0 0 351 116" fill="none" strokeLinecap="round" aria-hidden="true">
                <path d="M8 74c27-24 52-66 73-60 29 8 44 76 94 90 40 8 60-24 87-44 28-22 58-20 81 0" stroke="#838180" opacity=".68" strokeWidth="10" />
                <path d="M8 68c37-28 77-28 112-6 30 18 50-24 85-42 35-15 70 20 95 42 20 16 35 18 43 16" stroke="#bfc2bb" opacity=".8" strokeWidth="8" />
                <circle cx="81" cy="14" r="6" fill="#656963" />
              </svg>
              <div className="kg">{account.target}<small>USDC</small></div>
              <div className="wr">Target balance<br />Auto-reload<button type="button" onClick={() => navigate("cards")}>Manage card</button></div>
            </section>
          </div></>}</PanelEntrance>
        </main>
      </div>
      <dialog ref={dialog} className="hyvra-dialog video-dialog" aria-labelledby={heading}
        onClose={() => player.current?.pause()}
        onClick={(event) => { if (event.target === dialog.current) dialog.current?.close(); }}>
        <div className="hyvra-dialog-inner">
          <div className="video-heading"><h2 id={heading}>Hyvra Neobank walkthrough</h2><form method="dialog"><button className="hyvra-dialog-close" autoFocus>Close</button></form></div>
          <video ref={player} controls playsInline preload="none" poster="/media/walkthrough-poster.webp" onError={() => setVideoError(true)}>
            <source src="/media/hyvra-walkthrough.mp4?v=usdc-voice-5" type="video/mp4" />
          </video>
          {videoError && <p role="status">The video could not load. Read the transcript below.</p>}
          <details><summary>Transcript</summary><p>Hyvra is building one virtual card you can reload. Sign in with a passkey and manage a USDC balance on Elysium. Reloads are designed to settle or refund. Choose weekly cashback in HYPE, or route USDC to your linked HyperCore account.</p></details>
        </div>
      </dialog>
      {message && <div className="account-toast" role="status">{message}<button onClick={() => setMessage("")} aria-label="Dismiss notification">×</button></div>}
    </div>
  );
}

