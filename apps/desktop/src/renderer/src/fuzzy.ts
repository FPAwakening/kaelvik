/**
 * Loose matching for the settings filter. Every whitespace-separated token of
 * the query must be found: as a plain substring anywhere in the text, or as a
 * subsequence — order kept, gaps allowed — of one single word of it, so "mdl"
 * finds "model" and "白单" finds "白名单". Subsequences never span words: over
 * a whole line of keywords nearly any short query would match.
 */
export function fuzzyMatch(text: string, query: string): boolean {
  const haystack = text.toLowerCase();
  const words = haystack.split(/[\s,，、;；/|]+/).filter((word) => word !== "");
  const within = (word: string, token: string) => {
    let at = 0;
    for (const ch of word) {
      if (ch === token[at]) at += 1;
      if (at === token.length) return true;
    }
    return false;
  };
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token !== "")
    .every((token) => haystack.includes(token) || words.some((word) => within(word, token)));
}
