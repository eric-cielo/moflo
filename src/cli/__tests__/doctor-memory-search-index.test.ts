/** The healer check has to go red when searches stop using the index. */
import { expect, it, vi } from 'vitest';

let reads: Array<number | undefined>;
vi.mock('../memory/memory-initializer.js', () => ({
  getNamespaceCounts: async () => ({ namespaces: {}, total: 4000, withEmbeddings: 4000 }),
  searchEntries: async () => ({ success: true, results: [], searchTime: 1, rowsRead: reads.length > 1 ? reads.shift() : reads[0] }),
}));

it.each([
  ['every search reads the store', [4000], 'fail'],
  ['an older daemon does not say', [undefined], 'warn'],
  ['only the first search reads it', [4000, 0], 'pass'],
  ['the indexer was busy during the second search', [4000, 900, 3], 'pass'],
] as const)('%s', async (_name, rows, status) => {
  reads = [...rows];
  const { checkMemorySearchIndex } = await import('../commands/doctor-checks-memory.js');
  expect((await checkMemorySearchIndex()).status).toBe(status);
});
