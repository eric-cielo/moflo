/**
 * One loaded model per process, released when nobody has used it for a while.
 *
 * A loaded model takes about 150 MB, and its working buffer never shrinks. Several
 * parts of moflo embed text, and the MCP server and daemon live as long as the
 * editor, so each part keeping its own copy forever adds up to gigabytes.
 */
import type { InferenceSession } from 'onnxruntime-node';

export type Session = Pick<InferenceSession, 'run' | 'release'>;

const IDLE_RELEASE_MS = 5 * 60_000;

export class SharedSession {
  private opening: Promise<Session> | null = null;
  private users = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly create: () => Promise<Session>,
    private readonly idleMs = IDLE_RELEASE_MS,
  ) {}

  /** Call `work` with the loaded model, loading it first if needed. */
  async use<T>(work: (session: Session) => Promise<T>): Promise<T> {
    this.users++;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    try {
      this.opening ??= this.create();
      const opening = this.opening;
      let session: Session;
      try {
        session = await opening;
      } catch (error) {
        // Let the next caller try again instead of repeating this failure.
        if (this.opening === opening) this.opening = null;
        throw error;
      }
      return await work(session);
    } finally {
      if (--this.users === 0 && this.opening) {
        this.timer = setTimeout(() => void this.release(), this.idleMs);
        // Waiting to free memory must not keep a finished command running.
        this.timer.unref();
      }
    }
  }

  private async release(): Promise<void> {
    const opening = this.opening;
    this.opening = null;
    this.timer = null;
    try {
      await (await opening)?.release();
    } catch {
      // Nothing uses it any more, and the next caller loads a new one.
    }
  }
}

const sessions = new Map<string, SharedSession>();

export function sharedSession(modelPath: string, create: () => Promise<Session>): SharedSession {
  let shared = sessions.get(modelPath);
  if (!shared) sessions.set(modelPath, (shared = new SharedSession(create)));
  return shared;
}
