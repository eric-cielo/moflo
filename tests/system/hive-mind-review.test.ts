/**
 * hive-mind_review through the real recorder and the real MCP tools.
 *
 * Agent events use the payload Claude Code sends. A live run with real agents is
 * `npm run test:real-agent`; these tests cover the ways a result could be faked,
 * lost or counted twice.
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reviewStatus } from '../../src/cli/services/hive-review.js';
import { hiveMindTools } from '../../src/cli/mcp-tools/hive-mind-tools.js';

const HOOK = resolve(__dirname, '../../.claude/helpers/agent-tracker.cjs');
const reviewTool = hiveMindTools.find((t) => t.name === 'hive-mind_review')!;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const review = async (input: Record<string, unknown>) => (await reviewTool.handler(input)) as any;

let root: string;
const helper = () => join(root, '.claude', 'helpers', 'agent-tracker.cjs');

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'moflo-hive-review-'));
  mkdirSync(join(root, '.claude', 'helpers'), { recursive: true });
  copyFileSync(HOOK, helper());
  vi.stubEnv('CLAUDE_PROJECT_DIR', root);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function hook(command: string, agentId: string, extra: Record<string, unknown> = {}) {
  const result = spawnSync(process.execPath, [helper(), command], {
    input: JSON.stringify({ session_id: 's1', agent_id: agentId, agent_type: 'reviewer', ...extra }),
    encoding: 'utf8', timeout: 30_000,
  });
  expect(result).toMatchObject({ status: 0, stdout: '', stderr: '' });
}
const start = (id: string) => hook('record-agent-start', id);
const stop = (id: string, message: string, extra = {}) => hook('record-agent-stop', id, { last_assistant_message: message, ...extra });
const block = (id: string, job: string, body: unknown) =>
  `Done.\n<moflo-review id="${id}" job="${job}">\n${typeof body === 'string' ? body : JSON.stringify(body)}\n</moflo-review>`;
function judge(agentId: string, reviewId: string, job: string, body: unknown) {
  start(agentId);
  stop(agentId, block(reviewId, job, body));
}

const bug = { title: 'Drops the last item', where: 'a.ts:3', trigger: 'a list of one', wrongResult: 'returns nothing' };
const none = { findings: [] };
const JOBS = ['requirements', 'edge-cases', 'disprove'];
const open = async (extra = {}) => {
  const opened = await review({ action: 'open', question: 'Is a.ts correct?', requirements: ['keeps every item'], ...extra });
  expect(opened.error).toBeUndefined();
  return opened;
};
const status = (reviewId: string) => review({ action: 'status', reviewId });

describe('hive-mind_review: findings', () => {
  it('gives each judge a different job, the requirements, and no result to copy', async () => {
    const opened = await open();
    expect(opened.judges.map((j: { job: string }) => j.job)).toEqual(JOBS);
    for (const { prompt } of opened.judges) expect(prompt).toContain('keeps every item');
    expect(new Set(opened.judges.map((j: { prompt: string }) => j.prompt)).size).toBe(3);
  });

  it('keeps a finding only one judge reported, and fails once it is confirmed', async () => {
    const { reviewId } = await open();
    judge('a1', reviewId, JOBS[0], none);
    judge('a2', reviewId, JOBS[1], { findings: [bug] });
    judge('a3', reviewId, JOBS[2], none);
    const before = await status(reviewId);
    expect(before).toMatchObject({ verdict: 'needs-proof', findings: [{ id: 'F1', outcome: 'open', reportedBy: ['edge-cases'] }] });

    const after = await review({ action: 'resolve', reviewId, findingId: 'F1', outcome: 'confirmed', evidence: 'test fails with [1]' });
    expect(after.verdict).toBe('fail');
  });

  it('passes only when every judge answered and every finding was disproven', async () => {
    const { reviewId } = await open();
    judge('a1', reviewId, JOBS[0], { findings: [bug] });
    judge('a2', reviewId, JOBS[1], none);
    const resolved = await review({ action: 'resolve', reviewId, findingId: 'F1', outcome: 'disproven', evidence: 'returned [1]' });
    expect(resolved).toMatchObject({ verdict: 'incomplete', judges: [{}, {}, { job: 'disprove', state: 'no-answer' }] });
    judge('a3', reviewId, JOBS[2], none);
    expect((await status(reviewId)).verdict).toBe('pass');
  });

  it('passes once a confirmed finding is fixed, and only a confirmed one can be', async () => {
    const { reviewId } = await open({ judges: [{ job: 'independent', instructions: 'Find every problem.' }] });
    judge('a1', reviewId, 'independent', { findings: [bug, { ...bug, title: 'Another' }] });
    const resolve = (findingId: string, outcome: string, extra = {}) =>
      review({ action: 'resolve', reviewId, findingId, outcome, evidence: 'ran the test', ...extra });

    expect((await resolve('F1', 'fixed')).error).toMatch(/F1 is open. Only a confirmed finding can be marked fixed/);
    expect((await resolve('F2', 'disproven')).verdict).toBe('needs-proof');
    expect((await resolve('F2', 'fixed')).error).toMatch(/F2 is disproven/);

    expect((await resolve('F1', 'confirmed')).verdict).toBe('fail');
    expect((await resolve('F1', 'fixed', { evidence: '' })).error).toMatch(/evidence is required/);
    expect(await resolve('F1', 'fixed')).toMatchObject({ verdict: 'pass', findings: [{ id: 'F1', outcome: 'fixed' }, {}] });
  });

  it('can mark a finding fixed when a confirmed copy was merged into it', async () => {
    const { reviewId } = await open({ judges: [{ job: 'independent', instructions: 'Find every problem.' }] });
    judge('a1', reviewId, 'independent', { findings: [bug, bug] });
    const resolve = (findingId: string, outcome: string, extra = {}) =>
      review({ action: 'resolve', reviewId, findingId, outcome, evidence: 'ran the test', ...extra });
    await resolve('F1', 'confirmed');
    await resolve('F2', 'confirmed');
    await resolve('F2', 'duplicate', { duplicateOf: 'F1' });
    expect((await resolve('F1', 'fixed')).verdict).toBe('pass');
  });

  it('does not let a fixed finding vanish into one that was never proven', async () => {
    const { reviewId } = await open({ judges: [{ job: 'independent', instructions: 'Find every problem.' }] });
    judge('a1', reviewId, 'independent', { findings: [bug, bug] });
    const resolve = (findingId: string, outcome: string, extra = {}) =>
      review({ action: 'resolve', reviewId, findingId, outcome, evidence: 'ran the test', ...extra });
    await resolve('F2', 'confirmed');
    await resolve('F2', 'fixed');
    expect((await resolve('F2', 'duplicate', { duplicateOf: 'F1' })).error).toMatch(/F2 is fixed, so it cannot be merged into F1, which is open/);
    await resolve('F1', 'confirmed');
    await resolve('F2', 'duplicate', { duplicateOf: 'F1' });
    expect((await resolve('F1', 'disproven')).error).toMatch(/F2 was confirmed before it was merged/);
  });

  it('needs an answer from every judge when there are more than three', async () => {
    const jobs = ['requirements', 'edge-cases', 'disprove', 'security', 'performance'];
    const { reviewId, judges } = await open({ judges: jobs.map((job) => ({ job, instructions: `Judge ${job}.` })) });
    expect(judges.map((j: { job: string }) => j.job)).toEqual(jobs);
    jobs.slice(0, 4).forEach((job, i) => judge(`a${i}`, reviewId, job, none));
    expect((await status(reviewId)).verdict).toBe('incomplete');
    judge('a4', reviewId, jobs[4], none);
    expect((await status(reviewId)).verdict).toBe('pass');
  });

  it('is incomplete, never a pass, when no agent ran', async () => {
    const { reviewId } = await open();
    expect((await status(reviewId)).verdict).toBe('incomplete');
  });

  it('has no input through which the calling session can submit a result', async () => {
    const { reviewId } = await open();
    const forged = { answers: [{ agentId: 'x', job: JOBS[0], readable: true }], findings: [], result: none, body: block(reviewId, JOBS[0], none), agentId: 'x' };
    expect((await review({ action: 'status', reviewId, ...forged })).judges.map((j: { state: string }) => j.state))
      .toEqual(['no-answer', 'no-answer', 'no-answer']);
    expect((await review({ action: 'submit', reviewId, ...forged })).success).toBe(false);
  });

  it('ignores an agent it never saw start, and one that started before the review', async () => {
    start('early');
    await new Promise((done) => setTimeout(done, 20));
    const { reviewId } = await open();
    start('early'); // resumed after the review opened
    stop('early', block(reviewId, JOBS[0], none));
    stop('ghost', block(reviewId, JOBS[1], none));
    expect((await status(reviewId)).judges.map((j: { state: string }) => j.state)).toEqual(['no-answer', 'no-answer', 'no-answer']);
  });

  it('keeps an answer whose closing tag is missing, even after a clean rerun', async () => {
    const { reviewId } = await open();
    start('a1');
    stop('a1', `<moflo-review id="${reviewId}" job="${JOBS[0]}">\n{"findings":[{"title":"SQL injection"`);
    JOBS.forEach((job, i) => judge(`b${i}`, reviewId, job, none));
    const result = await status(reviewId);
    expect(result.verdict).toBe('needs-proof');
    expect(result.findings[0].title).toContain('SQL injection');
  });

  it('adds what a resumed judge finds later to its first answer', async () => {
    const { reviewId } = await open();
    JOBS.forEach((job, i) => judge(`a${i}`, reviewId, job, none));
    expect((await status(reviewId)).verdict).toBe('pass');
    judge('a0', reviewId, JOBS[0], { findings: [bug] });
    expect(await status(reviewId)).toMatchObject({ verdict: 'needs-proof', findings: [{ title: bug.title }] });
    expect((await status(reviewId)).findings).toHaveLength(1);
  });

  it('does not lose a confirmed finding when the one it was merged into is disproven', async () => {
    const { reviewId } = await open();
    judge('a1', reviewId, JOBS[0], { findings: [bug, { ...bug, title: 'Same' }] });
    const resolve = (input: Record<string, unknown>) => review({ action: 'resolve', reviewId, evidence: 'ran it', ...input });
    await resolve({ findingId: 'F1', outcome: 'confirmed' });
    await resolve({ findingId: 'F2', outcome: 'confirmed' });
    expect((await resolve({ findingId: 'F2', outcome: 'duplicate', duplicateOf: 'F1' })).success).toBe(true);
    expect((await resolve({ findingId: 'F1', outcome: 'disproven' })).error).toContain('F2 was confirmed');
    await resolve({ findingId: 'F2', outcome: 'disproven' });
    expect((await resolve({ findingId: 'F1', outcome: 'disproven' })).success).toBe(true);
  });

  it('counts an agent once, and its first answer stands when it is resumed', async () => {
    const { reviewId } = await open();
    judge('a1', reviewId, JOBS[0], { findings: [bug] });
    judge('a1', reviewId, JOBS[1], none);
    const result = await status(reviewId);
    expect(result.findings).toHaveLength(1);
    expect(result.judges.map((j: { state: string }) => j.state)).toEqual(['answered', 'no-answer', 'no-answer']);
  });

  it.each([['broken JSON', '{ nope: SQL injection }'], ['no list', { note: 'SQL injection' }], ['too long', { findings: [], pad: `SQL injection${'x'.repeat(70_000)}` }]])(
    'does not let a clean rerun hide an answer with %s', async (_name, body) => {
      const { reviewId } = await open();
      judge('a1', reviewId, JOBS[0], body);
      judge('a2', reviewId, JOBS[1], none);
      judge('a3', reviewId, JOBS[2], none);
      expect(await status(reviewId)).toMatchObject({ verdict: 'incomplete', judges: [{ state: 'unreadable' }, {}, {}] });
      judge('a4', reviewId, JOBS[0], none);
      const rerun = await status(reviewId);
      expect(rerun.verdict).toBe('needs-proof');
      expect(rerun.findings[0].title).toContain('SQL injection');
    });

  it('reads an answer that quotes the closing tag', async () => {
    const { reviewId } = await open();
    judge('a1', reviewId, JOBS[0], { findings: [{ ...bug, title: 'Breaks on </moflo-review> in input' }] });
    expect((await status(reviewId)).findings).toMatchObject([{ title: 'Breaks on </moflo-review> in input', incomplete: false }]);
  });

  it('keeps the findings of every block one agent wrote, but counts it for one job', async () => {
    const { reviewId } = await open();
    start('a1');
    stop('a1', `${block(reviewId, JOBS[0], { findings: [bug] })}\n${block(reviewId, JOBS[1], none)}`);
    const result = await status(reviewId);
    expect(result.findings).toHaveLength(1);
    expect(result.judges.map((j: { state: string }) => j.state)).toEqual(['answered', 'no-answer', 'no-answer']);
  });

  it('does not accept the example from the prompt as an answer', async () => {
    const { reviewId, judges } = await open();
    start('echo');
    stop('echo', judges[0].prompt);
    expect(await status(reviewId)).toMatchObject({ verdict: 'incomplete', findings: [], judges: [{ state: 'unreadable' }, {}, {}] });
  });

  it('keeps a finding written as plain text', async () => {
    const { reviewId } = await open();
    judge('a1', reviewId, JOBS[0], { findings: ['SQL injection at a.ts:3'] });
    expect((await status(reviewId)).findings).toMatchObject([{ title: 'SQL injection at a.ts:3', incomplete: true }]);
  });

  it('cannot pass on a rerun once a day has gone by, when earlier answers may be lost', async () => {
    const { reviewId } = await open();
    JOBS.forEach((job, i) => judge(`a${i}`, reviewId, job, none));
    const late = reviewStatus(root, reviewId, Date.now() + 25 * 60 * 60 * 1000);
    expect(late.verdict).toBe('incomplete');
    expect(late.next).toContain('Open a new one');
  });

  it('marks a finding without a trigger or wrong result as incomplete, and keeps it', async () => {
    const { reviewId } = await open();
    judge('a1', reviewId, JOBS[0], { findings: [{ title: 'Feels fragile' }] });
    expect((await status(reviewId)).findings).toMatchObject([{ title: 'Feels fragile', incomplete: true, outcome: 'open' }]);
  });

  it('merges duplicates without losing who reported them, and needs evidence for the rest', async () => {
    const { reviewId } = await open();
    judge('a1', reviewId, JOBS[0], { findings: [bug] });
    judge('a2', reviewId, JOBS[1], { findings: [{ ...bug, title: 'Same thing' }] });
    judge('a3', reviewId, JOBS[2], none);
    const resolve = (input: Record<string, unknown>) => review({ action: 'resolve', reviewId, ...input });
    expect((await resolve({ findingId: 'F1', outcome: 'disproven' })).error).toContain('evidence is required');
    expect((await resolve({ findingId: 'F1', outcome: 'duplicate', duplicateOf: 'F1', evidence: 'same' })).success).toBe(false);
    expect((await resolve({ findingId: 'F2', outcome: 'duplicate', duplicateOf: 'F1' })).error).toContain('evidence is required');
    const merged = await resolve({ findingId: 'F2', outcome: 'duplicate', duplicateOf: 'F1', evidence: 'same line and trigger' });
    expect(merged.findings).toMatchObject([{ id: 'F1', reportedBy: ['requirements', 'edge-cases'] }]);
    // Neither can now hide behind the other.
    expect((await resolve({ findingId: 'F1', outcome: 'duplicate', duplicateOf: 'F2', evidence: 'same' })).success).toBe(false);
    expect((await resolve({ findingId: 'F1', outcome: 'unresolved', evidence: 'no way to run it here' })).verdict).toBe('ask-user');
  });

  it('does not let a confirmed finding vanish into a disproven one', async () => {
    const { reviewId } = await open();
    judge('a1', reviewId, JOBS[0], { findings: [bug, { ...bug, title: 'Another' }] });
    const resolve = (input: Record<string, unknown>) => review({ action: 'resolve', reviewId, evidence: 'ran it', ...input });
    await resolve({ findingId: 'F1', outcome: 'disproven' });
    await resolve({ findingId: 'F2', outcome: 'confirmed' });
    expect((await resolve({ findingId: 'F2', outcome: 'duplicate', duplicateOf: 'F1' })).error).toContain('confirmed');
    expect((await status(reviewId)).verdict).toBe('fail');
  });

  it('reads an answer the agent handed back through a tool, but not text it was only shown', async () => {
    const { reviewId } = await open();
    const transcript = join(root, 'agent.jsonl');
    const lines = (...entries: unknown[]) => writeFileSync(transcript, entries.map((e) => JSON.stringify(e)).join('\n'));

    lines({ type: 'user', message: { content: [{ type: 'text', text: block(reviewId, JOBS[0], none) }] } });
    start('shown');
    stop('shown', '', { agent_transcript_path: transcript });
    expect((await status(reviewId)).judges[0].state).toBe('no-answer');

    lines({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Agent', input: { prompt: block(reviewId, JOBS[0], none) } }] } });
    start('delegator');
    stop('delegator', '', { agent_transcript_path: transcript });
    expect((await status(reviewId)).judges[0].state).toBe('no-answer');

    lines({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'HandBack', input: { message: block(reviewId, JOBS[0], { findings: [bug] }) } }] } });
    start('handed');
    stop('handed', 'Report delivered.', { agent_transcript_path: transcript });
    expect((await status(reviewId)).findings).toHaveLength(1);
  });

  it('refuses to open when the installed recorder is too old to keep answers', async () => {
    writeFileSync(helper(), '// an older recorder');
    expect((await review({ action: 'open', question: 'q' })).error).toContain('flo init upgrade');
  });
});

describe('hive-mind_review: choice', () => {
  const openChoice = (rule?: string) => open({ kind: 'choice', options: ['A', 'B'], rule });
  const jobs = ['simplicity', 'risk', 'fit'];
  const vote = (agentId: string, reviewId: string, job: string, choice: string) => judge(agentId, reviewId, job, { choice, reason: `because ${choice}` });

  it('decides by majority and reports the dissent with its reason', async () => {
    const { reviewId } = await openChoice();
    ['A', 'B', 'A'].forEach((choice, i) => vote(`v${i}`, reviewId, jobs[i], choice));
    expect(await status(reviewId)).toMatchObject({
      verdict: 'decided', choice: 'A', rule: 'majority', tally: { A: 2, B: 1 }, dissent: [{ job: 'risk', choice: 'B', reason: 'because B' }],
    });
  });

  it('ignores spaces around options, and refuses an agent that votes twice', async () => {
    const { reviewId } = await open({ kind: 'choice', options: ['A', ' B '] });
    vote('v0', reviewId, jobs[0], 'B');
    start('v1');
    stop('v1', `${block(reviewId, jobs[1], { choice: 'A', reason: 'x' })}${block(reviewId, jobs[1], { choice: 'B', reason: 'y' })}`);
    expect(await status(reviewId)).toMatchObject({ tally: { A: 0, B: 1 }, judges: [{}, { state: 'unreadable', problem: 'more than one vote' }, {}] });
  });

  it('keeps the first vote of a judge that is resumed', async () => {
    const { reviewId } = await openChoice();
    vote('v0', reviewId, jobs[0], 'A');
    vote('v0', reviewId, jobs[0], 'B'); // before anyone has looked
    expect((await status(reviewId)).tally).toEqual({ A: 1, B: 0 });
    vote('v0', reviewId, jobs[0], 'B2');
    expect((await status(reviewId)).tally).toEqual({ A: 1, B: 0 });
  });

  it('is no-decision when the rule can no longer be met, and incomplete while it still can', async () => {
    const { reviewId } = await openChoice('unanimous');
    vote('v0', reviewId, jobs[0], 'A');
    expect((await status(reviewId)).verdict).toBe('incomplete');
    vote('v1', reviewId, jobs[1], 'B');
    expect((await status(reviewId)).verdict).toBe('no-decision');
  });

  it('does not let a rerun judge vote twice, or a vote without a reason count', async () => {
    const { reviewId } = await openChoice();
    vote('v0', reviewId, jobs[0], 'A');
    vote('v0b', reviewId, jobs[0], 'A');
    judge('v1', reviewId, jobs[1], { choice: 'A' });
    expect(await status(reviewId)).toMatchObject({ verdict: 'incomplete', tally: { A: 1, B: 0 } });
  });
});
