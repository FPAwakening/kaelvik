/**
 * Migration aliases for the Kaelvik rename: a new KAELVIK_* setting wins,
 * but an existing CIRQUA_* deployment keeps working while operators update
 * their configuration.
 */
export function withLegacyEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const copy: Record<string, string | undefined> = { ...env };
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith("CIRQUA_") || value === undefined) continue;
    const renamed = `KAELVIK_${key.slice("CIRQUA_".length)}`;
    if (copy[renamed] === undefined) copy[renamed] = value;
  }
  return copy;
}

/** Installs the aliases on the process environment at an entry point. */
export function installLegacyEnvAliases(env: NodeJS.ProcessEnv = process.env): void {
  for (const [key, value] of Object.entries(withLegacyEnv(env))) {
    if (value !== undefined && env[key] === undefined) env[key] = value;
  }
}
