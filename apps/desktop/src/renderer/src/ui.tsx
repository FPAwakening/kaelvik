import {
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

/** One item of a row's small menu. */
export interface MenuItem {
  label: string;
  /** Shows but cannot be picked. */
  off?: boolean;
  title?: string;
  /** Keeps the menu open after running, for toggles the person may flip more than once. */
  stay?: boolean;
  run: () => void;
}

/** A spot on screen, in viewport pixels. */
export interface Spot {
  x: number;
  y: number;
}

/**
 * The pointer spot a menu should open at. A keyboard-made click reports 0,0,
 * and the menu falls back to anchoring under its row.
 */
export function menuSpot(event: ReactMouseEvent): Spot | undefined {
  return event.clientX === 0 && event.clientY === 0
    ? undefined
    : { x: event.clientX, y: event.clientY };
}

/**
 * The little menu a `⋯` button or a right-click opens beside a row: a
 * transparent backdrop catches whichever click dismisses it. Given `at`, the
 * menu opens at the pointer like a native context menu, flipping off the
 * window's edges.
 */
export function RowMenu({
  items,
  at,
  onClose,
}: {
  items: MenuItem[];
  at?: Spot | undefined;
  onClose: () => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const [spot, setSpot] = useState(at);
  useLayoutEffect(() => {
    const box = menu.current?.getBoundingClientRect();
    if (box === undefined) return;
    // Without a pointer position (a keyboard click), anchor to the row the menu
    // was opened from. Fixed positioning keeps it out of a scroll container's
    // clip: an invisible menu would leave its backdrop eating every click.
    const row = menu.current?.parentElement?.getBoundingClientRect();
    const anchor =
      at ?? (row === undefined ? undefined : { x: row.right - box.width - 4, y: row.bottom + 2 });
    if (anchor === undefined) return;
    setSpot({
      x:
        anchor.x + box.width + 4 > window.innerWidth ? Math.max(4, anchor.x - box.width) : anchor.x,
      y:
        anchor.y + box.height + 4 > window.innerHeight
          ? Math.max(4, anchor.y - box.height)
          : anchor.y,
    });
  }, [at]);
  return (
    <>
      {/* biome-ignore lint/a11y/useKeyWithClickEvents lint/a11y/noStaticElementInteractions: a transparent backdrop whose only job is to catch the click that dismisses the menu */}
      <div className="menu-backdrop" onClick={onClose} onContextMenu={onClose} />
      <div
        className="row-menu"
        role="menu"
        ref={menu}
        style={
          spot === undefined
            ? undefined
            : { position: "fixed", left: spot.x, top: spot.y, right: "auto" }
        }
      >
        {items.map((item) => (
          <button
            type="button"
            role="menuitem"
            key={item.label}
            disabled={item.off === true}
            title={item.title}
            onClick={() => {
              if (item.stay !== true) onClose();
              item.run();
            }}
          >
            {item.label}
          </button>
        ))}
      </div>
    </>
  );
}

/**
 * The dimmed backdrop under a floating panel: a click outside closes it and
 * `Escape` is left to the panel's own input, which has focus.
 */
export function Backdrop({
  back,
  className,
  label,
  alert,
  onClose,
  children,
}: {
  /** The backdrop's own class, covering the window under the panel. */
  back: string;
  /** The floating panel's class. */
  className: string;
  label: string;
  /** A confirm dialog: `alertdialog` role and Escape on the backdrop, which has focus. */
  alert?: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: a click on the dimmed backdrop closes what floats over it
    <div
      className={back}
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      {...(alert === true
        ? {
            onKeyDown: (event: React.KeyboardEvent) => {
              if (event.key === "Escape") onClose();
            },
          }
        : {})}
    >
      {/* biome-ignore lint/a11y/useAriaPropsSupportedByRole: dialog and alertdialog both take a name */}
      <div
        className={className}
        role={alert === true ? "alertdialog" : "dialog"}
        aria-label={label}
      >
        {children}
      </div>
    </div>
  );
}

/** The largest a figure may be and the smallest it may shrink to, in px. */
const FIT_MAX = 28;
const FIT_MIN = 13;

/**
 * A big figure that shrinks its font, step by step, until the whole value fits
 * its box — the full text always shows, never a clipped "…". Re-measured when
 * the value or the box's width changes.
 */
export function Fit({
  className,
  title,
  children,
}: {
  className?: string | undefined;
  title?: string | undefined;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null) return;
    const shrink = () => {
      for (let size = FIT_MAX; size >= FIT_MIN; size--) {
        el.style.fontSize = `${size}px`;
        if (el.scrollWidth <= el.clientWidth) return;
      }
    };
    shrink();
    const observer = new ResizeObserver(shrink);
    observer.observe(el);
    return () => observer.disconnect();
  });
  return (
    <div ref={ref} className={className} title={title}>
      {children}
    </div>
  );
}
