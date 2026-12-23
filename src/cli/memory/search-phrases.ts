/**
 * Search phrases: extra wordings an entry can be found by (#1574).
 *
 * An entry has one embedding of its whole text, so an entry that covers several
 * facts matches no single question well. Each phrase is embedded and matched on
 * its own, and the entry ranks by its best match.
 *
 * The phrases are data and live in the entry's `metadata` (`{"triggers": [...]}`),
 * so they travel wherever the entry does. Their vectors are derived: they are kept
 * in a side table keyed by the phrase text, never synced, and computed again
 * wherever they are missing; see phrase-vectors.ts.
 *
 * Imports nothing: the session-start launcher loads the sync modules that use it.
 *
 * @module cli/memory/search-phrases
 */
export const MAX_PHRASES = 64;
/**
 * Long enough to carry over a whole typical lesson. Measured: 120 characters of a
 * merged lesson recovered almost none of the searches the merge lost, 1,000 all.
 */
export const MAX_PHRASE_CHARS = 1000;
/** Leaves room for other metadata under the daemon's 64 KB limit. */
const MAX_PHRASES_BYTES = 48 * 1024;

/** How the metadata of an entry with phrases can be told apart without parsing it. */
export const PHRASES_MARK = '"triggers"';

/** A JSON object, or null for anything else. Never throws. */
export function parseObject(json: unknown): Record<string, unknown> | null {
  if (typeof json !== 'string' || !json) return null;
  try {
    const parsed: unknown = JSON.parse(json);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** The usable phrases in a `triggers` value. Undefined when there is no such list. */
export function phraseList(triggers: unknown): string[] | undefined {
  return Array.isArray(triggers) ? triggers.filter((t): t is string => typeof t === 'string' && t.length > 0) : undefined;
}

/**
 * What a `metadata` column says about phrases. Undefined, for a writer that does not
 * know about them, is not the same as an empty list, which says they were removed.
 */
export function statedPhrases(metadataJson: unknown): string[] | undefined {
  // Most rows have none, and chunk metadata is large: look before parsing.
  if (typeof metadataJson !== 'string' || !metadataJson.includes(PHRASES_MARK)) return undefined;
  return phraseList(parseObject(metadataJson)?.triggers);
}

export function phrasesOf(metadataJson: unknown): string[] {
  return statedPhrases(metadataJson) ?? [];
}

/** Trimmed, without repeats. Throws, with what to do about it, when there are too many. */
export function checkPhrases(input: unknown): string[] {
  if (!Array.isArray(input) || input.some((t) => typeof t !== 'string')) throw new Error('triggers must be a list of strings');
  const phrases = [...new Set((input as string[]).map((t) => t.trim()).filter(Boolean))];
  const long = phrases.find((t) => t.length > MAX_PHRASE_CHARS);
  if (long) throw new Error(`a trigger is ${long.length} characters long; the most is ${MAX_PHRASE_CHARS}`);
  if (phrases.length > MAX_PHRASES || Buffer.byteLength(JSON.stringify(phrases)) > MAX_PHRASES_BYTES) {
    throw new Error(`too many triggers (${phrases.length}); the most is ${MAX_PHRASES} and ${MAX_PHRASES_BYTES / 1024} KB in all. Split the entry by subject`);
  }
  return phrases;
}

/** `metadata` with its phrases replaced. An empty list says "none", see `keepPhrases`. */
export function withPhrases(metadata: Record<string, unknown> | string | undefined | null, phrases: string[]): Record<string, unknown> {
  const base = typeof metadata === 'string' ? parseObject(metadata) : metadata;
  return { ...base, triggers: phrases };
}

/** The phrases that keep a removed entry findable: its name and all of its own wording. */
export function phrasesFromEntry(key: string, content: string): string[] {
  let rest = `${key.replace(/[_:-]+/g, ' ')}: ${content}`.trim();
  const phrases: string[] = [];
  while (rest.length > MAX_PHRASE_CHARS) {
    const space = rest.slice(0, MAX_PHRASE_CHARS + 1).search(/\s\S*$/);
    const end = space > MAX_PHRASE_CHARS / 2 ? space : MAX_PHRASE_CHARS;
    phrases.push(rest.slice(0, end).trimEnd());
    rest = rest.slice(end).trimStart();
  }
  return [...phrases, rest].filter(Boolean);
}
