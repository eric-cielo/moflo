/**
 * Two readers that relied on what `hooks pretrain` used to store in `patterns`,
 * and what `hooks pretrain` reports now that it stores nothing.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const searchEntries = vi.fn();
const storeEntry = vi.fn();
const storeEntries = vi.fn();
vi.mock('../memory/memory-initializer.js', async (original) => ({
  ...(await original<Record<string, unknown>>()), searchEntries, storeEntry, storeEntries,
}));

afterEach(() => { vi.restoreAllMocks(); vi.doUnmock('../neural/index.js'); vi.resetModules(); });

describe('health checks', () => {
  it('Semantic Quality looks at every namespace, so a project without patterns is not reported as empty', async () => {
    searchEntries.mockImplementation(async (o: { namespace?: string }) => ({
      success: true, results: o.namespace === 'all' ? [{ score: 0.8 }, { score: 0.6 }] : [],
    }));
    const { checkSemanticQuality } = await import('../commands/doctor-checks-memory.js');
    expect((await checkSemanticQuality()).status).toBe('pass');
  });

  it('Intelligence reports a component that returns nothing, whatever is saved in memory', async () => {
    searchEntries.mockResolvedValue({ success: true, results: [{ score: 0.9, key: 'pattern-x', content: 'saved' }] });
    const neural = await import('../neural/index.js');
    vi.doMock('../neural/index.js', () => ({
      ...neural,
      createPatternLearner: () => ({ extractPattern: () => undefined, findMatches: () => [] }),
    }));
    vi.resetModules();
    const { checkIntelligence } = await import('../commands/doctor-checks-intelligence.js');
    const result = await checkIntelligence();
    expect(result.status).not.toBe('pass');
    expect(result.message).toContain('PatternLearner (no matches)');
  });
});

describe('hooks pretrain', () => {
  it('stores nothing, and names real modules rather than the brace of an import list', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'moflo-pretrain-'));
    try {
      writeFileSync(join(dir, 'a.ts'), "import { join } from 'path';\n");
      writeFileSync(join(dir, 'b.py'), 'import requests\n');
      const { hooksPretrain } = await import('../mcp-tools/hooks-tools.js');
      const { patterns } = (await hooksPretrain.handler({ path: dir })) as { patterns: Array<{ type: string; examples: string[] }> };
      const modules = patterns.filter((p) => p.type === 'import-module').flatMap((p) => p.examples).sort();
      expect(modules).toEqual(['path', 'requests']);
      expect(storeEntry).not.toHaveBeenCalled();
      expect(storeEntries).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
