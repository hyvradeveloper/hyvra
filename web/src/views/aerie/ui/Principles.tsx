import {useEffect, useRef} from 'react';
import {HEADING, PRINCIPLES, PRINCIPLES_T} from '../content';
import {invLerp, lerp} from '../engine/math';
import {store} from '../store';
import {PixelIcon, rich} from './Rich';

// column layout (vh from the column top): heading, then four alternating cards
const HEAD_Y = 12;
const CARD_Y = [58, 104, 150, 196];

/** The night chapter's manifesto column, scrubbed by scroll; each block reveals as it crosses the frame. */
export function Principles() {
  const col = useRef<HTMLDivElement>(null);
  const blocks = useRef<(HTMLDivElement | null)[]>([]);
  useEffect(
    () =>
      store.onFrame(({t}) => {
        const el = col.current;
        if (!el) return;
        const active = t > PRINCIPLES_T[0] - 0.3 && t < PRINCIPLES_T[1] + 0.3;
        el.style.visibility = active ? 'visible' : 'hidden';
        if (!active) return;
        const p = invLerp(PRINCIPLES_T[0], PRINCIPLES_T[1], t);
        const y = lerp(6, -190, p); // vh
        el.style.transform = `translate3d(0, ${y}vh, 0)`;
        [HEAD_Y, ...CARD_Y].forEach((oy, i) => {
          const b = blocks.current[i];
          if (!b) return;
          const sy = y + oy + (i === 0 ? 8 : 12);
          const on = t > PRINCIPLES_T[0] && sy > (i === 0 ? 4 : 10) && sy < 90;
          if (b.classList.contains('on') !== on) b.classList.toggle('on', on);
        });
      }),
    [],
  );
  return (
    <div className="prin inset-0 overflow-hidden fade-lines">
      <div ref={col} className="absolute inset-x-0 top-0 will-change-transform">
        <div ref={(e) => void (blocks.current[0] = e)} className="absolute left-1/2 -translate-x-1/2 text-center" style={{top: `${HEAD_Y}vh`}}>
          <PixelIcon name="feather" size={26} className="beat-icon !mb-[4.5vh]" color="#fff" />
          <p className="text-[clamp(17px,1.8vw,26px)] tracking-[-0.02em] mb-1">{rich(HEADING.small, {i: 0})}</p>
          <p className="text-[clamp(38px,4.6vw,66px)] leading-none tracking-[-0.045em] whitespace-nowrap">{rich(HEADING.big, {i: 6})}</p>
        </div>
        {PRINCIPLES.map((pr, i) => {
          const right = i % 2 === 0;
          const c = {i: 0};
          return (
            <div
              key={i}
              ref={(e) => void (blocks.current[i + 1] = e)}
              className={`absolute w-[min(430px,80vw)] ${right ? 'right-[9vw] text-left' : 'left-[9vw] text-right'}`}
              style={{top: `${CARD_Y[i]}vh`}}
            >
              <p className="text-[clamp(26px,2.65vw,38px)] leading-[1.05] tracking-[-0.04em] font-medium">{rich(pr.title, c)}</p>
              <span className="relative my-[clamp(12px,2.2vh,20px)] block h-px">
                <span className="hair !bottom-0" style={{width: '140%', ['--x' as string]: right ? '-8%' : '8%'}} />
              </span>
              <p className="text-[clamp(16px,1.6vw,22px)] leading-[1.32] tracking-[-0.015em] text-white/85">
                {pr.body.map((ln, k) => (
                  <span key={k} className="block">
                    {rich(ln, c)}
                  </span>
                ))}
              </p>
            </div>
          );
        })}
      </div>
    </div>
  );
}
