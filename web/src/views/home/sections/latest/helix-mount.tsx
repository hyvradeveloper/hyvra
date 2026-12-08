"use client";

// 📖 Docs: obsidian/frontend/webgl-scenes.md → robot form

import dynamic from "next/dynamic";

import { useRobot } from "@/components/common/robot-view";
import type { HelixCard } from "@/data/mocks/latest";

const Helix = dynamic(() => import("./helix").then((m) => m.Helix), { ssr: false });

/** The robot form gets no WebGL (no download); people get the helix. */
export const HelixMount = ({ cards }: { cards: HelixCard[] }) => {
  const robot = useRobot();
  if (robot) return null;
  return <Helix cards={cards} />;
};
