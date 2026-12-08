"use client";
import dynamic from "next/dynamic";

const Experience = dynamic(() => import("./App"), { ssr: false, loading: () => <div className="fixed inset-0 grid place-items-center bg-background"><span className="aerie-loading-placeholder" aria-label="Loading Hyvra"/></div> });
export function PerspectiveView() { return <Experience />; }
