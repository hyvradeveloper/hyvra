"use client";

import {animated, useSpring} from "@react-spring/web";
import {usePathname, useRouter} from "next/navigation";
import {useEffect, useRef, useState, type ReactNode} from "react";
import {useStill} from "@/hooks/use-motion-off";
import LiquidWaveSpinner from "@/components/ui/spinner-10";

const route = (path:string) => path.replace(/\/$/, "") || "/";
export function PageTransition({children}:{children:ReactNode}) {
  const router = useRouter();
  const pathname = usePathname();
  const still = useStill();
  const [pending,setPending] = useState<{to:string;started:number}|null>(null);
  const busy = useRef(false);
  const [style,api] = useSpring(()=>({opacity:0,config:{tension:320,friction:32,clamp:true}}));
  useEffect(()=>{
    const navigate = (event:MouseEvent)=>{
      if(event.defaultPrevented || event.button!==0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const anchor = event.target instanceof Element ? event.target.closest('a[href]') : null;
      if(!(anchor instanceof HTMLAnchorElement) || (anchor.target && anchor.target!=='_self') || anchor.hasAttribute('download')) return;
      const url = new URL(anchor.href), from=route(location.pathname), to=route(url.pathname);
      if(url.origin!==location.origin || from===to || !['/','/dashboard','/perspective'].includes(to)) return;
      event.preventDefault();
      if(busy.current) return;
      const href=url.pathname+url.search+url.hash;
      if(still) {router.push(href);return;}
      busy.current=true;
      setPending({to,started:performance.now()});
      // Cover the outgoing view before mounting the next one.
      void Promise.all(api.start({opacity:1})).then(()=>router.push(href));
    };
    document.addEventListener('click',navigate,true);
    return ()=>document.removeEventListener('click',navigate,true);
  },[api,router,still]);
  useEffect(()=>{
    if(!pending || route(pathname||'/')!==pending.to) return;
    let timer:ReturnType<typeof setTimeout> | undefined, finished=false;
    const release=()=>{
      if(finished) return;
      if(pending.to==='/perspective' && !document.querySelector('.hyvra-aerie[data-ready="true"]')) return;
      finished=true;
      timer=setTimeout(()=>{void Promise.all(api.start({opacity:0})).then(()=>{busy.current=false;setPending(null);});},Math.max(0,550-(performance.now()-pending.started)));
    };
    window.addEventListener('hyvra:page-ready',release);
    release();
    return ()=>{clearTimeout(timer);window.removeEventListener('hyvra:page-ready',release);};
  },[pathname,pending,api]);
  return <>
    <div inert={!!pending} aria-busy={!!pending}>{children}</div>
    <animated.div className="hyvra-route-cover" style={{...style,pointerEvents:pending?'auto':'none'}} aria-hidden={!pending}>
      {pending && <LiquidWaveSpinner size="md"/>}
    </animated.div>
  </>;
}
