#!/usr/bin/env node
/**
 * CI only: put the embedding model in the cache before any test needs it.
 *
 * GitHub evicts caches unused for 7 days, so after a quiet week every job
 * downloads the model at once and Hugging Face answers some of them with 429.
 * The loader treats 4xx as final, which is right for a user waiting on a
 * command, so without this step dozens of unrelated memory tests fail. Waiting
 * here is cheap, and a real outage ends in one clear error.
 *
 * Needs `npm run build` first. With a warm cache it does no network work.
 */
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const MODEL = 'fast-all-MiniLM-L6-v2';
const WAIT_SECONDS = [15, 30, 60, 120, 120];

export async function warmModel(retrieve, { waits = WAIT_SECONDS, sleep = (s) => delay(s * 1000), log = console.log } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await retrieve();
    } catch (err) {
      if (attempt === waits.length) throw err;
      log(`Model download failed (attempt ${attempt + 1} of ${waits.length + 1}): ${err.message}`);
      log(`Retrying in ${waits[attempt]}s.`);
      await sleep(waits[attempt]);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { resolveCacheDir, retrieveModel } = await import(
    new URL('../dist/src/cli/embeddings/fastembed-inline/model-loader.js', import.meta.url).href
  );
  try {
    console.log(`Embedding model ready: ${await warmModel(() => retrieveModel(MODEL, resolveCacheDir(), true))}`);
  } catch (err) {
    console.error(`::error::The embedding model could not be downloaded, so tests were not run. This is a network problem, not a code failure; re-run the job. ${err.message}`);
    process.exitCode = 1;
  }
}
