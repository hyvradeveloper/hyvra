import Link from 'next/link';
// Cursor, case sheet, footer (inside the eagle's eye) and the preloader.
import {useEffect, useRef, useState} from 'react';
import {animated, useSpring} from '@react-spring/web';
import {useStill} from '@/hooks/use-motion-off';
import {sound} from '../audio';
import {BRAND, CASES} from '../content';
import {store} from '../store';
import {Star, useUI} from './Chrome';
import {ContourPlan} from './Summits';
import {BrandMark, rich} from './Rich';

export function Cursor() {
  const ui = useUI();
  const ref = useRef<HTMLDivElement>(null);
  const [touch, setTouch] = useState(() => matchMedia('(hover: none), (pointer: coarse), (max-width: 900px)').matches);
  useEffect(()=>{
    const query=matchMedia('(hover: none), (pointer: coarse), (max-width: 900px)');
    const update=()=>setTouch(query.matches);
    query.addEventListener('change',update);
    return ()=>query.removeEventListener('change',update);
  },[]);
  const still = useStill();
  useEffect(() => {
    if (touch || still) return;
    let x = innerWidth / 2, y = innerHeight / 2, cx = x, cy = y, raf = 0;
    let moved = false, last = performance.now();
    const mv = (e: PointerEvent) => {
      x = e.clientX; y = e.clientY;
      if (!moved) { cx=x; cy=y; moved=true; document.body.classList.add('has-cursor'); if(ref.current) ref.current.style.opacity='1'; }
    };
    const loop = () => {
      raf = requestAnimationFrame(loop);
      const now = performance.now(), k = 1-Math.exp(-22*Math.min(.05,(now-last)/1000)); last=now;
      if (!moved || document.hidden) return;
      cx += (x - cx) * k;
      cy += (y - cy) * k;
      if (ref.current) ref.current.style.transform = `translate3d(${cx}px, ${cy}px, 0)`;
    };
    addEventListener('pointermove', mv);
    loop();
    return () => (cancelAnimationFrame(raf), removeEventListener('pointermove', mv), document.body.classList.remove('has-cursor'));
  }, [touch, still]);
  if (touch || still) return null;
  const pre = ui.loaded && !ui.started;
  const cs = ui.hoverCase >= 0 ? CASES[ui.hoverCase] : null;
  const pill = pre || !!cs;
  const label = pre ? 'Click to begin' : cs ? cs.client : '';
  return (
    <div ref={ref} className="pointer-events-none fixed left-0 top-0 z-[60]" style={{transform: 'translate3d(-100px,-100px,0)',opacity:0}}>
      <div
        className={`glass absolute flex -translate-x-1/2 -translate-y-1/2 items-center overflow-hidden rounded-full text-[var(--fg)] transition-[width,height,background-color,opacity] duration-500 ${ui.openCase >= 0 ? 'opacity-0' : 'opacity-100'}`}
        style={{width: pill ? (pre ? 174 : Math.max(150, label.length * 9.5 + 70)) : ui.linkHover ? 36 : 58, height: pill ? 46 : ui.linkHover ? 36 : 58, backgroundColor: ui.linkHover ? 'rgb(255 255 255 / 0.3)' : undefined}}
      >
        <span className={`absolute top-1/2 -translate-y-1/2 transition-all duration-500 ${pill ? 'left-[18px]' : 'left-1/2 -translate-x-1/2'}`}>
          <Star size={20} />
        </span>
        <span className={`whitespace-nowrap pl-[40px] pr-[18px] text-[16px] tracking-[-0.02em] transition-all duration-500 ${pill ? 'opacity-100 blur-0 delay-200' : 'opacity-0 blur-sm'}`}>
          {label}
          {cs && <span className="serif ml-2 opacity-70">view</span>}
        </span>
      </div>
    </div>
  );
}

