import type { ToolDefinition } from "@kaelvik/engine";

export interface Viewport {
  width: number;
  height: number;
  deviceScaleFactor: number;
  mobile: boolean;
}

/** Device presets for `browser_viewport` and visual checks. */
export const VIEWPORT_PRESETS: Record<string, Viewport> = {
  desktop: { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
  laptop: { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false },
  wide: { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false },
  tablet: { width: 768, height: 1024, deviceScaleFactor: 2, mobile: true },
  "tablet-landscape": { width: 1024, height: 768, deviceScaleFactor: 2, mobile: true },
  mobile: { width: 390, height: 844, deviceScaleFactor: 3, mobile: true },
  "iphone-se": { width: 375, height: 667, deviceScaleFactor: 2, mobile: true },
  "pixel-7": { width: 412, height: 915, deviceScaleFactor: 2.625, mobile: true },
};

/** Pixel size of a PNG or JPEG, read from its header; zero when it is neither. */
export function imageSize(bytes: Buffer): { width: number; height: number } {
  if (bytes.length >= 24 && bytes.readUInt32BE(0) === 0x89504e47) {
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let at = 2;
    while (at + 9 < bytes.length) {
      if (bytes[at] !== 0xff) {
        at += 1;
        continue;
      }
      const marker = bytes[at + 1] ?? 0;
      // Start-of-frame markers (baseline, progressive, ...) carry the size; DHT, JPG and DAC do not.
      if (
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc
      ) {
        return { width: bytes.readUInt16BE(at + 7), height: bytes.readUInt16BE(at + 5) };
      }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        at += 2;
        continue;
      }
      at += 2 + bytes.readUInt16BE(at + 2);
    }
  }
  return { width: 0, height: 0 };
}

/** What a capture is of: the viewport, the whole page, or one element. */
export interface CaptureTarget {
  fullPage?: boolean;
  index?: number;
  selector?: string;
}

/** A capture with where it sits on the page, so pixels can be mapped back to elements. */
export interface Capture {
  data: Buffer;
  width: number;
  height: number;
  /** The capture's top-left corner in page (document) CSS pixels. */
  origin: { x: number; y: number };
  /** Image pixels per CSS pixel. */
  scale: number;
}

/** A rectangle in page (document) CSS pixels. */
export interface PageRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Longest side of a screenshot handed to a model; larger captures are scaled down to fit. */
export const MAX_SHOT_SIDE = 7680;

