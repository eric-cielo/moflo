/**
 * `/verify` has one independent agent check a larger change (#1546).
 *
 * The skill text is the implementation: Claude reads it and acts. These tests run
 * its instructions through the real review tool, so the two cannot drift apart.
 * A live run with a real agent is `npm run test:real-agent -- /verify`.
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hiveMindTools } from '../mcp-tools/hive-mind-tools.js';
import { OUTCOMES } from '../services/hive-review.js';

const repo = resolve(__dirname, '..', '..', '..');
const read = (...path: string[]) => readFileSync(join(repo, ...path), 'utf-8').replace(/\r\n/g, '\n');
const skill = read('.claude', 'skills', 'verify', 'SKILL.md');
const step = skill.slice(skill.indexOf('## Step 3.5'), skill.indexOf('## Step 4'));

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'moflo-verify-judge-'));
  mkdirSync(join(root, '.claude', 'helpers'), { recursive: true });
  copyFileSync(join(repo, '.claude', 'helpers', 'agent-tracker.cjs'), join(root, '.claude', 'helpers', 'agent-tracker.cjs'));
  vi.stubEnv('CLAUDE_PROJECT_DIR', root);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('/verify independent judge', () => {
  it('opens a review the tool accepts, with exactly one judge', async () => {
    const input = JSON.parse(/```json\n([\s\S]*?)```/.exec(step)![1]);
    const tool = hiveMindTools.find((t) => t.name === 'hive-mind_review')!;
    const opened = (await tool.handler(input)) as { error?: string; judges: Array<{ job: string; prompt: string }> };
    expect(opened.error).toBeUndefined();
    expect(opened.judges.map((j) => j.job)).toEqual(['independent']);
    expect(opened.judges[0].prompt).toMatch(/^You are an independent judge\./);
    expect(opened.judges[0].prompt).toContain('<criterion 1>');
    expect(opened.judges[0].prompt).toContain('Does not break or degrade other parts of the project');
  });

  it('covers every size the classifier can return, and launches an agent only for the larger ones', () => {
    const tiers = new Set([...read('bin', 'simplify-classify.cjs').matchAll(/\btier: '([A-Z]+)'/g)].map((m) => m[1]));
    expect(tiers.size).toBeGreaterThan(1);
    const row = (tier: string) => step.split('\n').find((line) => line.startsWith('|') && line.includes(`\`${tier}\``)) ?? '';
    for (const tier of tiers) {
      expect(row(tier), tier).toMatch(['NORMAL', 'DEEP'].includes(tier) ? /Run one judge/ : /NEVER launch a judge/);
    }
  });

  it('always uses Sonnet, and an agent moflo ships', () => {
    const call = /Agent\(\{([^}]*)\}\)/.exec(step)![1];
    expect(call).toMatch(/model: "sonnet"/);
    const agent = /subagent_type: "([\w-]+)"/.exec(call)![1];
    expect(existsSync(join(repo, '.claude', 'agents', 'core', `${agent}.md`))).toBe(true);
  });

  it('looks for the earlier review before opening one, and records its id', () => {
    expect(step.indexOf('metadata.reviewId')).toBeGreaterThan(-1);
    expect(step.indexOf('metadata.reviewId')).toBeLessThan(step.indexOf('**Open a review.**'));
    expect(skill.slice(skill.indexOf('## Step 5'))).toMatch(/^ +reviewId:/m);
  });

  it('names only outcomes the tool accepts, and says what every review verdict means', () => {
    for (const outcome of ['disproven', 'fixed']) {
      expect(step).toContain(`\`${outcome}\``);
      expect(OUTCOMES).toContain(outcome);
    }
    for (const verdict of ['pass', 'fail', 'needs-proof', 'incomplete', 'ask-user']) {
      expect(step, verdict).toMatch(new RegExp(`^\\| \`${verdict}\` \\|`, 'm'));
    }
  });
});