export function CaseSheet() {
  const ui = useUI();
  const dialog = useRef<HTMLDialogElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const previous = useRef<HTMLElement | null>(null);
  const still = useStill();
  const open = ui.openCase >= 0;
  const cs = CASES[ui.openCase];
  const [style, api] = useSpring(() => ({opacity:1,y:0}));
  useEffect(() => {
    const node = dialog.current;
    if (!node) return;
    if (open && !node.open) {
      previous.current = document.activeElement as HTMLElement;
      node.showModal();
    } else if (!open && node.open) {
      node.close();
      previous.current?.focus({preventScroll:true});
    }
  }, [open]);
  useEffect(() => {
    if (ui.openCase < 0) return;
    body.current?.scrollTo({top:0});
    api.start({from:{opacity:0,y:6},to:{opacity:1,y:0},reset:true,immediate:still,config:{tension:300,friction:30,clamp:true}});
  }, [ui.openCase, api, still]);
  const close = () => store.set({openCase:-1,hoverCase:-1,linkHover:false});
  return <dialog ref={dialog} className="aerie-chapter-dialog" data-lenis-prevent aria-label="Architecture chapters" onCancel={close} onClose={close} onClick={e => {e.stopPropagation(); if(e.target===dialog.current) close();}}>
    <div className="aerie-chapter-shell">
      <div className="aerie-chapter-header">
        <label>Read chapters<select aria-label="Choose architecture chapter" value={Math.max(0,ui.openCase)} onChange={e=>store.set({openCase:Number(e.target.value)})}>{CASES.map((c,i)=><option key={c.id} value={i}>{String(i+1).padStart(2,'0')} · {c.client}</option>)}</select></label>
        <button type="button" onClick={close} autoFocus>Close</button>
      </div>
      <div ref={body} className="aerie-chapter-scroll" data-lenis-prevent>
        {cs && <animated.article style={style} className="aerie-chapter-article" aria-live="polite">
          <div className="aerie-chapter-art"><ContourPlan seed={ui.openCase+1} size={240}/><BrandMark size={32}/></div>
          <div className="aerie-chapter-copy">
            <p className="aerie-eyebrow">{cs.client} · {cs.year}</p>
            <h2 className="serif">{cs.title}</h2>
            <p className="aerie-chapter-role">{cs.role}</p>
            <p className="aerie-chapter-summary">{cs.summary}</p>
            <dl className="aerie-chapter-facts">{cs.facts.map(([label,value])=><div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
          </div>
        </animated.article>}
      </div>
      <div className="aerie-chapter-pager" role="group" aria-label="Chapter navigation">
        <button disabled={ui.openCase<=0} onClick={()=>store.set({openCase:ui.openCase-1})}>Previous</button>
        <span aria-live="polite">{Math.max(0,ui.openCase)+1} / {CASES.length}</span>
        <button disabled={ui.openCase===CASES.length-1} onClick={()=>store.set({openCase:ui.openCase+1})}>Next</button>
      </div>
    </div>
  </dialog>;
}

export function Footer({onJump}: {onJump: (t: number) => void}) {
  const ui = useUI();
  const mark = useRef<HTMLDivElement>(null);
  useEffect(
    () =>
      store.onFrame(({pupil}) => {
        if (mark.current) {
          mark.current.style.left = `${pupil[0] * 100}%`;
          mark.current.style.top = `${(1 - pupil[1]) * 100}%`;
        }
      }),
    [],
  );
  const on = ui.footer;
  const c = {i: 0};
  const lift = () => (store.set({linkHover: true}), sound.hover());
  const drop = () => store.set({linkHover: false});
  return (
    <footer className={`fixed inset-0 z-[9] text-white ${on ? 'on pointer-events-auto' : 'pointer-events-none'}`} aria-hidden={!on} inert={!on}>
      <div ref={mark} className="absolute -translate-x-1/2 -translate-y-1/2">
        <div className={`transition-all duration-[1400ms] ${on ? 'scale-100 opacity-100 blur-0' : 'scale-50 opacity-0 blur-md'}`}>
          <BrandMark size={Math.min(110, innerWidth * 0.2)} />
        </div>
      </div>
      <div className="absolute inset-x-0 top-[17vh] text-center">
        <p className="text-[clamp(20px,2.2vw,32px)] leading-[1.15] tracking-[-0.03em]">
          <span className="line">{rich('Your next chapter', c)}</span>
          <span className="line">{rich('*starts here.*', c)}</span>
        </p>
      </div>
      <div className="absolute inset-x-0 bottom-[19vh] text-center">
        <Link href="/dashboard/" onMouseEnter={lift} onMouseLeave={drop} className="inline-block text-[clamp(32px,4.6vw,66px)] font-medium tracking-[-0.05em]">
          {rich(BRAND.email, c)}
        </Link>
      </div>
      <div className={`absolute inset-x-0 bottom-[clamp(20px,3vh,30px)] flex flex-col items-center justify-between gap-4 px-[clamp(20px,3.75vw,54px)] text-[15px] transition-opacity delay-700 duration-1000 md:flex-row ${on ? 'opacity-100' : 'opacity-0'}`}>
        <span className="order-3 text-white/55 md:order-1">© 2026 Hyvra Neobank</span>
        <span className="order-1 flex gap-8 md:order-2 md:pl-[110px]">
          {['Home', 'Dashboard'].map((s) => (
            <Link key={s} href={s === 'Home' ? '/' : '/dashboard/'} onMouseEnter={lift} onMouseLeave={drop} className="text-white/85 hover:text-white">
              {s}
            </Link>
          ))}
        </span>
        <button onClick={() => onJump(0)} onMouseEnter={lift} onMouseLeave={drop} className="order-2 flex items-center gap-2 text-white/85 hover:text-white md:order-3">
          Back to the clouds <span aria-hidden>↑</span>
        </button>
      </div>
    </footer>
  );
}

export function Preloader() {
  const ui = useUI();
  const still = useStill();
  const style = useSpring({opacity:ui.loaded?0:1,immediate:still,config:{tension:240,friction:30,clamp:true}});
  return <animated.div className="preloader fixed inset-0 z-[100] grid place-items-center" style={{...style,pointerEvents:ui.loaded?'none':'auto'}} aria-hidden={ui.loaded}>
    <div className="aerie-loading-mark"><BrandMark size={42}/><span>Hyvra Neobank</span></div>
  </animated.div>;
}
