interface LayoutMetrics {
  cssVisualViewport?: { clientWidth?: number; clientHeight?: number };
  cssLayoutViewport?: { clientWidth?: number; clientHeight?: number };
  visualViewport?: { clientWidth?: number; clientHeight?: number };
  layoutViewport?: { clientWidth?: number; clientHeight?: number };
}

/**
 * The CSS viewport size. CDP's viewports carry `clientWidth`/`clientHeight`
 * (not `width`/`height`, which only its content-size rectangles have).
 */
export function viewportSize(metrics: LayoutMetrics): { width: number; height: number } {
  const viewport =
    metrics.cssVisualViewport ??
    metrics.cssLayoutViewport ??
    metrics.visualViewport ??
    metrics.layoutViewport ??
    {};
  return {
    width: Math.max(0, Math.round(viewport.clientWidth ?? 0)),
    height: Math.max(0, Math.round(viewport.clientHeight ?? 0)),
  };
}

/** Width and height from a JPEG's start-of-frame header, or `undefined` when there is none. */
export function jpegSize(bytes: Uint8Array): { width: number; height: number } | undefined {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  let at = 2;
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) return undefined;
    const marker = bytes[at + 1] ?? 0;
    // Fill bytes and markers that carry no length.
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      at += 2;
      continue;
    }
    const length = ((bytes[at + 2] ?? 0) << 8) | (bytes[at + 3] ?? 0);
    if (length < 2) return undefined;
    // SOF0–SOF15, except DHT (C4), JPG (C8) and DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (at + 9 > bytes.length) return undefined;
      const height = ((bytes[at + 5] ?? 0) << 8) | (bytes[at + 6] ?? 0);
      const width = ((bytes[at + 7] ?? 0) << 8) | (bytes[at + 8] ?? 0);
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
    if (marker === 0xd9 || marker === 0xda) return undefined;
    at += 2 + length;
  }
  return undefined;
}
