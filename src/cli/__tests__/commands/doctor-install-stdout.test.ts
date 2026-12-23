/**
 * `flo doctor --json --fix` printed npm's "changed 2 packages" ahead of the
 * JSON document when it updated Claude Code. JSON mode mutes this process's
 * `process.stdout.write`, which cannot reach a child holding our stdout fd, so
 * the install must not hand that fd to npm in the first place.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const { execSyncMock } = vi.hoisted(() => ({ execSyncMock: vi.fn() }));

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  execSync: execSyncMock,
}));

import { installClaudeCode } from '../../commands/doctor-checks-runtime.js';

afterEach(() => vi.restoreAllMocks());

describe('installClaudeCode', () => {
  it("sends npm's stdout to stderr so it cannot corrupt --json output", async () => {
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);

    expect(await installClaudeCode()).toBe(true);

    expect(execSyncMock).toHaveBeenCalledTimes(1);
    const { stdio } = execSyncMock.mock.calls[0][1];
    expect(stdio).toEqual(['inherit', 2, 'inherit']);
  });
});
