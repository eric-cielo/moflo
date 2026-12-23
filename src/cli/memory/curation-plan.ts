/**
 * Curating lessons without losing them (#1574): what a plan of merges, rewrites and
 * removals writes, and whether searches still find their lesson afterwards.
 *
 * Pure: `commands/memory-curate.ts` reads the store, writes and searches.
 *
 * @module cli/memory/curation-plan
 */
import { detectToolCallMarkup } from './tool-call-markup.js';
import { checkPhrases, phrasesFromEntry, phrasesOf, withPhrases } from './search-phrases.js';

export interface CurationPlan {
  /** Task-style searches, and the lessons (by their key before the plan) that answer each. */
  queries: Array<{ query: string; expect: string[] }>;
  /** `value` defaults to the text `into` has now. `from` may name lessons already deleted. */
  merge?: Array<{ into: string; from: string[]; value?: string; triggers?: string[]; tags?: string[] }>;
  rewrite?: Array<{ key: string; value: string; triggers?: string[]; tags?: string[] }>;
  retire?: string[];
}

export interface Lesson {
  key: string;
  content: string;
  tags: string[];
  metadata: string | null;
  active: boolean;
}

export interface Operations {
  stores: Array<{ key: string; value: string; tags: string[]; metadata: Record<string, unknown> }>;
  deletes: string[];
}

/**
 * Old lessons can end in captured tool-call markup, which the store refuses. Their
 * wording is still worth keeping, up to where the markup starts.
 */
function withoutMarkup(phrase: string): string {
  let text = phrase;
  for (let hit = detectToolCallMarkup(text); hit; hit = detectToolCallMarkup(text)) text = text.slice(0, hit.index).trimEnd();
  return text;
}

const isText = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const isKeys = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every(isText);

const isOptionalList = (v: unknown): boolean => v === undefined || (Array.isArray(v) && v.every(isText));

/** Check the shape of a plan file. Throws with the first thing that is wrong. */
export function parsePlan(json: string): CurationPlan {
  const plan = JSON.parse(json) as CurationPlan;
  if (!plan || typeof plan !== 'object' || !Array.isArray(plan.queries) || plan.queries.length === 0) {
    throw new Error('the plan needs "queries": a list of {"query", "expect"}');
  }
  for (const list of [plan.merge, plan.rewrite, plan.retire]) {
    if (list !== undefined && !Array.isArray(list)) throw new Error('"merge", "rewrite" and "retire" must be lists');
  }
  for (const q of plan.queries) if (!isText(q?.query) || !isKeys(q.expect)) throw new Error(`a query needs "query" and "expect": ${JSON.stringify(q)}`);
  for (const m of plan.merge ?? []) {
    if (!isText(m?.into) || !isKeys(m.from) || (m.value !== undefined && !isText(m.value))) throw new Error(`a merge needs "into" and "from": ${JSON.stringify(m)}`);
  }
  for (const r of plan.rewrite ?? []) if (!isText(r?.key) || !isText(r.value)) throw new Error(`a rewrite needs "key" and "value": ${JSON.stringify(r)}`);
  for (const entry of [...(plan.merge ?? []), ...(plan.rewrite ?? [])]) {
    if (!isOptionalList(entry.triggers) || !isOptionalList(entry.tags)) throw new Error(`"triggers" and "tags" must be lists: ${JSON.stringify(entry)}`);
  }
  if (plan.retire?.length && !isKeys(plan.retire)) throw new Error('"retire" must be a list of keys');
  return plan;
}

/**
 * The writes a plan comes down to. A merged lesson keeps the wording of every lesson it
 * replaces, and its own former wording, as search phrases.
 */
