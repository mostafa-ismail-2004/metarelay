import fsp from "node:fs/promises";
import path from "node:path";

/**
 * Mutual exclusion for read-check-write sequences on a store directory.
 *
 * Two layers:
 * - in-process: callers on the same lock file queue behind each other (no polling);
 * - cross-process: an exclusive lock file (`open(..., "wx")`) holding the owner's pid, so the
 *   daemon and a CLI invocation never interleave their writes.
 *
 * A lock whose owner process is gone, or that is older than `staleMs`, is broken.
 */

const inProcessQueues = new Map<string, Promise<unknown>>();

export interface FileLockOptions {
  /** Give up waiting after this long. Default 10 s. */
  timeoutMs?: number;
  /** Treat a held lock as abandoned after this long. Default 30 s. */
  staleMs?: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function processIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: exists but owned by another user.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function isStale(lockPath: string, staleMs: number): Promise<boolean> {
  try {
    const [content, stat] = await Promise.all([
      fsp.readFile(lockPath, "utf8"),
      fsp.stat(lockPath),
    ]);
    if (Date.now() - stat.mtimeMs > staleMs) return true;
    const pid = Number.parseInt(content.trim(), 10);
    // An empty file means the owner is between open() and write(); give it time.
    if (!content.trim()) return false;
    return !processIsAlive(pid);
  } catch (err) {
    // Vanished between our open() and here: not stale, just retry.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

async function acquire(lockPath: string, options: Required<FileLockOptions>): Promise<void> {
  await fsp.mkdir(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + options.timeoutMs;
  let delay = 5;
  for (;;) {
    try {
      const handle = await fsp.open(lockPath, "wx");
      try {
        await handle.writeFile(String(process.pid), "utf8");
      } finally {
        await handle.close();
      }
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }

    if (await isStale(lockPath, options.staleMs)) {
      await fsp.rm(lockPath, { force: true });
      continue;
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out after ${options.timeoutMs} ms waiting for lock ${lockPath}. If no other MetaRelay process is writing, delete that file.`,
      );
    }
    await sleep(delay);
    delay = Math.min(delay * 2, 50);
  }
}

export async function withFileLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  options: FileLockOptions = {},
): Promise<T> {
  const resolved: Required<FileLockOptions> = {
    timeoutMs: options.timeoutMs ?? 10_000,
    staleMs: options.staleMs ?? 30_000,
  };
  const key = path.resolve(lockPath);
  const previous = inProcessQueues.get(key) ?? Promise.resolve();

  const run = previous.then(async () => {
    await acquire(key, resolved);
    try {
      return await fn();
    } finally {
      await fsp.rm(key, { force: true });
    }
  });

  const tail = run.catch(() => {});
  inProcessQueues.set(key, tail);
  void tail.then(() => {
    if (inProcessQueues.get(key) === tail) inProcessQueues.delete(key);
  });
  return run;
}
