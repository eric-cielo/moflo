/** Real agents must stay distinct from registered ones, and the checks must be able to fail. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

let root = '';
vi.mock('../services/project-root.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  findProjectRoot: () => root,
}));

import { checkLiveAgentTracking } from '../commands/doctor-checks-live-agents.js';
import { swarmCommand } from '../commands/swarm.js';
import { computeHookBlockDrift, getReferenceHookBlock } from '../services/hook-block-hash.js';
import { repairHookWiring } from '../services/hook-wiring.js';
import { _resetSwarmCoordinatorForTest } from '../mcp-tools/swarm-coordinator-singleton.js';
import { getSwarmTool, spawnAgentForTest } from './mcp-tools/_helpers.js';

const HELPER = resolve(__dirname, '../../../.claude/helpers/agent-tracker.cjs');

function recordAgent(id: string, startedAt: Date, finishedAt: Date | null = null, sessionId = 'mine') {
  const dir = join(root, '.moflo', 'live-agents');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.json`), JSON.stringify({ agentId: id, agentType: 'coder', sessionId, startedAt, finishedAt }));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'live-agents-'));
  vi.stubEnv('CLAUDE_PROJECT_DIR', root);
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'mine');
});
afterEach(async () => {
  await _resetSwarmCoordinatorForTest();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('swarm_status', () => {
  it('does not count a registered agent as a real one', async () => {
    await getSwarmTool('swarm_init').handler({});
    await spawnAgentForTest({ agentType: 'coder' });
    expect(await getSwarmTool('swarm_status').handler({})).toMatchObject({
      agentCount: 1,
      realAgents: { running: 0, finished: 0, unresponsive: 0, startedSinceSwarmInit: { thisSession: 0, otherSessions: 0 } },
    });
  });

  it('separates agents started for this swarm from earlier ones and other sessions', async () => {
    recordAgent('earlier', new Date(Date.now() - 60_000), new Date());
    await getSwarmTool('swarm_init').handler({});
    recordAgent('ours', new Date(Date.now() + 1_000));
    recordAgent('theirs', new Date(Date.now() + 1_000), null, 'another');
    const status = await getSwarmTool('swarm_status').handler({ includeAgents: true });
    expect(status).toMatchObject({ realAgents: { running: 2, finished: 1, startedSinceSwarmInit: { thisSession: 1, otherSessions: 1 } } });
    expect((status as { realAgentList: unknown[] }).realAgentList).toHaveLength(3);
  });

  it('does not credit a second swarm with the first one\'s agents', async () => {
    await getSwarmTool('swarm_init').handler({});
    recordAgent('first-run', new Date());
    await new Promise(resolve => setTimeout(resolve, 20));
    await getSwarmTool('swarm_init').handler({});
    expect(await getSwarmTool('swarm_status').handler({})).toMatchObject({
      realAgents: { running: 1, startedSinceSwarmInit: { thisSession: 0, otherSessions: 0 } },
    });
  });

  it('caps the finished agents it lists and says how many it left out', async () => {
    for (let i = 0; i < 60; i++) recordAgent(`done-${i}`, new Date(), new Date());
    recordAgent('busy', new Date());
    const status = await getSwarmTool('swarm_status').handler({ includeAgents: true });
    expect(status).toMatchObject({ realAgents: { finished: 60, running: 1 }, realAgentsNotListed: 10 });
    expect((status as { realAgentList: unknown[] }).realAgentList).toHaveLength(51);
  });
});

describe('flo swarm status', () => {
  const status = async () => {
    const command = swarmCommand.subcommands!.find(c => c.name === 'status')!;
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(console, 'log').mockReturnValue(undefined);
    try {
      return (await command.action!({ args: [], flags: { format: 'json', _: [] }, cwd: root, interactive: false } as never)) as { data: unknown };
    } finally {
      vi.restoreAllMocks();
    }
  };

  it('counts the agents Claude Code ran', async () => {
    recordAgent('busy', new Date());
    recordAgent('done', new Date(), new Date());
    expect((await status()).data).toMatchObject({ agents: { total: 2, active: 1, completed: 1 } });
  });

  it('does not call an agent running outside a swarm an active swarm', async () => {
    recordAgent('busy', new Date());
    expect((await status()).data).toMatchObject({ id: 'no-active-swarm', status: 'idle', hasActiveSwarm: false });
  });
});

describe('Agent Tracking healer check', () => {
  const install = (write: (target: string) => void) => {
    const dir = join(root, '.claude', 'helpers');
    mkdirSync(dir, { recursive: true });
    write(join(dir, 'agent-tracker.cjs'));
  };

  it('warns when a project that is set up has no helper', async () => {
    mkdirSync(join(root, '.claude'));
    writeFileSync(join(root, '.claude', 'settings.json'), '{}');
    expect((await checkLiveAgentTracking(root)).status).toBe('warn');
  });

  it('says there is nothing to verify when the project was never set up', async () => {
    expect(await checkLiveAgentTracking(root)).toMatchObject({
      status: 'pass', message: expect.stringContaining('nothing to verify'),
    });
  });

  it('fails when the helper runs but records nothing', async () => {
    install(target => writeFileSync(target, 'process.stdin.resume();'));
    expect(await checkLiveAgentTracking(root)).toMatchObject({ status: 'fail' });
  });

  it('warns when the helper works but no hook runs it', async () => {
    install(target => copyFileSync(HELPER, target));
    writeFileSync(join(root, '.claude', 'settings.json'), '{"hooks":{}}');
    expect(await checkLiveAgentTracking(root)).toMatchObject({
      status: 'warn', message: expect.stringContaining('never runs it'),
    });
  });

  it('passes when wired and does not claim an agent ran', async () => {
    install(target => copyFileSync(HELPER, target));
    writeFileSync(join(root, '.claude', 'settings.json'), JSON.stringify({ hooks: getReferenceHookBlock() }));
    expect(await checkLiveAgentTracking(root)).toMatchObject({
      status: 'pass', message: expect.stringContaining('no real agent recorded'),
    });
  });
});

it('adds both hooks to an existing project once, keeping its own', () => {
  const settings: Record<string, unknown> = {
    hooks: { SubagentStop: [{ hooks: [{ type: 'command', command: 'node ./mine.js' }] }] },
  };
  repairHookWiring(settings);
  const once = JSON.stringify(settings);
  expect(once.match(/record-agent-start/g)).toHaveLength(1);
  expect(once.match(/record-agent-stop/g)).toHaveLength(1);
  expect(once.match(/mine\.js/g)).toHaveLength(1);
  repairHookWiring(settings);
  expect(JSON.stringify(settings)).toBe(once);
});

describe('upgrading a project from before agent tracking', () => {
  const before = () => {
    const hooks = structuredClone(getReferenceHookBlock()) as Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    delete hooks.SubagentStop;
    hooks.SubagentStart[0].hooks = hooks.SubagentStart[0].hooks.filter(h => !h.command.includes('agent-tracker'));
    return { hooks } as Record<string, unknown>;
  };

  it('leaves no drift behind', () => {
    const settings = before();
    expect(computeHookBlockDrift(settings.hooks).drifted).toBe(true);
    repairHookWiring(settings);
    expect(computeHookBlockDrift(settings.hooks)).toMatchObject({ drifted: false, missing: [], extra: [] });
  });

  it('does not call a hook in its own block drift', () => {
    const hooks = structuredClone(getReferenceHookBlock()) as Record<string, Array<{ hooks: unknown[] }>>;
    hooks.SubagentStart = hooks.SubagentStart[0].hooks.map(hook => ({ hooks: [hook] }));
    expect(computeHookBlockDrift(hooks).drifted).toBe(false);
  });
});
