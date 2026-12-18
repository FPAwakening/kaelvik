/** The native page sits above the DOM; park it when the pane slides off screen or is hidden. */
export function watchBrowserBounds(node: HTMLElement, sessionId: string | undefined, tab: string) {
  let frame = 0;
  let fallback: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let last = "";
  const panel = node.closest(".panel");
  const update = () => {
    cancelAnimationFrame(frame);
    clearTimeout(fallback);
    frame = 0;
    if (stopped) return;
    const { x, y, width, height, right, bottom } = node.getBoundingClientRect();
    const visible =
      width > 0 &&
      height > 0 &&
      x >= -1 &&
      y >= -1 &&
      right <= window.innerWidth + 1 &&
      bottom <= window.innerHeight + 1;
    const dark = document.documentElement.dataset.mode !== "light";
    const key = visible ? [x, y, width, height, dark].join(":") : "";
    if (last === key) return;
    last = key;
    if (visible)
      void window.kaelvik
        .browserBounds({ sessionId, tab, rect: { x, y, width, height }, dark })
        .then((result) => {
          if (!result.ok && last === key) last = "";
        });
    else void window.kaelvik.browserHide(sessionId);
  };
  const schedule = () => {
    if (frame || stopped) return;
    frame = requestAnimationFrame(update);
    fallback = setTimeout(update, 100);
  };
  const size = new ResizeObserver(schedule);
  size.observe(node);
  if (panel) size.observe(panel);
  const visibility = new IntersectionObserver(schedule, { threshold: [0, 1] });
  visibility.observe(node);
  const theme = new MutationObserver(schedule);
  theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-mode"] });
  const session = node.closest("#session");
  if (session) theme.observe(session, { attributes: true, attributeFilter: ["style", "class"] });
  window.addEventListener("resize", schedule);
  window.addEventListener("scroll", schedule, true);
  document.addEventListener("transitionend", schedule);
  document.addEventListener("transitioncancel", schedule);
  update();
  return () => {
    stopped = true;
    clearTimeout(fallback);
    cancelAnimationFrame(frame);
    size.disconnect();
    visibility.disconnect();
    theme.disconnect();
    window.removeEventListener("resize", schedule);
    window.removeEventListener("scroll", schedule, true);
    document.removeEventListener("transitionend", schedule);
    document.removeEventListener("transitioncancel", schedule);
    if (last) void window.kaelvik.browserHide(sessionId);
  };
}