export const TOOLS: ToolDefinition[] = [
  {
    name: "browser_open",
    description:
      "Open an address in the agent's own headless browser (its own profile, whatever sign-ins it holds). Only local addresses and destinations the network policy allows. Returns the page title and final address.",
    parameters: {
      type: "object",
      properties: { url: { type: "string" } },
      required: ["url"],
    },
  },
  {
    name: "browser_read",
    description:
      "Read the open page: its title, text and the interactive elements, each numbered. The numbers are what browser_click and browser_type take.",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "browser_screenshot",
    description:
      "Capture a screenshot in the agent's own browser and look at it: the viewport by default, the whole page with full_page, or one element by its number from browser_read or a CSS selector. Use this to check layout, styling, canvas, charts or visual rendering after browser_open, browser_click or browser_type.",
    parameters: {
      type: "object",
      properties: {
        full_page: {
          type: "boolean",
          description: "Capture the whole scrollable page, not only what fits in the viewport.",
        },
        index: {
          type: "integer",
          description: "Capture only this element (number from browser_read).",
        },
        selector: {
          type: "string",
          description: "Capture only the first element matching this CSS selector.",
        },
      },
    },
    requiresVision: true,
  },
  {
    name: "browser_viewport",
    description: `Set the size of the agent's browser page before opening or capturing it: a device preset (${Object.keys(
      VIEWPORT_PRESETS,
    ).join(
      ", ",
    )}) or width and height in CSS pixels, with an optional device scale factor and mobile emulation (touch, mobile meta viewport). It stays until changed; reset restores the default.`,
    parameters: {
      type: "object",
      properties: {
        device: { type: "string", enum: Object.keys(VIEWPORT_PRESETS) },
        width: { type: "integer", minimum: 200, maximum: 3840 },
        height: { type: "integer", minimum: 200, maximum: 2160 },
        device_scale_factor: { type: "number", minimum: 1, maximum: 4 },
        mobile: { type: "boolean" },
        reset: { type: "boolean", description: "Go back to the browser's default window size." },
      },
    },
  },
  {
    name: "browser_scroll",
    description:
      "Scroll the page: to the top or bottom, by x/y pixels (default: most of one screen down), or until an element (number from browser_read, or CSS selector) is in view. Returns the new scroll position and page height.",
    parameters: {
      type: "object",
      properties: {
        to: { type: "string", enum: ["top", "bottom"] },
        x: { type: "integer" },
        y: { type: "integer" },
        index: { type: "integer" },
        selector: { type: "string" },
      },
    },
  },
  {
    name: "browser_hover",
    description:
      "Move the mouse over an element (number from browser_read, or CSS selector), for menus, tooltips and :hover styles.",
    parameters: {
      type: "object",
      properties: { index: { type: "integer" }, selector: { type: "string" } },
    },
  },
  {
    name: "browser_key",
    description:
      'Press a key in the page, like a person at the keyboard: "Enter", "Tab", "Escape", "Backspace", "ArrowDown", "PageDown", a single character, or a combination like "Control+A" or "Shift+Tab". With index or selector the element is focused first.',
    parameters: {
      type: "object",
      properties: {
        key: { type: "string" },
        index: { type: "integer" },
        selector: { type: "string" },
      },
      required: ["key"],
    },
  },
  {
    name: "browser_wait_for",
    description:
      "Wait until the page shows something: an element matching a CSS selector reaches a state (visible by default, or attached, hidden, detached), or some text appears. Without either, waits the given milliseconds. Gives up after timeout_ms (default 5000, at most 30000).",
    parameters: {
      type: "object",
      properties: {
        selector: { type: "string" },
        text: { type: "string" },
        state: { type: "string", enum: ["visible", "attached", "hidden", "detached"] },
        timeout_ms: { type: "integer", minimum: 0, maximum: 30000 },
      },
    },
  },
  {
    name: "browser_click",
    description: "Click an element by its number from browser_read.",
    parameters: {
      type: "object",
      properties: { index: { type: "integer" } },
      required: ["index"],
    },
  },
  {
    name: "browser_type",
    description: "Type text into an input by its number from browser_read.",
    parameters: {
      type: "object",
      properties: { index: { type: "integer" }, text: { type: "string" } },
      required: ["index", "text"],
    },
  },
  {
    name: "browser_upload",
    description:
      "Put workspace files into a file picker (an input[type=file] numbered by browser_read): up to 8 workspace-relative paths. The page reacts as if the person had picked the files.",
    parameters: {
      type: "object",
      properties: {
        index: { type: "integer" },
        paths: { type: "array", items: { type: "string" } },
      },
      required: ["index", "paths"],
    },
  },
  {
    name: "browser_tab_new",
    description:
      "Open a new tab in the agent's browser and make it the one tools act on; with url it goes straight there (the same address rules as browser_open apply).",
    parameters: {
      type: "object",
      properties: { url: { type: "string" } },
    },
  },
  {
    name: "browser_tabs",
    description:
      "List the tabs the agent's browser has open, numbered, marking the one the other browser tools act on.",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "browser_tab_switch",
    description:
      "Make another of the agent's tabs the one tools act on, by its number from browser_tabs.",
    parameters: {
      type: "object",
      properties: { index: { type: "integer" } },
      required: ["index"],
    },
  },
  {
    name: "browser_tab_close",
    description:
      "Close one of the agent's tabs by its number from browser_tabs; the active one when none is given.",
    parameters: {
      type: "object",
      properties: { index: { type: "integer" } },
    },
  },
  {
    name: "browser_console",
    description:
      "Recent console messages, uncaught errors and failed network requests from the open page.",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "browser_close",
    description: "Close the agent's browser when it is done verifying.",
    parameters: { type: "object", properties: {} },
  },
];
