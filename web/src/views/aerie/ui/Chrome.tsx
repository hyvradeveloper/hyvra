import Link from 'next/link';
// Fixed chrome: header, hero headline, sound toggle, "Call the eagle", scroll hint, the touch start button.
import {useEffect, useRef, useState, useSyncExternalStore} from 'react';
import {sound} from '../audio';
import {BRAND} from '../content';
import {store} from '../store';
import {BrandMark, PixelIcon, rich} from './Rich';

export const useUI = () => useSyncExternalStore(store.subscribe, store.get, store.get);

const hoverOn = () => {
  store.set({linkHover: true});
  sound.hover();
};
const hoverOff = () => store.set({linkHover: false});

export function Header({onJump}: {onJump: (t: number) => void}) {
  const ui = useUI();
  const [menuOpen, setMenuOpen] = useState(false);
  return (
    <header inert={!ui.loaded} className={`fixed inset-x-0 top-0 aerie-header z-20 flex items-center justify-between px-[clamp(20px,3.75vw,54px)] pt-[clamp(20px,2.6vw,38px)] transition-opacity duration-700 ${ui.loaded ? 'opacity-100' : 'opacity-0'}`}>
      <Link href="#" onClick={(e) => (e.preventDefault(), onJump(0))} onMouseEnter={hoverOn} onMouseLeave={hoverOff} className="flex items-center gap-[10px] text-[var(--fg)] transition-colors duration-700" aria-label="Hyvra — back to the top">
        <BrandMark size={28} />
        <span className="text-[26px] font-bold leading-none tracking-[-0.06em]">{BRAND.name}</span>
        <span className="serif mt-[3px] text-[19px] leading-none opacity-80">{BRAND.tagline}</span>
      </Link>
      <nav aria-label="A closer look" className={`aerie-navigation ${menuOpen ? "is-open" : ""}`}>
        {[
          ['Principles', 10.6],
          ['Architecture', 14.25],
          ['Next steps', 19.97],
        ].map(([label, t]) => (
          <button
            key={label}
            onClick={() => { setMenuOpen(false); onJump(t as number); }}
            onMouseEnter={hoverOn}
            onMouseLeave={hoverOff}
            className="group relative px-[9px] py-[4px] text-[17px] tracking-[-0.02em] text-[var(--fg)] transition-colors duration-700"
          >
            {label}
            <span className="absolute inset-x-[9px] -bottom-[2px] h-px origin-center scale-x-0 bg-[linear-gradient(90deg,transparent,currentColor,transparent)] transition-transform duration-500 group-hover:scale-x-100" />
          </button>
        ))}
        <Link href="/" className="aerie-nav-link">Home</Link><Link href="/dashboard/" className="aerie-nav-link">Dashboard</Link>
      </nav>
      <button className="aerie-mobile-link glass" aria-expanded={menuOpen} aria-label="A closer look navigation" onClick={() => setMenuOpen(!menuOpen)}>{menuOpen ? "Close" : "Menu"}<BrandMark size={18}/></button>
    </header>
  );
}

export function Hero() {
  const ui = useUI();
  const on = ui.loaded && !ui.started;
  const c = {i: 0};
  return (
    <div className={`pointer-events-none aerie-intro-copy fixed inset-x-0 bottom-0 z-[7] ${on ? 'on' : ''}`} aria-hidden={!on}>
      <div className="relative px-[3vw] pb-[2.2vw]">
        <h2 className="hero-h2 mb-[-3.2vw] ml-[7vw] text-[var(--fg)]">
          <span className="line">{rich('Understand', c)}</span>
          <span className="line ml-[5.4vw]">
            {rich('*what* comes', c)}
          </span>
        </h2>
        <h1 className="hero-h1 translate-x-[8vw]">{rich('behind it.', c)}</h1>
      </div>
    </div>
  );
}

export function TouchStart() {
  const ui = useUI();
  if (!ui.loaded || ui.started) return null;
  return (
    <button onClick={() => store.actions.start()} className="aerie-touch-start glass fixed bottom-[10vh] left-1/2 z-30 flex h-[56px] w-[calc(100%-40px)] max-w-[360px] -translate-x-1/2 items-center justify-between rounded-full px-[18px] text-[17px] tracking-[-0.02em] text-[var(--fg)] md:hidden">
      <Star /> Tap to begin <Star />
    </button>
  );
}

export const Star = ({size = 18}: {size?: number}) => <BrandMark size={size} />;

export function SoundButton() {
  const ui = useUI();
  const toggle = () => {
    const on = !ui.soundOn;
    sound.start();
    sound.setOn(on);
    store.set({soundOn: on});
  };
  return (
    <button
      onClick={toggle}
      onMouseEnter={hoverOn}
      onMouseLeave={hoverOff}
      aria-label={ui.soundOn ? 'Mute sound' : 'Play sound'}
      className={`glass fixed bottom-[clamp(18px,2.6vw,26px)] left-[clamp(20px,3.75vw,54px)] z-20 grid h-[48px] w-[48px] place-items-center rounded-full text-[var(--fg)] transition-opacity duration-700 ${ui.started ? 'opacity-100' : 'pointer-events-none opacity-0'}`}
    >
      <span className="flex h-[14px] items-end gap-[2px]">
        {[0, 1, 2, 3, 4].map((i) => (
          <span
            key={i}
            className="w-[2px] origin-bottom bg-current"
            style={{height: 14, transform: 'scaleY(0.2)', animation: ui.soundOn ? `bars ${0.7 + i * 0.13}s ease-in-out ${i * 0.09}s infinite` : 'none'}}
          />
        ))}
      </span>
    </button>
  );
}

export function CallButton() {
  const ui = useUI();
  const label = 'Explore the flight';
  const fire = () => {
    store.actions.call();
    sound.cry();
  };
  return (
    <button
      onClick={fire}
      onMouseEnter={hoverOn}
      onMouseLeave={hoverOff}
      className={`aerie-flight glass fixed bottom-[clamp(18px,2.6vw,26px)] right-[clamp(20px,2.6vw,37px)] z-20 flex h-[46px] items-center gap-[12px] rounded-full pl-[18px] pr-[20px] text-[17px] tracking-[-0.02em] text-[var(--fg)] transition-all duration-500 ${ui.callVisible ? 'opacity-100' : 'pointer-events-none translate-y-2 opacity-0'}`}
    >
      <PixelIcon name="eagle" size={22} />
      <span>{label}</span>
    </button>
  );
}

export function ScrollHint() {
  const ui = useUI();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => store.onFrame(({t}) => ref.current && (ref.current.style.opacity = String(store.get().started ? Math.max(0, 1 - t / 0.12) : 0))), []);
  return (
    <div ref={ref} className="pointer-events-none fixed bottom-[clamp(22px,2.6vw,30px)] left-1/2 z-20 -translate-x-1/2 text-[16px] tracking-[-0.01em] text-[var(--fg)] opacity-0" aria-hidden={!ui.started}>
      Scroll to explore
      <span className="absolute -bottom-[6px] left-1/2 h-px w-[140%] -translate-x-1/2 bg-[linear-gradient(90deg,transparent,currentColor,transparent)] opacity-40" />
    </div>
  );
}

export function ChapterButton() {
  const ui = useUI();
  return ui.loaded ? <button className="glass aerie-chapters" onClick={() => store.set({openCase: 0})} aria-label="Read architecture chapters">Read chapters <BrandMark size={18}/></button> : null;
}
