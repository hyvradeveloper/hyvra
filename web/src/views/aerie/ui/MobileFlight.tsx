import Link from 'next/link';
import { Fragment, useSyncExternalStore } from 'react';
import { animated, useSpring } from '@react-spring/web';
import { useStill } from '@/hooks/use-motion-off';
import { BEATS, BRAND, CASES, HEADING, PRINCIPLES, PRINCIPLES_T } from '../content';
import { store } from '../store';
import { BrandMark } from './Rich';
import { useUI } from './Chrome';

const compactQuery = '(max-width: 900px), (max-width: 1050px) and (max-height: 540px)';
function watchViewport(notify: () => void) {
  const media = matchMedia(compactQuery);
  media.addEventListener('change', notify);
  return () => media.removeEventListener('change', notify);
}
export function useCompactFlight() {
  return useSyncExternalStore(watchViewport, () => matchMedia(compactQuery).matches, () => false);
}

type Caption = { title: string; lead?: string; body?: string; chapter?: number; display?: boolean };
const beats = BEATS.map(beat => ({
  ...beat, caption: { title: beat.lines.join(' '), lead: beat.small, display: beat.kind === 'big' },
}));
const principles: Caption[] = [
  { title: HEADING.big, lead: HEADING.small },
  ...PRINCIPLES.map(item => ({ title: item.title, body: item.body.join(' ') })),
];
const chapters = CASES.map((item, chapter) => ({ title: item.title, lead: item.client, body: item.role, chapter }));
const intro: Caption = {title: 'Understand what comes *behind it.*'};
const end: Caption = {title: 'Your next chapter *starts here.*'};
const startHint: Caption = {title: 'Scroll to explore'};

// Select from stable objects so camera frames update React only when the caption changes.
function captionAtFrame(): Caption | null {
  const {t} = store.frame;
  const ui = store.get();
  if (!ui.loaded) return null;
  if (!ui.started) return intro;
  if (ui.footer) return end;
  if (t < BEATS[0].t[0]) return startHint;
  const beat = beats.find(item => t >= item.t[0] && t <= item.t[1]);
  if (beat) return beat.caption;
  const [start, finish] = PRINCIPLES_T;
  if (t >= start && t < finish) return principles[Math.floor((t-start)/(finish-start)*principles.length)];
  if (t > 14.45 && t <= 17.85) {
    // Follow the summit the camera is showing, including when scrolling backwards.
    const visible = store.frame.summits;
    const nearest = visible.reduce((best, summit, i) => summit.v > visible[best].v ? i : best, 0);
    return chapters[nearest];
  }
  return null;
}
function watchCaption(notify: () => void) {
  const offFrame = store.onFrame(notify);
  const offState = store.subscribe(notify);
  return () => { offFrame(); offState(); };
}
function Emphasis({text}: {text: string}) {
  return text.split(/(\*[^*]+\*)/).map((part,i) => part.startsWith('*') ? <em key={i}>{part.slice(1,-1)}</em> : <Fragment key={i}>{part}</Fragment>);
}
function FlightText({caption,onJump}: {caption: Caption; onJump: (t:number)=>void}) {
  const still = useStill();
  const style = useSpring({from:{opacity:0,y:4}, to:{opacity:1,y:0}, immediate:still, config:{tension:340,friction:31,clamp:true}});
  return <animated.div style={style} className="flight-text" data-display={caption.display || caption === intro || caption === end}>
    {caption.lead && <p className="flight-lead">{caption.lead}</p>}
    {caption === intro ? <h1><Emphasis text={caption.title}/></h1> : <h2><Emphasis text={caption.title}/></h2>}
    {caption.body && <p className="flight-description">{caption.body}</p>}
    {caption.chapter !== undefined && <button className="flight-link" onClick={() => store.set({openCase:caption.chapter!})}>Read this chapter</button>}
    {caption === end && <div className="flight-end-links"><Link href="/dashboard/">{BRAND.email}</Link><Link href="/">Home</Link><button onClick={()=>onJump(0)}>Back to the clouds</button><small>© 2026 Hyvra Neobank</small></div>}
  </animated.div>;
}
export function MobileFlight({onJump}: {onJump: (t:number)=>void}) {
  const ui = useUI();
  const caption = useSyncExternalStore(watchCaption, captionAtFrame, () => null);
  if (!ui.loaded) return null;
  return <div className="mobile-flight" aria-hidden={ui.openCase >= 0} inert={ui.openCase >= 0}>
    <div className="flight-reading-area">
      {caption && <FlightText key={caption.title} caption={caption} onJump={onJump}/>}
    </div>
    <div className="flight-actions">
      <button className="glass" onClick={() => store.set({openCase:0})}><BrandMark size={17}/>Read chapters</button>
      {!ui.started ? <button className="glass" onClick={()=>store.actions.start()}>Tap to begin</button> : ui.callVisible && <button className="glass" onClick={()=>store.actions.call()}>Explore the flight</button>}
    </div>
  </div>;
}
