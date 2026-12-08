import { create } from "zustand";

/** The site menu's open state — shared by the header toggle and the menu panel. */
interface UseMenu {
  open: boolean;
  setOpen: (open: boolean) => void;
}

export const useMenu = create<UseMenu>((set) => ({
  open: false,
  setOpen: (open) => set({ open }),
}));
