"use client";

import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState } from "react";

import { Icon } from "@/components/icons.tsx";
import { filterCommands, highlightMatches } from "@/lib/nav.ts";

import s from "./shell.module.css";

/** Event any control dispatches on `window` to open the palette (header search, phone Search tab). */
export const OPEN_PALETTE = "wb:palette";

/** Ctrl/Cmd+K palette over the navigation + actions registry. Native <dialog>: focus trap and Escape for free. */
export function CommandPalette() {
  const router = useRouter();
  const ref = useRef<HTMLDialogElement>(null);
  const listId = useId();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const results = filterCommands(query);

  useEffect(() => {
    const open = (): void => {
      const el = ref.current;
      if (el === null || el.open) return;
      setQuery("");
      setActive(0);
      el.showModal();
    };
    const onKey = (e: KeyboardEvent): void => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (ref.current?.open === true) ref.current.close();
        else open();
      }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener(OPEN_PALETTE, open);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener(OPEN_PALETTE, open);
    };
  }, []);

  const go = (href: string): void => {
    ref.current?.close();
    router.push(href);
  };

  return (
    <dialog
      ref={ref}
      className={s.palette}
      aria-label="Command palette"
      onClick={(e) => {
        if (e.target === e.currentTarget) e.currentTarget.close();
      }}
    >
      <input
        className={s.paletteInput}
        role="combobox"
        aria-expanded="true"
        aria-controls={listId}
        aria-activedescendant={
          results[active] === undefined ? undefined : `${listId}-${String(active)}`
        }
        aria-label="Search pages and actions"
        placeholder="Search pages and actions"
        value={query}
        autoFocus
        onChange={(e) => {
          setQuery(e.target.value);
          setActive(0);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setActive((i) => Math.min(i + 1, results.length - 1));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setActive((i) => Math.max(i - 1, 0));
          } else if (e.key === "Enter") {
            const hit = results[active];
            if (hit !== undefined) go(hit.href);
          }
        }}
      />
      <ul id={listId} role="listbox" className={s.paletteList}>
        {results.length === 0 ? (
          <li className={s.paletteItem}>No matches. Try “people” or “branch”.</li>
        ) : (
          results.map((c, i) => (
            <li
              key={c.id}
              id={`${listId}-${String(i)}`}
              role="option"
              aria-selected={i === active}
              className={s.paletteItem}
              onMouseEnter={() => {
                setActive(i);
              }}
              onClick={() => {
                go(c.href);
              }}
            >
              <Icon name={c.icon} className={s.paletteIcon} />
              <span className={s.paletteLabel}>
                {highlightMatches(c.label, query).map((r, j) =>
                  r.hit ? <mark key={j}>{r.text}</mark> : <span key={j}>{r.text}</span>,
                )}
              </span>
              {i === active ? (
                <span className={s.paletteHint} aria-hidden>
                  Enter
                </span>
              ) : null}
            </li>
          ))
        )}
      </ul>
      <p className={s.paletteFoot} aria-hidden>
        <span>
          <kbd>Up</kbd> <kbd>Down</kbd> move
        </span>
        <span>
          <kbd>Enter</kbd> open
        </span>
        <span>
          <kbd>Esc</kbd> close
        </span>
      </p>
    </dialog>
  );
}
