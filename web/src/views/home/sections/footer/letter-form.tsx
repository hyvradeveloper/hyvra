"use client";

// 📖 Docs: obsidian/frontend/sections/gutter-home.md → "08 Footer"

import { useId, useState, type FormEvent } from "react";

/**
 * Field · email (UI kit 9599:7852): placeholder Label Muted, a 1 px Ink line
 * 29 from the top, «Subscribe →» 46 from the top. Hover: the line goes Muted;
 * focus: Ink 2 px + the Riso Blue ring around the input row. The 2 px line is
 * a second line faded in (opacity only).
 */
export const LetterForm = ({ placeholder, submit }: { placeholder: string; submit: string }) => {
  const id = useId();
  const [sent, setSent] = useState(false);

  const onSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const input = e.currentTarget.elements.namedItem("email") as HTMLInputElement;
    if (!input.checkValidity()) return input.reportValidity();
    setSent(true);
  };

  return (
    <form onSubmit={onSubmit} noValidate className="w-full font-mono text-label font-medium uppercase">
      <div className="group relative rounded-[0.25rem] has-[input:focus-visible]:outline-2 has-[input:focus-visible]:outline-offset-2 has-[input:focus-visible]:outline-focus-ring">
        <label htmlFor={id} className="sr-only">
          {placeholder}
        </label>
        <input
          id={id}
          name="email"
          type="email"
          required
          autoComplete="email"
          placeholder={placeholder}
          className="peer block h-[1.8125rem] w-full bg-transparent pb-2 uppercase text-foreground outline-none placeholder:text-muted"
        />
        <span aria-hidden className="absolute inset-x-0 top-[1.8125rem] h-px bg-foreground transition-colors duration-[var(--duration-fast)] group-hover:bg-muted peer-focus:bg-foreground" />
        <span aria-hidden className="absolute inset-x-0 top-[1.8125rem] h-[0.125rem] bg-foreground opacity-0 transition-opacity duration-[var(--duration-fade)] peer-focus:opacity-100 peer-[:not(:placeholder-shown)]:opacity-100" />
      </div>
      <button type="submit" className="focus-ring mt-4 rounded-[0.125rem] uppercase active:text-muted">
        {submit}
      </button>
      <p role="status" className="sr-only">
        {sent ? "Thanks — you are on the list." : ""}
      </p>
    </form>
  );
};