export function planOperations(plan: CurationPlan, lessons: Map<string, Lesson>): Operations {
  const stores: Operations['stores'] = [];
  const deletes: string[] = [];
  const used = new Set<string>();
  const claim = (key: string): void => {
    if (used.has(key)) throw new Error(`"${key}" appears twice in the plan`);
    used.add(key);
  };
  const need = (key: string): Lesson => {
    const lesson = lessons.get(key);
    if (!lesson) throw new Error(`no lesson "${key}"`);
    return lesson;
  };
  const needActive = (key: string): Lesson => {
    const lesson = need(key);
    if (!lesson.active) throw new Error(`"${key}" was already deleted`);
    return lesson;
  };

  for (const merge of plan.merge ?? []) {
    claim(merge.into);
    const into = lessons.get(merge.into)?.active ? lessons.get(merge.into)! : undefined;
    const value = merge.value ?? into?.content;
    if (value === undefined) throw new Error(`"${merge.into}" does not exist yet, so its merge needs a "value"`);
    const phrases = [...(merge.triggers ?? []), ...phrasesOf(into?.metadata)];
    if (into && into.content !== value) phrases.push(...phrasesFromEntry(into.key, withoutMarkup(into.content)));
    const tags = new Set(merge.tags ?? into?.tags ?? []);
    for (const key of merge.from) {
      claim(key);
      const from = need(key);
      phrases.push(...phrasesOf(from.metadata), ...phrasesFromEntry(key, withoutMarkup(from.content)));
      if (!merge.tags) for (const tag of from.tags) if (!tag.startsWith('source:') || !into) tags.add(tag);
      if (from.active) deletes.push(key);
    }
    let triggers: string[];
    try {
      triggers = checkPhrases(phrases.map(withoutMarkup));
    } catch (err) {
      throw new Error(`merge into "${merge.into}": ${(err as Error).message}`);
    }
    stores.push({ key: merge.into, value, tags: [...tags], metadata: withPhrases(into?.metadata, triggers) });
  }
  for (const rewrite of plan.rewrite ?? []) {
    claim(rewrite.key);
    const lesson = needActive(rewrite.key);
    const triggers = checkPhrases(rewrite.triggers ?? phrasesOf(lesson.metadata));
    stores.push({ key: rewrite.key, value: rewrite.value, tags: rewrite.tags ?? lesson.tags, metadata: withPhrases(lesson.metadata, triggers) });
  }
  for (const key of plan.retire ?? []) {
    claim(key);
    // Already deleted: a plan that was interrupted can be run again.
    if (need(key).active) deletes.push(key);
  }
  for (const { query, expect } of plan.queries) {
    for (const key of expect) need(key);
    if (expect.every((key) => plan.retire?.includes(key))) throw new Error(`the search "${query}" expects only lessons the plan retires`);
  }
  // Checked here, before anything is written: a refusal halfway leaves half a plan.
  for (const s of stores) {
    if ([s.value, ...phrasesOf(JSON.stringify(s.metadata))].some((text) => detectToolCallMarkup(text))) {
      throw new Error(`the new text or triggers of "${s.key}" contain tool-call markup`);
    }
  }
  return { stores, deletes };
}

/** Lessons that count as an answer: those named, and any the plan makes one with them. */
export function acceptedKeys(plan: CurationPlan, expect: string[]): Set<string> {
  const accepted = new Set(expect);
  for (const merge of plan.merge ?? []) {
    const group = [merge.into, ...merge.from];
    if (group.some((key) => expect.includes(key))) group.forEach((key) => accepted.add(key));
  }
  return accepted;
}

/** Merges no search asks about, so nothing measures them. */
export function unmeasuredMerges(plan: CurationPlan): string[] {
  const asked = new Set(plan.queries.flatMap((q) => q.expect));
  return (plan.merge ?? []).filter((m) => ![m.into, ...m.from].some((key) => asked.has(key))).map((m) => m.into);
}

export interface Measurement {
  /** Per query, the place of its lesson; 0 when it is not in the first {@link SHOWN}. */
  places: number[];
  medianMs: number;
}

export const TOP = 3;
export const SHOWN = 8;
export const found = (m: Measurement, within: number): number => m.places.filter((p) => p > 0 && p <= within).length;

/** Whether one search lost its lesson, or lost it from the top. */
export const isLost = (was: number, now: number): boolean => was > 0 && (now === 0 || (was <= TOP && now > TOP));

/** Fewer searches finding their lesson, in the first 3 or the first 8, is worse. */
export function isWorse(before: Measurement, after: Measurement): boolean {
  return found(after, TOP) < found(before, TOP) || found(after, SHOWN) < found(before, SHOWN);
}
