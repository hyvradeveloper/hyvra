"use client";
import Image from "next/image";
import { useState } from "react";
import { S } from "@/content/new-strings";
import { ApiError } from "@/lib/api/client";
import { register, signIn } from "@/lib/passkey";
import { useAction } from "./state";

/** Shown instead of the account when the API answers 401. Nothing of the account renders. */
export function AuthGate({ onDone }: { onDone: () => void }) {
  const { run, running } = useAction();
  const [error, setError] = useState("");
  const go = (fn: () => Promise<unknown>) => run(async () => {
    setError("");
    try { await fn(); onDone(); } catch (e) {
      setError(e instanceof ApiError ? `${e.message} (${e.code})` : S.passkeyCancelled);
    }
  });
  return <div className="hyvra-dashboard"><div className="app"><main className="main">
    <section className="panel auth-gate" aria-labelledby="gate-title">
      <Image src="/hyvra-mark.svg" width={55} height={55} alt="Hyvra" />
      <h1 id="gate-title">{S.gateTitle}</h1>
      <p>{S.gateBody}</p>
      <button className="action-primary" disabled={running} onClick={() => go(signIn)}>{S.gateSignIn}</button>
      <button className="action-secondary" disabled={running} onClick={() => go(register)}>{S.gateRegister}</button>
      {error && <p className="form-error" role="alert">{error}</p>}
    </section>
  </main></div></div>;
}
