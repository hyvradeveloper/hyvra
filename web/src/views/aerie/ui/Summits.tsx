// Map annotations for the six summits (each a case study), and the contour plan drawn on the case sheet.
import {useEffect, useRef} from 'react';
import {CASES} from '../content';
import {store} from '../store';
import {useUI} from './Chrome';

export function SummitLabels() {
  const ui = useUI();
  const refs = useRef<(HTMLDivElement | null)[]>([]);
  useEffect(
    () =>
      store.onFrame(({summits}) => {
        summits.forEach((sc, k) => {
          const el = refs.current[k];
          if (!el) return;
          const v = Math.min(1, sc.v * 1.6);
          el.style.opacity = String(v);
          el.style.visibility = v > 0.01 && sc.x > 0 && sc.x < 1 ? 'visible' : 'hidden';
          const x = sc.x * innerWidth;
          el.style.setProperty('--label-shift', `${Math.max(16-x, Math.min(0,innerWidth-250-x))}px`);
          el.style.transform = `translate3d(${sc.x * innerWidth}px, ${sc.y * innerHeight}px, 0)`;
        });
      }),
    [],
  );
  return (
    <div className="pointer-events-none fixed inset-0 z-[8]" aria-hidden>
      {CASES.map((c, k) => {
        const hot = ui.hoverCase === k;
        return (
          <div key={c.id} ref={(e) => void (refs.current[k] = e)} className="absolute left-0 top-0" style={{visibility: 'hidden'}}>
            <span className={`absolute -left-[3px] -top-[3px] h-[6px] w-[6px] rounded-full bg-[#dedfd9] transition-transform duration-500 ${hot ? 'scale-[1.8]' : ''}`} style={{boxShadow: '0 0 12px rgba(222,223,217,0.9)'}} />
            <span className="absolute bottom-0 left-0 h-[58px] w-px origin-bottom bg-[linear-gradient(to_top,rgba(222,223,217,0.8),transparent)]" />
            <div className={`aerie-summit-label absolute bottom-[64px] left-[-1px] w-max text-white transition-all duration-500 ${hot ? 'translate-x-[6px]' : ''}`}>
              <p className="text-[12px] uppercase tracking-[0.2em] text-[#dedfd9]/80">
                {String(k + 1).padStart(2, '0')} · {c.elev}
              </p>
              <p className="mt-1 text-[15px] tracking-[-0.01em] text-white/75">{c.client}</p>
              <p className="serif text-[clamp(26px,2.4vw,36px)] leading-[1.02]">{c.title}</p>
              <p className={`mt-1 text-[13px] tracking-[-0.005em] text-white/55 transition-all duration-500 ${hot ? 'opacity-100' : 'opacity-70'}`}>
                {c.role}
                <span className={`ml-3 inline-block text-[#dedfd9] transition-all duration-500 ${hot ? 'translate-x-0 opacity-100' : '-translate-x-1 opacity-0'}`}>View case →</span>
              </p>
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** Deterministic contour plan of a summit (closed wobbling rings), drawn in gold hairlines. */
export function ContourPlan({seed, size = 300}: {seed: number; size?: number}) {
  const rings = 14;
  const paths: string[] = [];
  for (let i = 1; i <= rings; i++) {
    const r0 = (i / rings) * 0.46;
    const pts: string[] = [];
    for (let a = 0; a <= 96; a++) {
      const th = (a / 96) * Math.PI * 2;
      const w =
        0.13 * Math.sin(th * 2 + seed * 1.7 + i * 0.21) +
        0.08 * Math.sin(th * 3 - seed * 0.9 + i * 0.37) +
        0.05 * Math.sin(th * 5 + seed * 2.3 - i * 0.5) +
        0.03 * Math.sin(th * 9 + seed + i);
      const r = r0 * (1 + w * (0.5 + i / rings));
      const x = 0.5 + Math.cos(th) * r + (i / rings) * 0.04 * Math.cos(seed);
      const y = 0.5 + Math.sin(th) * r * 0.92 + (i / rings) * 0.03 * Math.sin(seed);
      pts.push(`${(x * size).toFixed(1)},${(y * size).toFixed(1)}`);
    }
    paths.push(`M${pts.join('L')}Z`);
  }
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden className="overflow-visible">
      <defs>
        <filter id={`gl${seed}`}>
          <feGaussianBlur stdDeviation="2.2" result="b" />
          <feMerge>
            <feMergeNode in="b" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
      </defs>
      <g fill="none" stroke="#dedfd9" filter={`url(#gl${seed})`}>
        {paths.map((d, i) => (
          <path key={i} d={d} strokeWidth={i % 5 === 4 ? 1.3 : 0.7} strokeOpacity={i % 5 === 4 ? 0.85 : 0.45} />
        ))}
      </g>
      <circle cx={size * 0.5} cy={size * 0.5} r={3.5} fill="#f3f4ee" />
      <circle cx={size * 0.5} cy={size * 0.5} r={10} fill="none" stroke="#f3f4ee" strokeOpacity={0.5} />
    </svg>
  );
}
