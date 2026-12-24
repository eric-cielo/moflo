/**
 * In-tree replacement for the `fastembed` npm package.
 *
 * Why this exists: `fastembed@2.1.0` exact-pins `onnxruntime-node@1.21.0`,
 * which crashes on macOS process exit with a libc++ mutex teardown bug fixed
 * upstream in ORT 1.24.1+ (microsoft/onnxruntime#24579). Owning the ORT
 * dependency directly lets us track the fix without postinstall surgery —
 * see issue #613 for the full chain of constraints.
 *
 * Public surface mirrors fastembed-js exactly so `fastembed-embedding-service.ts`
 * continues to consume it as `import('fastembed')` via a swappable loader.
 * Implementation port is line-for-line faithful to fastembed-js's `FlagEmbedding`
 * (only the `AllMiniLML6V2` model path is supported — the only one we ship).
 *
 * Embedding shape note: this preserves fastembed's CLS-token + L2-normalize
 * extraction (the mean-pool block is commented out in upstream — see
 * https://github.com/qdrant/fastembed/commit/a335c8898f11042fdb311fce2dab3acf50c23011).
 * Output is byte-identical to the previous fastembed run; no embedding
 * migration is required for existing stored vectors.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AddedToken, type Encoding, Tokenizer } from '@anush008/tokenizers';
import { env as ortEnv, InferenceSession, Tensor } from 'onnxruntime-node';

import { resolveCacheDir, retrieveModel, type DownloadDeps } from './model-loader.js';
import { sharedSession, type Session, type SharedSession } from './shared-session.js';

export const EmbeddingModel = {
  AllMiniLML6V2: 'fast-all-MiniLM-L6-v2',
} as const;

export type EmbeddingModelName = (typeof EmbeddingModel)[keyof typeof EmbeddingModel];

export interface FlagEmbeddingInitOptions {
  model?: string;
  cacheDir?: string;
  maxLength?: number;
  showDownloadProgress?: boolean;
}

interface AddedTokenSpec {
  content: string;
  single_word: boolean;
  lstrip: boolean;
  rstrip: boolean;
  normalized: boolean;
}

function isAddedTokenSpec(value: unknown): value is AddedTokenSpec {
  return (
    typeof value === 'object' &&
    value !== null &&
    'content' in value &&
    'single_word' in value &&
    'lstrip' in value &&
    'rstrip' in value &&
    'normalized' in value
  );
}

function readJson<T>(path: string, label: string): T {
  if (!existsSync(path)) throw new Error(`${label} not found at ${path}`);
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

/**
 * Configure a `Tokenizer` as fastembed-js does, but without its padding: cut long
 * texts off at `maxLength`, and add the special tokens in `special_tokens_map.json`.
 */
function loadTokenizer(modelDir: string, requestedMaxLength: number): Tokenizer {
  const tokenizerConfig = readJson<{ model_max_length: number }>(
    join(modelDir, 'tokenizer_config.json'),
    'tokenizer_config.json',
  );
  const tokensMap = readJson<Record<string, unknown>>(
    join(modelDir, 'special_tokens_map.json'),
    'special_tokens_map.json',
  );

  const maxLength = Math.min(requestedMaxLength, tokenizerConfig.model_max_length);
  // `Tokenizer.fromFile` throws on missing file with its own message — no
  // separate existsSync check needed.
  const tokenizer = Tokenizer.fromFile(join(modelDir, 'tokenizer.json'));
  tokenizer.setTruncation(maxLength);
  // tokenizer.json can ask for padding itself.
  tokenizer.disablePadding();

  for (const token of Object.values(tokensMap)) {
    if (typeof token === 'string') {
      tokenizer.addSpecialTokens([token]);
    } else if (isAddedTokenSpec(token)) {
      tokenizer.addAddedTokens([
        new AddedToken(token.content, true, {
          singleWord: token.single_word,
          leftStrip: token.lstrip,
          rightStrip: token.rstrip,
          normalized: token.normalized,
        }),
      ]);
    }
  }
  return tokenizer;
}

/**
 * Normalize a Float32Array view in a single pass and emit a `number[]` so
 * the public generator API stays compatible with fastembed-js's surface.
 * Two passes (sumSq then divide) is unavoidable; what we save is the
 * intermediate `Array.from(slice)` allocation per output row.
 */
