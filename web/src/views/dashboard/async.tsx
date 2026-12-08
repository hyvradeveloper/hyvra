"use client";
import type { ReactNode } from "react";
import { S } from "@/content/new-strings";
import { type Loadable } from "./state";

/** Renders all five Loadable states. `data-loadable` is the hook the state tests read. */
export function Async<T>({ state, children, emptyText }: { state: Loadable<T>; children: (d: T) => ReactNode; emptyText?: string }) {
  switch (state.state) {
    case "loading": return <p data-loadable="loading" role="status">{S.loading}</p>;
    case "empty": return <p data-loadable="empty">{emptyText ?? S.empty}</p>;
    case "offline": return <p data-loadable="offline" role="status">{S.offline}</p>;
    case "error": return <p data-loadable="error" className="form-error" role="alert">{state.code === "NOT_FOUND" ? S.unavailable : `${S.errorPrefix} ${state.code}`}</p>;
    case "ready": return <div data-loadable="ready">{children(state.data)}</div>;
  }
}
