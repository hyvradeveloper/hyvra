"use client";
import Lenis from 'lenis';
import {useEffect, useRef, useState} from 'react';
import {sound, type Act} from './audio';
import {Engine} from './engine/Engine';
import {clamp} from './engine/math';
import {progressToT, SCROLL_VH, tToProgress} from './engine/timeline';
import {store} from './store';
import './aerie.css';
import {Beats} from './ui/Beats';
import {CallButton, ChapterButton, Header, Hero, ScrollHint, TouchStart} from './ui/Chrome';
import {CaseSheet, Cursor, Footer, Preloader} from './ui/Overlays';
import {MobileFlight, useCompactFlight} from './ui/MobileFlight';
import {Principles} from './ui/Principles';
import {SummitLabels} from './ui/Summits';

const INK = [32, 34, 31];
const actAt = (t: number): Act => (t < 4.3 ? 'day' : t < 8.2 ? 'gold' : t < 18.75 ? 'night' : 'aurora');

export default function App() {
  const compact = useCompactFlight();
  const [sceneUnavailable, setSceneUnavailable] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const jumpRef = useRef<(t: number) => void>(() => {});

  useEffect(() => {
    const canvas = canvasRef.current!;
    const page = canvas.closest<HTMLElement>(".hyvra-aerie")!;
    store.set({loaded:false,loadP:0,started:false,openCase:-1,hoverCase:-1,footer:false,callVisible:false,soundOn:false,linkHover:false,acts:"light"});
    const markReady=()=>{page.dataset.ready='true';window.dispatchEvent(new Event('hyvra:page-ready'));};
    const fallback=()=>{setSceneUnavailable(true);store.set({loaded:true,loadP:1});markReady();};
    let engine: Engine;
    try { engine=new Engine(canvas); } catch { fallback();return; }
    history.scrollRestoration = 'manual';
    window.scrollTo(0, 0);
    const lenis = new Lenis({lerp: 0.14, wheelMultiplier: 0.85, touchMultiplier: 1.15, syncTouch: true, syncTouchLerp: 0.22});
    lenis.stop();
    const maxScroll = () => Math.max(1, document.documentElement.scrollHeight - innerHeight);
    lenis.on('scroll', () => {
      const p = clamp(lenis.scroll / maxScroll());
      engine.setScroll(p, progressToT(p));
    });
    let raf = 0;
    const tick = (time: number) => {
      lenis.raf(time);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);

    // start: click/tap (with sound) or the first wheel/keys (silent)
    const engineStart = store.actions.start;
    const begin = (withSound: boolean) => {
      const st = store.get();
      if (!st.loaded || st.started || st.openCase >= 0) return;
      engineStart();
      lenis.start();
      if (withSound) {
        sound.start();
        sound.setOn(true);
        store.set({soundOn: true});
      }
    };
    store.actions.start = () => begin(false);
    const onClick = (event: MouseEvent) => {
      if (event.target instanceof Element && event.target.closest("button,a,input,select,dialog,[role=dialog]")) return;
      const st = store.get();
      if (!st.started) return begin(false);
      if (st.hoverCase >= 0 && st.openCase < 0) {
        store.set({openCase: st.hoverCase});
        sound.hover();
      }
    };
    const onWheel = () => begin(false);
    const onKey = (e: KeyboardEvent) => {
      if(e.target instanceof Element && e.target.closest('button,a,input,select,dialog')) return;
      if(['ArrowDown','PageDown',' ','Enter'].includes(e.key)) begin(false);
    };
    addEventListener('click', onClick);
    addEventListener('wheel', onWheel, {passive: true});
    addEventListener('touchmove', onWheel, {passive: true, capture: true});
    addEventListener('keydown', onKey);

    jumpRef.current = (t: number) => {
      if (!store.get().started) begin(false);
      const target = tToProgress(t) * maxScroll();
      const dist = Math.abs(target - lenis.scroll) / innerHeight;
      lenis.scrollTo(target, {duration: clamp(dist * 0.035, 0.7, 1.8), easing: (x) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2)});
    };

    const onMove = (e: PointerEvent) => engine.setPointer((e.clientX / innerWidth) * 2 - 1, -((e.clientY / innerHeight) * 2 - 1));
    const finePointer = matchMedia('(hover: hover) and (pointer: fine)');
    if (finePointer.matches) addEventListener('pointermove', onMove);
    const onResize = () => engine.resize();
    addEventListener('resize', onResize);
    const onVis = () => sound.setOn(document.hidden ? false : store.get().soundOn);
    document.addEventListener('visibilitychange', onVis);

    // lock the scroll while a case sheet is open
    const unsub = store.subscribe(() => {
      const st = store.get();
      if (st.openCase >= 0) {
        lenis.stop();
        store.actions.pause(true);
      } else {
        if(st.started) lenis.start();
        store.actions.pause(false);
      }
    });

    // tone (ink → white), act-dependent sound, scroll-speed wind
    let lastTone = -1;
    let act: Act = 'day';
    const unFrame = store.onFrame(({t, tone, speed}) => {
      const k = Math.round(tone * 50) / 50;
      if (k !== lastTone) {
        lastTone = k;
        const c = INK.map((v) => Math.round(v + (255 - v) * k));
        page.style.setProperty('--fg', `rgb(${c.join(' ')})`);
        page.style.setProperty('--fg-rgb', c.join(' '));
        document.body.classList.toggle('dark', k > 0.5);
      }
      const a = actAt(t);
      if (a !== act) sound.setAct((act = a));
      sound.setSpeed(speed);
    });

    if (location.search.includes('debug'))
      (window as unknown as Record<string, unknown>).__eagle = {engine, lenis, store, jump: (t: number) => lenis.scrollTo(tToProgress(t) * maxScroll(), {immediate: true, force: true})};
    let alive = true;
    engine.init().then(() => {
      if (!alive) return;
      store.set({loaded: true, loadP: 1});
      engine.run();
      markReady();
    }).catch(()=>{if(alive) fallback();});
    return () => {
      alive = false;
      cancelAnimationFrame(raf);
      lenis.destroy();
      engine.dispose();
      sound.setOn(false);
      document.body.classList.remove('dark','has-cursor');
      page.style.removeProperty('--fg');
      page.style.removeProperty('--fg-rgb');
      unsub();
      unFrame();
      removeEventListener('click', onClick);
      removeEventListener('wheel', onWheel);
      removeEventListener('touchmove', onWheel, true);
      removeEventListener('keydown', onKey);
      removeEventListener('pointermove', onMove);
      removeEventListener('resize', onResize);
      document.removeEventListener('visibilitychange', onVis);
      store.set({loaded:false,loadP:0,started:false,openCase:-1,hoverCase:-1,footer:false,callVisible:false,linkHover:false,acts:'light'});
      store.actions.start=()=>{}; store.actions.call=()=>{}; store.actions.pause=()=>{};
    };
  }, []);

  const jump = (t: number) => {
    if(sceneUnavailable) store.set({openCase:t===0?-1:t>=19?5:t>=14?0:1});
    else jumpRef.current(t);
  };
  return (
    <div className="hyvra-aerie">
      <canvas ref={canvasRef} className="fixed inset-0 block h-full w-full" style={{visibility:sceneUnavailable?"hidden":"visible"}} />
      <div aria-hidden hidden={sceneUnavailable} style={{height: `${SCROLL_VH + 100}vh`}} />
      {sceneUnavailable ? <section className="aerie-static-intro"><h1>A closer look.</h1><p>Explore the architecture behind Hyvra in six chapters.</p></section> : compact ? <MobileFlight onJump={jump}/> : <><Hero />
      <Beats />
      <Principles />
      <SummitLabels />
      <Footer onJump={jump} />
      <CallButton />
      <ScrollHint />
      <TouchStart /></>}
      <Header onJump={jump} />
      {(!compact || sceneUnavailable) && <ChapterButton />}
      <CaseSheet />
      {!compact && !sceneUnavailable && <Cursor />}
      <Preloader />
    </div>
  );
}
