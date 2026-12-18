/** Just enough semantic versioning for compatibility ranges and updates. */
type Parts = [number, number, number, string];

export function parseVersion(text: string): Parts | undefined {
  const match =
    /^v?(\d+)(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(
      text.trim(),
    );
  if (match === null) return undefined;
  const part = (value: string | undefined) =>
    value === undefined || /[xX*]/.test(value) ? 0 : Number(value);
  return [Number(match[1]), part(match[2]), part(match[3]), match[4] ?? ""];
}

/** Negative when `a` is older than `b`, positive when newer, zero when the same. */
export function compareVersions(a: string, b: string): number {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (x === undefined || y === undefined) return a.localeCompare(b);
  for (let index = 0; index < 3; index += 1) {
    const difference = (x[index] as number) - (y[index] as number);
    if (difference !== 0) return difference;
  }
  // A pre-release comes before its release.
  if (x[3] === y[3]) return 0;
  if (x[3] === "") return 1;
  if (y[3] === "") return -1;
  // SemVer compares dot-separated identifiers, not localized strings.
  const left = x[3].split(".");
  const right = y[3].split(".");
  for (let i = 0; i < Math.min(left.length, right.length); i += 1) {
    const aPart = left[i] as string;
    const bPart = right[i] as string;
    if (aPart === bPart) continue;
    const aNumeric = /^\d+$/.test(aPart);
    const bNumeric = /^\d+$/.test(bPart);
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
    if (aNumeric) {
      const difference = BigInt(aPart) - BigInt(bPart);
      if (difference === 0n) continue;
      return difference < 0n ? -1 : 1;
    }
    return aPart < bPart ? -1 : 1;
  }
  return left.length - right.length;
}

function satisfiesOne(version: string, comparator: string): boolean {
  const text = comparator.trim();
  if (text === "" || text === "*" || /^[xX]$/.test(text)) return true;
  const match = /^(\^|~|>=|<=|>|<|=)?\s*(.+)$/.exec(text);
  if (match === null) return false;
  const operator = match[1] ?? "=";
  const bound = parseVersion(match[2] as string);
  const actual = parseVersion(version);
  if (bound === undefined || actual === undefined) return false;
  const order = compareVersions(version, match[2] as string);
  switch (operator) {
    case ">=":
      return order >= 0;
    case "<=":
      return order <= 0;
    case ">":
      return order > 0;
    case "<":
      return order < 0;
    case "^":
      return order >= 0 && (bound[0] > 0 ? actual[0] === bound[0] : actual[1] === bound[1]);
    case "~":
      return order >= 0 && actual[0] === bound[0] && actual[1] === bound[1];
    default: {
      // "1" or "1.2" or "1.x" means any version within it.
      const given = (match[2] as string)
        .split(".")
        .filter((piece) => !/^[xX*]$/.test(piece)).length;
      return (
        actual.slice(0, Math.min(given, 3)).every((value, index) => value === bound[index]) &&
        (given >= 3 ? order === 0 : true)
      );
    }
  }
}

/** The release line a `X.Y.Z-dev.N` stamp was cut after: an engines floor compares that base, not the stamp. */
export function releaseBase(version: string): string {
  const parsed = parseVersion(version);
  return parsed?.[3].startsWith("dev.") ? `${parsed[0]}.${parsed[1]}.${parsed[2]}` : version;
}

/** Whether `version` falls in `range`: space means "and", "||" means "or". */
export function satisfies(version: string, range: string): boolean {
  return range.split("||").some((alternative) =>
    alternative
      .trim()
      .replace(/(>=|<=|>|<|=|\^|~)\s+/g, "$1")
      .split(/\s+/)
      .every((comparator) => satisfiesOne(version, comparator)),
  );
}
