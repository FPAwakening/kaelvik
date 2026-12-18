import { type Locale, resolveLocale } from "@kaelvik/i18n";
import { useSyncExternalStore } from "react";

/** Small display preferences kept in the window's storage, not in the sealed settings. */
export interface Prefs {
  /** Whether model reasoning is shown in the transcript. */
  showThinking: boolean;
  /** Whether the first-run steps on the home page were put away. */
  welcomeDone: boolean;
  /** Whether the open project's session list is unfolded in the sidebar. */
  projectOpen: boolean;
  /** Whether the sidebar is folded into its icon rail while the window is still wide. */
  sideFold: boolean;
  /** Expanded sidebar width in px. */
  sideWidth: number;
  /** Docked work-panel width in px. */
  panelWidth: number;
  /** Centered conversation reading width in px. */
  chatMaxWidth: number;
  /** The interface language: one of ours, or whatever the system is set to. */
  language: Locale | "system";
}

// Chinese until every page is translated (ADR 0070); then the system's language.
const DEFAULTS: Prefs = {
  showThinking: true,
  welcomeDone: false,
  projectOpen: true,
  sideFold: false,
  sideWidth: 256,
  panelWidth: 380,
  chatMaxWidth: 980,
  language: "zh-CN",
};
const KEY = "kaelvik-prefs";

function load(): Prefs {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) ?? "{}") };
  } catch {
    return DEFAULTS;
  }
}

let current = load();
const listeners = new Set<() => void>();

export function setPref<K extends keyof Prefs>(key: K, value: Prefs[K]): void {
  current = { ...current, [key]: value };
  localStorage.setItem(KEY, JSON.stringify(current));
  // The main process words its own notices and errors in the same language.
  if (key === "language") pushLocale(current.language);
  for (const listener of listeners) listener();
}

/** Tells the main process which language the interface resolved to. */
export function pushLocale(language: Prefs["language"]): void {
  void window.kaelvik
    ?.setLocale?.(language === "system" ? resolveLocale(navigator.languages) : language)
    ?.catch(() => undefined);
}

/** The preferences as they are now, for code that is not a component. */
export function currentPrefs(): Prefs {
  return current;
}

export function usePrefs(): Prefs {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => current,
  );
}
