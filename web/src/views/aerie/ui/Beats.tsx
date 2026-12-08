import {useEffect, useRef} from 'react';
import {BEATS, type Beat} from '../content';
import {store} from '../store';
import {PixelIcon, rich} from './Rich';

// right-aligned zig-zag (per-line right margins, px at 1440 wide)
const RIGHT_MR = [190, 118, 210, 40, 150, 0];

function Lines({beat}: {beat: Beat}) {
  const c = {i: 0};
  const big = beat.kind === 'big';
  return (
    <>
      {beat.lines.map((ln, i) => {
        const hair = beat.hairs?.[i];
        const style = beat.kind === 'right' ? {marginRight: `calc(${RIGHT_MR[i] ?? 0} / 1440 * 100vw)`} : undefined;
        return (
          <span key={i} className="line" style={style}>
            {rich(ln, c, big ? 'grad-ch' : '')}
            {hair && <span className="hair" style={{width: hair[0], ['--x' as string]: `${hair[1]}px`, ['--d' as string]: `${i * 90}ms`}} />}
          </span>
        );
      })}
    </>
  );
}

const POS: Record<Beat['kind'], string> = {
  center: 'left-1/2 top-1/2 -translate-x-1/2 -translate-y-[62%] text-center',
  right: 'right-[9vw] top-[38vh] text-right',
  big: 'left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 text-center',
  top: 'left-1/2 top-[11vh] -translate-x-1/2 text-center',
  bottom: 'left-1/2 bottom-[9vh] -translate-x-1/2 text-center',
  split: 'inset-0',
};

export function Beats() {
  const refs = useRef<(HTMLDivElement | null)[]>([]);
  useEffect(
    () =>
      store.onFrame(({t}) => {
        BEATS.forEach((b, i) => {
          const el = refs.current[i];
          if (!el) return;
          const on = store.get().started && t >= b.t[0] && t <= b.t[1];
          if (el.classList.contains('on') !== on) { el.classList.toggle('on', on); el.setAttribute('aria-hidden', String(!on)); }
        });
      }),
    [],
  );
  return (
    <>
      {BEATS.map((b, i) => (
        <div key={b.id} ref={(el) => void (refs.current[i] = el)} data-kind={b.kind} className={`beat ${POS[b.kind]}`} aria-hidden={true}>
          {b.kind === 'split' ? (
            <>
              <p className="absolute left-1/2 top-[15vh] -translate-x-1/2 text-center text-[clamp(17px,1.8vw,26px)] tracking-[-0.02em] whitespace-nowrap">{rich(b.small ?? '', {i: 0})}</p>
              <p className="absolute left-1/2 bottom-[14vh] -translate-x-1/2 text-center text-[clamp(38px,4.5vw,66px)] leading-[1.0] tracking-[-0.045em]">
                <Lines beat={b} />
              </p>
            </>
          ) : b.kind === 'big' ? (
            <div className="relative">
              {b.small && <span className="serif absolute -left-[0.2em] -top-[0.35em] text-[clamp(30px,3.4vw,50px)]">{rich(b.small, {i: 0})}</span>}
              <p className="big">
                <Lines beat={b} />
              </p>
            </div>
          ) : (
            <p className={b.kind === 'bottom' ? 'text-[clamp(36px,4.5vw,66px)] leading-[1.02] tracking-[-0.045em]' : ''}>
              {b.icon && <PixelIcon name={b.icon} size={26} className="beat-icon" />}
              <Lines beat={b} />
            </p>
          )}
        </div>
      ))}
    </>
  );
}
