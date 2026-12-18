import { useEffect, useRef, useState } from "react";
import { Icon } from "./Icon.js";

/**
 * A button that opens a small menu of options — the in-house replacement for
 * the native select, so the popup can carry hints and match the app's look.
 */
export function PickMenu({
  label,
  title,
  value,
  options,
  onPick,
  disabled,
  className,
  ariaLabel,
  openSignal,
}: {
  /** What the closed control shows. */
  label: string;
  title: string | undefined;
  /** The id of the chosen option, so the list can mark it. */
  value: string;
  options: readonly { id: string; label: string; hint?: string | undefined }[];
  onPick: (id: string) => void;
  disabled?: boolean | undefined;
  className?: string | undefined;
  ariaLabel: string;
  /** Bump to open the list from outside (the /model command does); no user activation needed. */
  openSignal?: number | undefined;
}) {
  const [open, setOpen] = useState(false);
  const seen = useRef(openSignal);
  const root = useRef<HTMLSpanElement>(null);
  if (openSignal !== undefined && openSignal !== seen.current) {
    seen.current = openSignal;
    if (!open) setOpen(true);
  }
  useEffect(() => {
    if (!open) return;
    // Close on the press itself, not on click: clicks on the backdrop layer do
    // not reliably dispatch (the press target survives but the click is lost),
    // which is also why the backdrop's own onClick missed outside presses.
    // The floating menu and the toggle keep their own handlers.
    const away = (event: Event) => {
      const el = root.current;
      if (el === null || !(event.target instanceof Node)) return;
      const menu = el.querySelector(".pick-menu");
      const toggle = el.querySelector(":scope > button");
      if (menu?.contains(event.target) === true || toggle?.contains(event.target) === true) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    };
    window.addEventListener("pointerdown", away, true);
    return () => window.removeEventListener("pointerdown", away, true);
  }, [open]);
  return (
    <span
      ref={root}
      className={`pick${open ? " open" : ""}${className === undefined ? "" : ` ${className}`}`}
    >
      <button
        type="button"
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-haspopup="menu"
        title={title}
        disabled={disabled}
        onClick={() => setOpen(!open)}
        onKeyDown={(event) => {
          if (event.key === "Escape") setOpen(false);
        }}
      >
        {label} <Icon name="down" size={11} />
      </button>
      {open && (
        <>
          {/* biome-ignore lint/a11y/noStaticElementInteractions: a click anywhere off the list closes it without picking, like every other popover here */}
          <span className="pick-back" onClick={() => setOpen(false)} onKeyDown={() => {}} />
          <span className="pick-menu" role="menu">
            {options.map((option) => (
              <button
                key={option.id}
                type="button"
                role="menuitemradio"
                aria-checked={option.id === value}
                title={option.hint}
                onClick={() => {
                  setOpen(false);
                  if (option.id !== value) onPick(option.id);
                }}
              >
                {option.label}
              </button>
            ))}
          </span>
        </>
      )}
    </span>
  );
}

/**
 * PickMenu shaped like the native select it replaces: the closed control
 * shows the chosen option's own label, so form rows read the way they did.
 */
export function PickSelect({
  value,
  options,
  onPick,
  ariaLabel,
  className,
  disabled,
  title,
}: {
  value: string;
  options: readonly { id: string; label: string; hint?: string | undefined }[];
  onPick: (id: string) => void;
  ariaLabel: string;
  className?: string | undefined;
  disabled?: boolean | undefined;
  title?: string | undefined;
}) {
  const current = options.find((option) => option.id === value);
  return (
    <PickMenu
      label={current?.label ?? value}
      title={title}
      value={value}
      options={options}
      onPick={onPick}
      disabled={disabled}
      className={className}
      ariaLabel={ariaLabel}
    />
  );
}
