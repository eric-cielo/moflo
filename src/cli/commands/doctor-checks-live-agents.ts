/**
 * Healer check: are the agents Claude Code really runs being recorded?
 *
 * Runs the installed hook helper the way Claude Code does, against a temporary
 * project, then reports what this project has recorded. It cannot start a real
 * agent, so its message never claims one ran unless a record shows it.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { errorDetail } from '../shared/utils/error-detail.js';
import { findLiveAgentsRoot, readLiveAgents } from '../services/live-agents.js';
import { findProjectRoot } from '../services/project-root.js';
import type { HealthCheck } from './doctor-types.js';

const NAME = 'Agent Tracking';
const FIX = 'Restart Claude Code to restore the hook helper, or run `flo init --upgrade`';
const PROBE_ID = 'doctor-probe';

function runHook(helper: string, command: string, projectDir: string): string | null {
  const result = spawnSync(process.execPath, [helper, command], {
    input: JSON.stringify({ agent_id: PROBE_ID, agent_type: 'probe', session_id: 'doctor' }),
    env: { ...process.env, CLAUDE_PROJECT_DIR: projectDir },
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
  });
  if (result.error) return errorDetail(result.error, { firstLineOnly: true });
  if (result.status !== 0 || result.stderr) return result.stderr.trim() || `exit ${result.status}`;
  return null;
}

export async function checkLiveAgentTracking(projectRoot = findProjectRoot()): Promise<HealthCheck> {
  const helper = join(projectRoot, '.claude', 'helpers', 'agent-tracker.cjs');
  const settingsPath = join(projectRoot, '.claude', 'settings.json');
  if (!existsSync(helper)) {
    if (!existsSync(settingsPath)) {
      return { name: NAME, status: 'pass', message: 'No .claude/settings.json (nothing to verify)' };
    }
    return { name: NAME, status: 'warn', message: 'agent-tracker.cjs is missing, so swarm_status cannot see real agents', fix: FIX };
  }

  const probeDir = mkdtempSync(join(tmpdir(), 'moflo-agent-tracking-'));
  try {
    for (const [command, expected] of [['record-agent-start', 'running'], ['record-agent-stop', 'finished']] as const) {
      const error = runHook(helper, command, probeDir);
      const status = readLiveAgents(probeDir).find(a => a.agentId === PROBE_ID)?.status;
      if (error || status !== expected) {
        return { name: NAME, status: 'fail', message: `${command} left the agent ${status ?? 'unrecorded'}, expected ${expected}${error ? ` (${error})` : ''}`, fix: FIX };
      }
    }
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }

  const settings = existsSync(settingsPath) ? readFileSync(settingsPath, 'utf8') : '';
  const unwired = ['record-agent-start', 'record-agent-stop'].filter(command => !settings.includes(command));
  if (unwired.length > 0) {
    return { name: NAME, status: 'warn', message: `Recording works, but .claude/settings.json never runs it (missing ${unwired.join(', ')})`, fix: FIX };
  }

  const recorded = readLiveAgents(findLiveAgentsRoot()).length;
  return {
    name: NAME,
    status: 'pass',
    message: recorded > 0
      ? `Recording works; ${recorded} real agent(s) recorded in the last day`
      : 'Recording works; no real agent recorded in the last day',
  };
}
