/** Explicit loopback URLs in terminal output are suggestions, not navigation requests. */
export function localServices(output: string): string[] {
  const found = new Set<string>();
  const urls = output.matchAll(/\bhttps?:\/\/[^\s<>"'\p{Cc}]+/giu);
  for (const [raw] of urls) {
    try {
      const url = new URL(raw.replace(/[),.;]+$/, ""));
      if (url.username || url.password || url.port === "0") continue;
      if (
        url.hostname !== "localhost" &&
        url.hostname !== "[::1]" &&
        !/^127(?:\.\d+){3}$/.test(url.hostname)
      )
        continue;
      found.add(url.href);
      if (found.size === 4) break;
    } catch {
      // Terminal text may contain an incomplete URL.
    }
  }
  return [...found];
}
