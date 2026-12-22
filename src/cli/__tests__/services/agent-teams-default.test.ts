/** Upgrades turn agent teams off once, then leave the setting to the user. */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { executeUpgrade } from '../../init/executor.js';
import { generateSettings } from '../../init/settings-generator.js';
import { DEFAULT_INIT_OPTIONS } from '../../init/types.js';
import { turnOffAgentTeamsOnce } from '../../services/hook-wiring.js';

const TEAMS = 'CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS';
const untouched = { changed: false, turnedOff: false };
const block = { enabled: true, teammateMode: 'auto' };

const off = { changed: true, turnedOff: true };

describe('turnOffAgentTeamsOnce', () => {
  it.each(['moflo', 'claudeFlow'])('removes what moflo wrote under %s and keeps the rest', (tree) => {
    const settings = {
      env: { [TEAMS]: '1', MINE: 'x' },
      [tree]: { agentTeams: block, enabled: true },
    };
    expect(turnOffAgentTeamsOnce(settings)).toEqual(off);
    expect(settings).toEqual({ env: { MINE: 'x' }, [tree]: { enabled: true, agentTeamsReset: true } });
  });

  it('turns teams off when only the setting was written, with no block to identify it', () => {
    const settings: Record<string, unknown> = { env: { [TEAMS]: '1' }, permissions: { allow: [] } };
    expect(turnOffAgentTeamsOnce(settings)).toEqual(off);
    expect(settings).toEqual({ env: {}, permissions: { allow: [] }, moflo: { agentTeamsReset: true } });
  });

  it.each([{ moflo: { agentTeams: block } }, {}])('keeps teams on for a user who turned them on afterwards', (start) => {
    const settings = { env: { [TEAMS]: '1' } as Record<string, string>, ...structuredClone(start) };
    turnOffAgentTeamsOnce(settings);
    settings.env[TEAMS] = '1';
    expect(turnOffAgentTeamsOnce(settings)).toEqual(untouched);
    expect(settings.env[TEAMS]).toBe('1');
  });

  it('turns teams off again when an older moflo has rewritten its block', () => {
    const settings = { env: { [TEAMS]: '1' }, moflo: { agentTeamsReset: true, agentTeams: block } };
    expect(turnOffAgentTeamsOnce(settings)).toEqual(off);
  });

  it.each(['true', 'yes', 'ON'])('recognises %s as on', (value) => {
    const settings: Record<string, unknown> = { env: { [TEAMS]: value } };
    expect(turnOffAgentTeamsOnce(settings)).toEqual(off);
    expect(settings.env).toEqual({});
  });

  it('keeps an explicit off', () => {
    const settings = { env: { [TEAMS]: '0' }, moflo: { agentTeams: block } };
    expect(turnOffAgentTeamsOnce(settings)).toEqual({ changed: true, turnedOff: false });
    expect(settings.env[TEAMS]).toBe('0');
  });

  it.each([{}, { moflo: null, env: null }, { moflo: 'x', env: 'y' }])('settles after one pass on %j', (settings) => {
    expect(turnOffAgentTeamsOnce(settings as never)).toEqual({ changed: true, turnedOff: false });
    expect(turnOffAgentTeamsOnce(settings as never)).toEqual(untouched);
  });

  it('leaves a new project alone, so turning teams on there is kept', () => {
    const settings = generateSettings(DEFAULT_INIT_OPTIONS) as Record<string, Record<string, unknown>>;
    settings.env[TEAMS] = '1';
    expect(turnOffAgentTeamsOnce(settings)).toEqual(untouched);
  });
});

describe('flo init upgrade', () => {
  let dir: string;
  const file = () => path.join(dir, '.claude', 'settings.json');
  const upgrade = async (settings: object) => {
    fs.writeFileSync(file(), JSON.stringify(settings));
    const result = await executeUpgrade(dir);
    return { result, settings: JSON.parse(fs.readFileSync(file(), 'utf-8')) };
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moflo-teams-'));
    fs.mkdirSync(path.join(dir, '.claude'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  it('turns teams off and reports it, even when only the legacy tree has the marker', async () => {
    const { result, settings } = await upgrade({
      env: { [TEAMS]: '1' }, moflo: { enabled: true }, claudeFlow: { agentTeams: block },
    });
    expect(result.agentTeamsTurnedOff).toBe(true);
    expect(settings.env).not.toHaveProperty(TEAMS);
    expect(settings.moflo).not.toHaveProperty('agentTeams');
  });

  it('turns teams off when moflo left no block, then keeps a later choice to turn them on', async () => {
    const first = await upgrade({ env: { [TEAMS]: '1' }, permissions: { allow: ['Bash(ls)'] } });
    expect(first.result.agentTeamsTurnedOff).toBe(true);
    expect(first.settings.env).not.toHaveProperty(TEAMS);
    expect(first.settings.permissions.allow).toEqual(['Bash(ls)']);

    first.settings.env[TEAMS] = '1';
    const second = await upgrade(first.settings);
    expect(second.result.agentTeamsTurnedOff).toBe(false);
    expect(second.settings.env[TEAMS]).toBe('1');
  });
});
