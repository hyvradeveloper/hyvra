import {Fragment, type ReactNode} from 'react';

/** Splits "*serif*" markup into per-character spans; `counter` keeps a running stagger index across lines. */
export function rich(text: string, counter: {i: number}, extraClass = ''): ReactNode[] {
  const out: ReactNode[] = [];
  text.split(/(\*[^*]+\*)/).forEach((seg, si) => {
    if (!seg) return;
    const serif = seg.startsWith('*') && seg.endsWith('*');
    const body = serif ? seg.slice(1, -1) : seg;
    const chars = body.split(/(\s+)/).map((word, wi) => /^\s+$/.test(word) ? <span key={wi} className="ws"> </span> : (
      <span key={wi} className="aerie-word">{[...word].map((ch,ci)=><span key={ci} className={`ch ${extraClass}`} style={{['--i' as string]:counter.i++}}>{ch}</span>)}</span>
    ));
    out.push(
      serif ? (
        <span key={si} className="serif">
          {chars}
        </span>
      ) : (
        <Fragment key={si}>{chars}</Fragment>
      ),
    );
  });
  return out;
}

/** All decorative marks share Hyvra's exact seven-ray silhouette. */
export function PixelIcon({size = 24, color = 'currentColor', className = ''}: {name: string; size?: number; color?: string; className?: string}) {
  return <span className={`hyvra-brand-mark ${className}`} aria-hidden="true" style={{width:size,height:size,backgroundColor:color}} />;
}
export function BrandMark({size=28}: {size?:number}) {
  return <span className="hyvra-brand-mark" aria-hidden="true" style={{width:size,height:size}} />;
}
