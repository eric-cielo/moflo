import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SharedSession, type Session } from '../../embeddings/fastembed-inline/shared-session.js';

const IDLE_MS = 1000;

function fakeSession(): Session {
  return { run: vi.fn(), release: vi.fn(async () => {}) } as unknown as Session;
}

describe('SharedSession', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('loads once for callers that arrive together', async () => {
    const session = fakeSession();
    const create = vi.fn(async () => session);
    const shared = new SharedSession(create, IDLE_MS);
    const used = await Promise.all([1, 2, 3].map(() => shared.use(async (s) => s)));
    expect(create).toHaveBeenCalledTimes(1);
    expect(used).toEqual([session, session, session]);
  });

  it('releases the model when idle, and loads it again when needed', async () => {
    const sessions = [fakeSession(), fakeSession()];
    const create = vi.fn(async () => sessions[create.mock.calls.length - 1]);
    const shared = new SharedSession(create, IDLE_MS);
    await shared.use(async () => {});
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
    expect(sessions[0].release).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(sessions[0].release).toHaveBeenCalledTimes(1);
    expect(await shared.use(async (s) => s)).toBe(sessions[1]);
  });

  it('restarts the wait on every use', async () => {
    const session = fakeSession();
    const shared = new SharedSession(async () => session, IDLE_MS);
    for (let i = 0; i < 3; i++) {
      await shared.use(async () => {});
      await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
    }
    expect(session.release).not.toHaveBeenCalled();
  });

  it('never releases a model that is working', async () => {
    const session = fakeSession();
    const shared = new SharedSession(async () => session, IDLE_MS);
    let finish = () => {};
    const slow = shared.use(() => new Promise<void>((resolve) => { finish = resolve; }));
    await shared.use(async () => {});
    await vi.advanceTimersByTimeAsync(IDLE_MS * 5);
    expect(session.release).not.toHaveBeenCalled();
    finish();
    await slow;
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(session.release).toHaveBeenCalledTimes(1);
  });

  it('tries again after a failed load', async () => {
    const session = fakeSession();
    const create = vi.fn<() => Promise<Session>>().mockRejectedValueOnce(new Error('damaged')).mockResolvedValue(session);
    const shared = new SharedSession(create, IDLE_MS);
    await expect(shared.use(async () => {})).rejects.toThrow('damaged');
    expect(await shared.use(async (s) => s)).toBe(session);
  });
});
