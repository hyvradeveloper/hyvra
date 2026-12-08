"use client";

import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { Header, Menu } from "@/components/shell";
import { ScrollLayout } from "@/layouts/scroll-layout";
import { ReducedMotion } from "@/components/common/reduced-motion";
import { CursorPill } from "@/components/common/cursor-pill";
import type { ShellData } from "@/data/mocks/shell";
import { PageTransition } from "@/components/ui/page-transition";

export function SiteFrame({ children, shell }: { children: ReactNode; shell: ShellData }) {
  const path = usePathname();
  return (
    <PageTransition>
      <ReducedMotion />
      {path?.startsWith("/dashboard") || path?.startsWith("/perspective") ? children : (
        <ScrollLayout>
          <Header shell={shell} />
          <Menu shell={shell} />
          <CursorPill />
          {children}
        </ScrollLayout>
      )}
    </PageTransition>
  );
}
