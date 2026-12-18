/**
 * Set while a full-window overlay (the picture lightbox) is up. An embedded
 * browser view draws above every DOM element — z-index cannot beat it — so
 * the work panel parks its presented page while this says open and pins it
 * back when it clears.
 */
const listeners = new Set<(open: boolean) => void>();
let open = false;

export function overlayOpen(): boolean {
  return open;
}

export function setOverlayOpen(next: boolean): void {
  if (open === next) return;
  open = next;
  for (const listener of listeners) listener(next);
}

export function onOverlay(listener: (open: boolean) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
