/**
 * Independent reviews for hive-mind: several agents judge the same work, each
 * with a different job, and every finding is kept until it is proven or disproven.
 *
 * Results come only from an agent's own report when it stopped, as recorded by
 * `.claude/helpers/agent-tracker.cjs`. Nothing here accepts a result from the
 * session that asked for the review.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../shared/utils/atomic-file-write.js';
import { errorDetail } from '../shared/utils/error-detail.js';
import { generateId } from '../shared/utils/id.js';
import { readLiveAgents, REPORTED_FOR_MS, type LiveAgent } from './live-agents.js';
import { mofloDir } from './moflo-paths.js';
import { decide, type VotingRule } from './voting.js';

const REVIEWS_DIR = 'reviews';
const KEEP_REVIEWS_MS = 7 * 24 * 60 * 60 * 1000;
const SAFE_NAME = /^[\w-]{1,64}$/;

export type ReviewKind = 'findings' | 'choice';
export const OUTCOMES = ['confirmed', 'fixed', 'disproven', 'unresolved', 'duplicate'] as const;
export type Outcome = (typeof OUTCOMES)[number];

export interface Judge {
  job: string;
  instructions: string;
}

export interface Finding {
  id: string;
  title: string;
  where: string;
  trigger: string;
  wrongResult: string;
  /** No trigger or wrong result was given, so there is nothing to reproduce yet. */
  incomplete: boolean;
  job: string;
  agentId: string;
  outcome: 'open' | Outcome;
  evidence?: string;
  duplicateOf?: string;
  /** It had been confirmed before it was merged into `duplicateOf`. */
  wasConfirmed?: boolean;
}

interface Answer {
  agentId: string;
  job: string;
  readable: boolean;
  problem?: string;
  choice?: string;
  reason?: string;
  /** How many of this agent's recorded blocks have been read. */
  blocks: number;
}

interface Review {
  reviewId: string;
  kind: ReviewKind;
  question: string;
  requirements: string[];
  options: string[];
  rule: VotingRule;
  judges: Judge[];
  openedAt: string;
  answers: Answer[];
  findings: Finding[];
}

export interface OpenReviewInput {
  kind?: ReviewKind;
  question: string;
  requirements?: string[];
  options?: string[];
  rule: VotingRule;
  judges?: Judge[];
}

export const DEFAULT_JUDGES: Record<ReviewKind, Judge[]> = {
  findings: [
    { job: 'requirements', instructions: 'Check each requirement in turn. Look for one the work does not meet, or meets only in the common case.' },
    { job: 'edge-cases', instructions: 'Look for unusual input, leftover state from earlier versions, failures part way through, and other operating systems.' },
    { job: 'disprove', instructions: 'Assume the work is wrong and try to prove it. Trace real paths through the surrounding code, not only the changed lines.' },
  ],
  choice: [
    { job: 'simplicity', instructions: 'Judge which option is simplest to build, understand and maintain.' },
    { job: 'risk', instructions: 'Judge which option fails least badly, and is easiest to undo.' },
    { job: 'fit', instructions: 'Judge which option best fits how the existing project already works.' },
  ],
};

function reviewsDir(root: string): string {
  return join(mofloDir(root), REVIEWS_DIR);
}

function save(root: string, review: Review): void {
  mkdirSync(reviewsDir(root), { recursive: true });
  atomicWriteFileSync(join(reviewsDir(root), `${review.reviewId}.json`), JSON.stringify(review, null, 2));
}

function load(root: string, reviewId: unknown): Review {
  if (typeof reviewId !== 'string' || !SAFE_NAME.test(reviewId)) throw new Error('reviewId is required');
  try {
    return JSON.parse(readFileSync(join(reviewsDir(root), `${reviewId}.json`), 'utf8')) as Review;
  } catch (err) {
    throw new Error(`Review ${reviewId} could not be read: ${errorDetail(err, { firstLineOnly: true })}`);
  }
}

function removeOldReviews(root: string, now: number): void {
  if (!existsSync(reviewsDir(root))) return;
  for (const name of readdirSync(reviewsDir(root))) {
    const file = join(reviewsDir(root), name);
    try {
      if (now - statSync(file).mtimeMs > KEEP_REVIEWS_MS) rmSync(file, { force: true });
    } catch { /* already gone */ }
  }
}

