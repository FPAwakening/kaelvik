/** Normalize human input only. The runtime checks the destination against policy. */
export function browserAddress(input: string): string | undefined {
  const raw = input.trim();
  if (!raw || /[\r\n\t\\]/.test(raw)) return undefined;
  const explicit = /^https?:\/\//i.test(raw);
  if (!explicit) {
    if (/^[/?#]/.test(raw)) return undefined;
    // A single-label intranet host and a scheme can both precede a colon.
    const hostPort = /^([a-z\d][a-z\d.-]*):(\d+)(?:[/?#]|$)/i.exec(raw);
    if (/^[a-z][\w+.-]*:/i.test(raw)) {
      if (hostPort === null || Number(hostPort[2]) < 1) return undefined;
      if (
        /^(https?|file|javascript|data|blob|about|ftp|wss?|mailto|tel|chrome|vbscript)$/i.test(
          hostPort[1] ?? "",
        )
      )
        return undefined;
    }
  }
  try {
    const url = new URL(explicit ? raw : `https://${raw}`);
    if (url.username || url.password || url.port === "0") return undefined;
    const host = url.hostname;
    if (
      !explicit &&
      (host === "localhost" ||
        host.endsWith(".localhost") ||
        host === "[::1]" ||
        host === "0.0.0.0" ||
        /^127(?:\.\d+){3}$/.test(host))
    ) {
      return new URL(`http://${raw}`).href;
    }
    return url.href;
  } catch {
    return undefined;
  }
}
