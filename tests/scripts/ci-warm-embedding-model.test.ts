import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { warmModel } from '../../scripts/ci-warm-embedding-model.mjs';

const rateLimited = () => new Error('GET model.onnx → 429 Too Many Requests');

describe('ci-warm-embedding-model', () => {
  it('does not wait when the model is already available', async () => {
    const sleep = vi.fn();
    expect(await warmModel(async () => '/cache/model', { sleep })).toBe('/cache/model');
    expect(sleep).not.toHaveBeenCalled();
  });

  it('waits out a rate limit', async () => {
    const sleep = vi.fn();
    const retrieve = vi.fn().mockRejectedValueOnce(rateLimited()).mockRejectedValueOnce(rateLimited()).mockResolvedValue('/cache/model');
    expect(await warmModel(retrieve, { waits: [1, 2, 3], sleep, log: () => {} })).toBe('/cache/model');
    expect(sleep.mock.calls).toEqual([[1], [2]]);
  });

  it('fails with the last error once the waits run out', async () => {
    const retrieve = vi.fn().mockRejectedValue(rateLimited());
    await expect(warmModel(retrieve, { waits: [1, 2], sleep: vi.fn(), log: () => {} })).rejects.toThrow('429');
    expect(retrieve).toHaveBeenCalledTimes(3);
  });
});

describe('workflows that need the embedding model', () => {
  const load = (name: string) => readFileSync(resolve(__dirname, '../../.github/workflows', name), 'utf-8');
  const workflows = ['ci.yml', 'consumer-install-smoke.yml', 'release-smoke.yml'].map(load);
  const cacheKeys = workflows.map((text) => text.match(/key: (fastembed-.*)/)?.[1]);

  it('share one cache key, so any of them can warm the others', () => {
    expect(cacheKeys[0]).toBeTruthy();
    expect(new Set(cacheKeys).size).toBe(1);
  });

  it('save the model only after a successful download', () => {
    for (const text of workflows) {
      const saves = text.split('- name: ').filter((step) => step.startsWith('Save fastembed model'));
      expect(saves).toHaveLength(1);
      // No status function in the condition means it is skipped after a failure.
      expect(saves[0]).toMatch(/if: steps\.cache-fastembed\.outputs\.cache-hit != 'true'\n/);
      expect(text.indexOf('Save fastembed model')).toBeGreaterThan(text.indexOf('run: node scripts/ci-warm-embedding-model.mjs'));
    }
  });

  it('warm the model after building and before testing', () => {
    for (const text of workflows) {
      const warm = text.indexOf('run: node scripts/ci-warm-embedding-model.mjs');
      expect(warm).toBeGreaterThan(text.indexOf('key: fastembed-'));
      expect(text.lastIndexOf('run: npm run build', warm)).toBeGreaterThan(text.indexOf('key: fastembed-'));
      expect(text.slice(warm)).toMatch(/run: npm (test|run test:smoke)/);
    }
  });
});
