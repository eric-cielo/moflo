import { afterEach, describe, expect, it } from 'vitest';
import { hiveMindCommand } from '../../commands/hive-mind.js';
import { hiveMindTools } from '../../mcp-tools/hive-mind-tools.js';
import { decide, toVotingRule, votesNeeded, type VotingRule } from '../../services/voting.js';

describe('voting rules', () => {
  it.each<[VotingRule, number[]]>([
    ['majority', [1, 2, 2, 3, 3, 4]],
    ['two-thirds', [1, 2, 2, 3, 4, 4]],
    ['unanimous', [1, 2, 3, 4, 5, 6]],
  ])('%s needs the right number of votes from 1 to 6 voters', (rule, expected) => {
    expect([1, 2, 3, 4, 5, 6].map((n) => votesNeeded(rule, n))).toEqual(expected);
  });

  it('counts voters who never answer against a decision, never for one', () => {
    expect(decide('majority', { yes: 1, no: 0 }, 3)).toEqual({ status: 'pending' });
    expect(decide('majority', { yes: 2, no: 0 }, 3)).toEqual({ status: 'decided', winner: 'yes' });
    expect(decide('majority', { yes: 2, no: 2 }, 4)).toEqual({ status: 'no-decision' });
    expect(decide('two-thirds', { yes: 1, no: 1 }, 3)).toEqual({ status: 'pending' });
    expect(decide('unanimous', { yes: 2, no: 1 }, 4)).toEqual({ status: 'no-decision' });
    expect(decide('majority', { yes: 0, no: 0 }, 0)).toEqual({ status: 'no-decision' });
  });

  it('maps the older algorithm names to majority', () => {
    for (const name of ['byzantine', 'raft', 'gossip', 'crdt', 'quorum', undefined]) expect(toVotingRule(name)).toBe('majority');
  });
});

it('flo hive-mind init accepts every voting rule, and the older names', () => {
  const option = hiveMindCommand.subcommands!.find((c) => c.name === 'init')!.options!.find((o) => o.name === 'consensus')!;
  expect(option.choices).toEqual(expect.arrayContaining(['majority', 'two-thirds', 'unanimous', 'byzantine', 'raft', 'gossip', 'crdt', 'quorum']));
});

describe('hive-mind_consensus', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const call = async (name: string, input: Record<string, unknown> = {}) => (await hiveMindTools.find((t) => t.name === name)!.handler(input)) as any;
  const consensus = (input: Record<string, unknown>) => call('hive-mind_consensus', input);
  afterEach(() => call('hive-mind_shutdown', { force: true }));

  async function hive(consensusName: string, count: number): Promise<string[]> {
    await call('hive-mind_init', { consensus: consensusName });
    return (await call('hive-mind_spawn', { count })).workers.map((w: { agentId: string }) => w.agentId);
  }

  it('refuses invented voters, and votes that are not true or false', async () => {
    const [worker] = await hive('majority', 1);
    const { proposalId } = await consensus({ action: 'propose' });
    expect((await consensus({ action: 'vote', proposalId, voterId: 'invented', vote: true })).error).toContain('not counted');
    expect((await consensus({ action: 'vote', proposalId, vote: true })).error).toContain('not counted');
    expect((await consensus({ action: 'vote', proposalId, voterId: worker, vote: 'yes' })).error).toContain('true or false');
    expect(await consensus({ action: 'status', proposalId })).toMatchObject({ status: 'pending', totalVotes: 0 });
  });

  it('refuses to propose without a hive, or with nobody in it', async () => {
    await call('hive-mind_shutdown', { force: true });
    expect((await consensus({ action: 'propose' })).error).toContain('not initialized');
    await call('hive-mind_init');
    expect((await consensus({ action: 'propose' })).error).toContain('no workers');
  });

  it('keeps the bar set when proposed, even if workers leave', async () => {
    const workers = await hive('byzantine', 3);
    const proposed = await consensus({ action: 'propose' });
    expect(proposed).toMatchObject({ rule: 'majority', requiredVotes: 2 });
    await call('hive-mind_leave', { agentId: workers[1] });
    await call('hive-mind_leave', { agentId: workers[2] });
    expect(await consensus({ action: 'vote', proposalId: proposed.proposalId, voterId: workers[0], vote: true })).toMatchObject({ status: 'pending' });
  });

  it('applies the configured rule and records no-decision', async () => {
    const workers = await hive('unanimous', 3);
    const { proposalId } = await consensus({ action: 'propose' });
    await consensus({ action: 'vote', proposalId, voterId: workers[0], vote: true });
    expect(await consensus({ action: 'vote', proposalId, voterId: workers[1], vote: false })).toMatchObject({ status: 'no-decision' });
    expect(await consensus({ action: 'status', proposalId })).toMatchObject({ result: 'no-decision', rule: 'unanimous' });
  });
});