/** An older recorder keeps no answers, so every judge would look silent. */
function assertRecorderKeepsAnswers(root: string): void {
  let source = '';
  try {
    source = readFileSync(join(root, '.claude', 'helpers', 'agent-tracker.cjs'), 'utf8');
  } catch { /* missing: same advice */ }
  if (!source.includes('moflo-review')) {
    throw new Error('This project\'s agent recorder is missing or too old to collect judges\' answers. Run `flo init upgrade`, then restart Claude Code.');
  }
}

function judgePrompt(review: Review, judge: Judge): string {
  const list = (title: string, items: string[]) => (items.length ? [`${title}:`, ...items.map((item) => `- ${item}`), ''] : []);
  const format = review.kind === 'findings'
    ? [
      'Report every problem you find, even if you are unsure. Each needs the input or state that triggers it and the wrong result it causes. Report no style issues. If you find nothing, use an empty list.',
      '',
      `<moflo-review id="${review.reviewId}" job="${judge.job}">`,
      '{"findings":[{"title":"...","where":"file:line","trigger":"...","wrongResult":"..."}]}',
    ]
    : [
      `Choose exactly one of: ${review.options.map((o) => JSON.stringify(o)).join(', ')}. Give your reason.`,
      '',
      `<moflo-review id="${review.reviewId}" job="${judge.job}">`,
      '{"choice":"...","reason":"..."}',
    ];
  return [
    `You are ${review.judges.length > 1 ? 'one of several independent judges' : 'an independent judge'}. Work alone, and change nothing.`,
    '',
    review.question,
    '',
    ...list('Requirements', review.requirements),
    `Your job: ${judge.instructions}`,
    '',
    'End your final report with your result as valid JSON inside this exact block. It is read automatically, so keep the tags unchanged.',
    ...format,
    '</moflo-review>',
  ].join('\n');
}

export function openReview(root: string, input: OpenReviewInput, now = Date.now()) {
  const kind = input.kind ?? 'findings';
  if (!(kind in DEFAULT_JUDGES)) throw new Error('kind must be "findings" or "choice"');
  if (typeof input.question !== 'string' || !input.question.trim()) throw new Error('question is required');
  const options = (input.options ?? []).map((option) => String(option).trim()).filter(Boolean);
  if (kind === 'choice' && new Set(options).size < 2) throw new Error('A choice needs at least two different options');
  const judges = input.judges?.length ? input.judges : DEFAULT_JUDGES[kind];
  if (judges.some((j) => !SAFE_NAME.test(j?.job ?? '') || !j.instructions?.trim())) {
    throw new Error('Each judge needs a job (letters, digits, - or _) and instructions');
  }
  if (new Set(judges.map((j) => j.job)).size !== judges.length) throw new Error('Each judge needs a different job');
  assertRecorderKeepsAnswers(root);

  removeOldReviews(root, now);
  const review: Review = {
    reviewId: generateId('review'),
    kind,
    question: input.question.trim(),
    requirements: input.requirements ?? [],
    options,
    rule: input.rule,
    judges,
    openedAt: new Date(now).toISOString(),
    answers: [],
    findings: [],
  };
  save(root, review);
  return {
    reviewId: review.reviewId,
    kind,
    ...(kind === 'choice' ? { rule: review.rule } : {}),
    judges: judges.map((judge) => ({ job: judge.job, prompt: judgePrompt(review, judge) })),
    next: 'Launch one agent per judge with the Agent tool, using its prompt unchanged. Do not tell a judge your own conclusion. When all have finished, call hive-mind_review with action "status".',
  };
}

const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');

const isTemplate = (...values: string[]) => values.every((value) => value === '...');

