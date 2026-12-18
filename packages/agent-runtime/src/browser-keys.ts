/** The element (and for screenshots, full page) a call's arguments name. */
export function target(
  args: Record<string, unknown>,
  page = false,
): { index?: number; selector?: string; fullPage?: boolean } {
  return {
    ...(typeof args.index === "number" && Number.isInteger(args.index)
      ? { index: args.index }
      : {}),
    ...(typeof args.selector === "string" && args.selector.trim() !== ""
      ? { selector: args.selector.trim() }
      : {}),
    ...(page && args.full_page === true ? { fullPage: true } : {}),
  };
}

/** Modifier names and their bits in the debugging protocol. */
export const MODIFIERS: Record<string, number> = {
  alt: 1,
  option: 1,
  control: 2,
  ctrl: 2,
  meta: 4,
  cmd: 4,
  command: 4,
  shift: 8,
};

interface KeyDefinition {
  key: string;
  code: string;
  keyCode: number;
  text?: string;
}

const NAMED_KEYS: Record<string, KeyDefinition> = {
  enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  tab: { key: "Tab", code: "Tab", keyCode: 9 },
  escape: { key: "Escape", code: "Escape", keyCode: 27 },
  esc: { key: "Escape", code: "Escape", keyCode: 27 },
  backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  delete: { key: "Delete", code: "Delete", keyCode: 46 },
  space: { key: " ", code: "Space", keyCode: 32, text: " " },
  arrowup: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  home: { key: "Home", code: "Home", keyCode: 36 },
  end: { key: "End", code: "End", keyCode: 35 },
  pageup: { key: "PageUp", code: "PageUp", keyCode: 33 },
  pagedown: { key: "PageDown", code: "PageDown", keyCode: 34 },
};

/** What the protocol needs to press one key: a named key or a single character. */
export function keyDefinition(name: string): KeyDefinition | undefined {
  const named = NAMED_KEYS[name.toLowerCase()];
  if (named !== undefined) return named;
  if (/^F([1-9]|1[0-2])$/i.test(name)) {
    const n = Number(name.slice(1));
    return { key: `F${n}`, code: `F${n}`, keyCode: 111 + n };
  }
  if ([...name].length !== 1) return undefined;
  if (/^[a-z]$/i.test(name)) {
    return {
      key: name,
      code: `Key${name.toUpperCase()}`,
      keyCode: name.toUpperCase().charCodeAt(0),
      text: name,
    };
  }
  if (/^[0-9]$/.test(name)) {
    return { key: name, code: `Digit${name}`, keyCode: name.charCodeAt(0), text: name };
  }
  return { key: name, code: "", keyCode: 0, text: name };
}
