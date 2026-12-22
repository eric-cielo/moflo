/** moflo stops turning on agent teams, without touching a choice the user made. */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { executeUpgrade } from '../../init/executor.js';
import { removeAgentTeamsDefault } from '../../services/hook-wiring.js';

const TEAMS = 'CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS';
const untouched = { changed: false, turnedOff: false };
const block = { enabled: true, teammateMode: 'auto' };

describe('removeAgentTeamsDefault', () => {
  it.each(['moflo', 'claudeFlow'])('removes what moflo wrote under %s and keeps the rest', (tree) => {
    const settings = {
      env: { [TEAMS]: '1', MINE: 'x' },
      [tree]: { agentTeams: block, enabled: true },
    };
    expect(removeAgentTeamsDefault(settings)).toEqual({ changed: true, turnedOff: true });
    expect(settings).toEqual({ env: { MINE: 'x' }, [tree]: { enabled: true } });
  });

  it('keeps teams on for a user who turned them on afterwards', () => {
    const settings = { env: { [TEAMS]: '1' }, moflo: { agentTeams: block } };
    removeAgentTeamsDefault(settings);
    settings.env[TEAMS] = '1';
    expect(removeAgentTeamsDefault(settings)).toEqual(untouched);
    expect(settings.env[TEAMS]).toBe('1');
  });

  it('keeps an explicit off and still removes the unused block', () => {
    const settings = { env: { [TEAMS]: '0' }, moflo: { agentTeams: block } };
    expect(removeAgentTeamsDefault(settings)).toEqual({ changed: true, turnedOff: false });
    expect(settings).toEqual({ env: { [TEAMS]: '0' }, moflo: {} });
  });

  it('copes with settings that have neither', () => {
    expect(removeAgentTeamsDefault({})).toEqual(untouched);
    expect(removeAgentTeamsDefault({ moflo: null, env: null } as never)).toEqual(untouched);
  });
});

describe('flo init --upgrade', () => {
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

  it("keeps the user's own setting and says nothing", async () => {
    const { result, settings } = await upgrade({ env: { [TEAMS]: '1' }, moflo: { enabled: true } });
    expect(result.agentTeamsTurnedOff).toBe(false);
    expect(settings.env[TEAMS]).toBe('1');
  });
});
