// 📖 Docs: obsidian/frontend/components/common.md → "Gutter UI"

import type { ElementType, ReactNode } from "react";

interface LabelProps {
  children: ReactNode;
  as?: ElementType;
  className?: string;
}

/** Label — Red Hat Mono Medium 14/21, caps, +4% (UI kit → Label). */
export const Label = ({ children, as: Tag = "span", className = "" }: LabelProps) => (
  <Tag className={`font-mono text-label font-medium uppercase ${className}`}>{children}</Tag>
);