function l2NormalizeSlice(view: Float32Array): number[] {
  let sumSq = 0;
  for (let i = 0; i < view.length; i++) sumSq += view[i] * view[i];
  const inv = 1 / Math.max(Math.sqrt(sumSq), 1e-12);
  const out = new Array<number>(view.length);
  for (let i = 0; i < view.length; i++) out[i] = view[i] * inv;
  return out;
}

function int64Row(values: number[]): Tensor {
  return new Tensor('int64', BigInt64Array.from(values, BigInt), [1, values.length]);
}

async function embedOne(session: Session, text: Encoding): Promise<number[]> {
  const output = await session.run({
    input_ids: int64Row(text.getIds()),
    attention_mask: int64Row(text.getAttentionMask()),
    token_type_ids: int64Row(text.getTypeIds()),
  });
  const hidden = output.last_hidden_state;
  // The CLS token comes first.
  return l2NormalizeSlice((hidden.data as Float32Array).subarray(0, hidden.dims[2]));
}

export class FlagEmbedding {
  private constructor(
    private readonly tokenizer: Tokenizer,
    private readonly session: SharedSession,
  ) {}

  static async init(
    options: FlagEmbeddingInitOptions = {},
    deps: DownloadDeps = {},
  ): Promise<FlagEmbedding> {
    const model = options.model ?? EmbeddingModel.AllMiniLML6V2;
    const cacheDir = resolveCacheDir(options.cacheDir);
    const maxLength = options.maxLength ?? 512;
    const showDownloadProgress = options.showDownloadProgress ?? false;

    const modelDir = await retrieveModel(model, cacheDir, showDownloadProgress, deps);
    const tokenizer = loadTokenizer(modelDir, maxLength);

    const modelPath = join(modelDir, 'model.onnx');
    if (!existsSync(modelPath)) {
      throw new Error(`Model file not found at ${modelPath}`);
    }
    // Suppress ORT's WARNING-level chatter on session bring-up. ORT emits a
    // `[W:onnxruntime ... GetPciBusId] Skipping pci_bus_id` line on Linux Azure
    // VMs whose `/sys/devices/...` filenames don't match the expected PCI
    // pattern; the warning is harmless (we run on the CPU EP only) but leaks to
    // stderr and confuses users into thinking moflo is broken.
    //
    // Two log severities are in play and BOTH must be raised:
    //   - `logSeverityLevel` (per-session, below) covered the warning in ORT
    //     1.26.x, where it fired during session bring-up.
    //   - `env.logLevel` (global, here) is required from ORT 1.27.0 on, where
    //     device discovery runs through the global env logger at EP-init time,
    //     before any session logger applies — the per-session level no longer
    //     reaches it (CI consumer-smoke doctor probe regressed on the leak).
    // 0=verbose, 1=info, 2=warning (default), 3/'error', 4/'fatal'. 'error' is
    // the right level — genuine session bring-up failures still surface.
    //
    // Re-audit when bumping onnxruntime-node: ORT occasionally promotes
    // deprecation / model-compatibility notices to WARNING that would now be
    // hidden. If a model upgrade ever lands alongside this, relax both to
    // warning once to scan the output.
    ortEnv.logLevel = 'error';
    const session = sharedSession(modelPath, () => InferenceSession.create(modelPath, {
      executionProviders: ['cpu'],
      graphOptimizationLevel: 'all',
      logSeverityLevel: 3,
    }));
    // Load it now, so a damaged model fails here and not in the first search.
    await session.use(async () => {});
    return new FlagEmbedding(tokenizer, session);
  }

  /**
   * Yield CLS-pooled, L2-normalized embeddings, `batchSize` texts at a time.
   *
   * The model gets one text at a time, without padding. The runtime keeps the
   * largest working buffer it ever needed: 32 padded texts in one call left 2 GB
   * behind, and were no faster. Padding was masked out, so the vectors are the same.
   */
  async *embed(
    textStrings: string[],
    batchSize = 256,
  ): AsyncGenerator<number[][], void, unknown> {
    for (let i = 0; i < textStrings.length; i += batchSize) {
      const encoded = await this.tokenizer.encodeBatch(textStrings.slice(i, i + batchSize));
      yield await this.session.use(async (session) => {
        const out: number[][] = [];
        for (const text of encoded) out.push(await embedOne(session, text));
        return out;
      });
    }
  }

  async queryEmbed(query: string): Promise<number[]> {
    const result = await this.embed([`query: ${query}`]).next();
    if (!result.value || result.value.length === 0) {
      throw new Error('queryEmbed: model produced no output');
    }
    return result.value[0];
  }
}
