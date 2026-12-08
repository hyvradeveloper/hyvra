"use client";

import { useId, useRef, useState } from "react";

export const socialIcons = {
  GitHub: "M12 .75a11.25 11.25 0 0 0-3.556 21.924c.563.104.768-.244.768-.542 0-.267-.01-.974-.015-1.913-3.126.68-3.786-1.507-3.786-1.507-.51-1.3-1.247-1.647-1.247-1.647-1.022-.7.077-.685.077-.685 1.13.079 1.722 1.16 1.722 1.16 1.004 1.72 2.633 1.223 3.274.935.102-.727.393-1.223.715-1.503-2.495-.284-5.119-1.247-5.119-5.563 0-1.229.44-2.233 1.159-3.02-.117-.284-.502-1.43.11-2.981 0 0 .946-.303 3.095 1.153a10.78 10.78 0 0 1 5.635 0c2.148-1.456 3.093-1.153 3.093-1.153.613 1.551.228 2.697.111 2.982.72.786 1.158 1.79 1.158 3.019 0 4.327-2.627 5.276-5.13 5.555.404.35.765 1.035.765 2.087 0 1.507-.014 2.72-.014 3.09 0 .301.203.651.773.54A11.252 11.252 0 0 0 12 .75Z",
  X: "M18.901 1.153h3.68l-8.04 9.19L24 22.846h-7.406l-5.8-7.584-6.636 7.584H.476l8.6-9.835L0 1.154h7.594l5.243 6.931Zm-1.29 19.49h2.039L6.488 3.24H4.3Z",
  Telegram: "M22.85 3.61 19.62 20c-.24 1.16-.9 1.45-1.82.9l-4.91-3.62-2.37 2.29c-.26.26-.48.48-.98.48l.35-5 9.1-8.22c.4-.35-.08-.55-.61-.2L7.13 13.71l-4.85-1.52c-1.05-.33-1.07-1.05.22-1.56L21.45 3.3c.87-.32 1.64.2 1.4.31Z",
} as const;

export function SocialButtons({ className }: { className?: string }) {
  const [network, setNetwork] = useState<keyof typeof socialIcons>("GitHub");
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();
  return (
    <>
      <div className={`flex items-center gap-2 ${className ?? ""}`}>
        {(Object.keys(socialIcons) as (keyof typeof socialIcons)[]).map((name) => (
          <button key={name} type="button" aria-label={name} aria-haspopup="dialog"
            className="social-icon focus-ring"
            onClick={() => { setNetwork(name); dialog.current?.showModal(); }}>
            <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d={socialIcons[name]} /></svg>
          </button>
        ))}
      </div>
      <dialog ref={dialog} className="hyvra-dialog" aria-labelledby={heading}
        onClick={(event) => { if (event.target === dialog.current) dialog.current?.close(); }}>
        <div className="hyvra-dialog-inner">
          <p className="font-mono text-label uppercase text-muted">{network}</p>
          <h2 id={heading}>Coming soon</h2>
          <p>Hyvra’s {network} will open closer to launch.</p>
          <form method="dialog"><button className="hyvra-dialog-close" autoFocus>Close</button></form>
        </div>
      </dialog>
    </>
  );
}