function addFinding(review: Review, agentId: string, job: string, raw: unknown): void {
  const fields = (raw !== null && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const trigger = text(fields.trigger);
  const wrongResult = text(fields.wrongResult);
  review.findings.push({
    id: `F${review.findings.length + 1}`,
    // Whatever the judge wrote is kept, even in the wrong shape.
    title: text(fields.title) || wrongResult || text(raw) || JSON.stringify(raw),
    where: text(fields.where),
    trigger,
    wrongResult,
    incomplete: !trigger || !wrongResult,
    job,
    agentId,
    outcome: 'open',
  });
}

function addAnswer(review: Review, agentId: string, job: string, bodies: string[]): void {
  const problems: string[] = [];
  const unreadable = (problem: string, body: string) => {
    problems.push(problem);
    // It may hold a real finding, so another judge's clean answer must not hide it.
    if (review.kind === 'findings' && body.trim()) addFinding(review, agentId, job, `Unreadable answer (${problem}): ${body.trim()}`);
  };
  let choice: string | undefined;
  let reason: string | undefined;
  if (review.kind === 'choice' && bodies.length > 1) problems.push('more than one vote');

  for (const body of bodies) {
    let parsed: Record<string, unknown> | null;
    try {
      parsed = JSON.parse(body.trim().replace(/^```(?:json)?\s*|\s*```$/g, ''));
    } catch {
      unreadable('not valid JSON', body);
      continue;
    }
    if (review.kind === 'choice') {
      choice = text(parsed?.choice);
      reason = text(parsed?.reason);
      if (!review.options.includes(choice)) problems.push(`"${choice}" is not one of the options`);
      else if (!reason || isTemplate(reason)) problems.push('no reason given');
      continue;
    }
    if (!Array.isArray(parsed?.findings)) {
      unreadable('no findings list', body);
      continue;
    }
    for (const raw of parsed.findings) {
      if (isTemplate(text(raw?.title), text(raw?.trigger), text(raw?.wrongResult))) problems.push('the example was returned unchanged');
      else addFinding(review, agentId, job, raw);
    }
  }
  const earlier = review.answers.find((a) => a.agentId === agentId);
  if (earlier) {
    // Resumed: what it adds is kept above, and its first answer keeps its standing.
    earlier.blocks += bodies.length;
    return;
  }
  review.answers.push({
    agentId,
    job,
    blocks: bodies.length,
    ...(problems.length > 0
      ? { readable: false, problem: problems.join('; ') }
      : { readable: true, ...(choice ? { choice, reason } : {}) }),
  });
}

/** Agent records are kept for a day, so later than that an answer may already be gone. */
const isExpired = (review: Review, now: number) => now - Date.parse(review.openedAt) > REPORTED_FOR_MS;

/**
 * Take in answers from agents that first started after the review opened. One
 * agent does one job. A resumed agent can add findings, but never a second vote.
 */
function collect(review: Review, agents: readonly LiveAgent[], now: number): boolean {
  if (isExpired(review, now)) return false;
  const openedAt = Date.parse(review.openedAt);
  const jobs = new Set(review.judges.map((j) => j.job));
  let changed = false;
  for (const agent of [...agents].reverse()) {
    if (Date.parse(agent.firstStartedAt) < openedAt) continue;
    const earlier = review.answers.find((a) => a.agentId === agent.agentId);
    if (earlier && review.kind === 'choice') continue;
    const answers = agent.answers.filter((a) => a.reviewId === review.reviewId && jobs.has(a.job));
    const unread = review.kind === 'choice'
      ? answers.filter((a) => a.at === answers[0].at)
      : answers.slice(earlier?.blocks ?? 0);
    if (unread.length === 0) continue;
    addAnswer(review, agent.agentId, earlier?.job ?? answers[0].job, unread.map((a) => a.body));
    changed = true;
  }
  return changed;
}

function describe(review: Review, now: number) {
  const judges = review.judges.map(({ job }) => {
    const answers = review.answers.filter((a) => a.job === job);
    const readable = answers.find((a) => a.readable);
    const state = readable ? 'answered' : answers.length ? 'unreadable' : 'no-answer';
    return { job, state, ...(state === 'unreadable' ? { problem: answers[answers.length - 1].problem } : {}) };
  });
  const missing = judges.filter((j) => j.state !== 'answered').map((j) => j.job);
  const relaunch = isExpired(review, now)
    ? 'This review is more than a day old, so answers may be lost. Open a new one.'
    : 'Launch a new agent for each with its prompt.';
  const base = { reviewId: review.reviewId, kind: review.kind, question: review.question, judges };

  if (review.kind === 'choice') {
    // The first readable answer for each job counts, so rerunning a judge cannot add votes.
    const votes = review.judges.flatMap(({ job }) => review.answers.find((a) => a.job === job && a.readable) ?? []);
    const tally = Object.fromEntries(review.options.map((o) => [o, votes.filter((v) => v.choice === o).length]));
    const { winner, status } = decide(review.rule, tally, review.judges.length);
    const verdict = status === 'pending' ? 'incomplete' : status;
    return {
      ...base,
      verdict,
      rule: review.rule,
      ...(winner ? { choice: winner } : {}),
      tally,
      votes: votes.map(({ job, choice, reason }) => ({ job, choice, reason })),
      dissent: winner ? votes.filter((v) => v.choice !== winner).map(({ job, choice, reason }) => ({ job, choice, reason })) : [],
      next: verdict === 'decided'
        ? 'Report the choice together with every dissent.'
        : verdict === 'no-decision'
          ? 'No option can meet the rule any more. Give the user the votes and reasons, and let them choose.'
          : `Still needed: ${missing.join(', ')}. ${relaunch}`,
    };
  }

  const distinct = review.findings.filter((f) => f.outcome !== 'duplicate');
  const has = (outcome: Finding['outcome']) => distinct.some((f) => f.outcome === outcome);
  const verdict = has('confirmed') ? 'fail'
    : missing.length ? 'incomplete'
      : has('open') ? 'needs-proof'
        : has('unresolved') ? 'ask-user'
          : 'pass';
  const next = {
    fail: 'At least one finding is confirmed. Fix it, then record it as "fixed" with the test or command that now passes. If the fix changed more than the finding needed, open a new review. Findings still open need proof too.',
    incomplete: `No result yet from: ${missing.join(', ')}. This is not a pass. ${relaunch}`,
    'needs-proof': 'Prove or disprove each open finding with a test or command, then record it with action "resolve".',
    'ask-user': 'Some findings could not be proven either way. Show them to the user and let them decide.',
    pass: 'Every judge answered, and every finding was disproven or fixed.',
  }[verdict];
  return {
    ...base,
    verdict,
    findings: distinct.map((f) => ({
      ...f,
      reportedBy: [...new Set([f, ...review.findings.filter((d) => d.duplicateOf === f.id)].map((x) => x.job))],
    })),
    duplicates: review.findings.filter((f) => f.outcome === 'duplicate').map(({ id, title, duplicateOf, evidence }) => ({ id, title, duplicateOf, evidence })),
    next,
  };
}

export function reviewStatus(root: string, reviewId: unknown, now = Date.now()) {
  const review = load(root, reviewId);
  if (collect(review, readLiveAgents(root, now), now)) save(root, review);
  return describe(review, now);
}

export interface ResolveInput {
  findingId?: unknown;
  outcome?: unknown;
  evidence?: unknown;
  duplicateOf?: unknown;
}

export function resolveFinding(root: string, reviewId: unknown, input: ResolveInput, now = Date.now()) {
  const review = load(root, reviewId);
  collect(review, readLiveAgents(root, now), now);
  const finding = review.findings.find((f) => f.id === input.findingId);
  if (!finding) throw new Error(`No finding ${String(input.findingId)} in this review`);
  const outcome = input.outcome as Outcome;
  if (!OUTCOMES.includes(outcome)) throw new Error(`outcome must be one of: ${OUTCOMES.join(', ')}`);
  const evidence = text(input.evidence);
  if (!evidence) throw new Error('evidence is required: what you ran and what it showed, or why two findings are the same');

  const confirmedCopy = review.findings.find((f) => f.duplicateOf === finding.id && f.wasConfirmed);
  if (confirmedCopy && outcome !== 'confirmed' && outcome !== 'fixed') {
    throw new Error(`${confirmedCopy.id} was confirmed before it was merged into ${finding.id}. Resolve ${confirmedCopy.id} on its own first`);
  }

  // Otherwise an unproven finding could be closed without anyone checking it.
  if (outcome === 'fixed' && finding.outcome !== 'confirmed' && finding.outcome !== 'fixed') {
    throw new Error(`${finding.id} is ${finding.outcome}. Only a confirmed finding can be marked fixed`);
  }

  if (outcome === 'duplicate') {
    const original = review.findings.find((f) => f.id === input.duplicateOf);
    if (!original || original === finding || original.outcome === 'duplicate') {
      throw new Error('duplicateOf must name another finding that is not itself a duplicate');
    }
    const proven = finding.outcome === 'confirmed' || finding.outcome === 'fixed';
    if (proven && original.outcome !== 'confirmed' && original.outcome !== finding.outcome) {
      throw new Error(`${finding.id} is ${finding.outcome}, so it cannot be merged into ${original.id}, which is ${original.outcome}`);
    }
    if (review.findings.some((f) => f.duplicateOf === finding.id)) {
      throw new Error(`Other findings are duplicates of ${finding.id}, so it must stay`);
    }
    finding.duplicateOf = original.id;
    finding.wasConfirmed ||= proven;
  } else {
    delete finding.duplicateOf;
    delete finding.wasConfirmed;
  }
  finding.outcome = outcome;
  finding.evidence = evidence;
  save(root, review);
  return describe(review, now);
}
