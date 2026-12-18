/** Migration aliases for the Kaelvik rename; an explicit KAELVIK_* value wins. */
export function installLegacyEnvAliases(): void {
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("CIRQUA_") || value === undefined) continue;
    const renamed = `KAELVIK_${key.slice("CIRQUA_".length)}`;
    if (process.env[renamed] === undefined) process.env[renamed] = value;
  }
}

installLegacyEnvAliases();
