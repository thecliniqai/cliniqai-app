import { spawn, type SpawnOptions } from "node:child_process";

/**
 * `spawnSync`'s result shape without blocking the event loop. A Vitest worker answers its RPC to the main process
 * (`onTaskUpdate`, birpc's fixed 60 s timeout) only while its event loop turns: a spec that runs long child processes
 * synchronously back to back (ops/backup/backup.sh, `supabase db dump`) froze the worker for 74 s in a full local run and
 * failed the run with `[vitest-worker]: Timeout calling "onTaskUpdate"` although every test passed (V2-14 fix round,
 * item 9). Long-running children in specs go through this instead.
 */
export interface SpawnAsyncResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

export function spawnAsync(
  command: string,
  args: readonly string[],
  options: Pick<SpawnOptions, "cwd" | "env"> & { maxBuffer?: number } = {}
): Promise<SpawnAsyncResult> {
  const maxBuffer = options.maxBuffer ?? 64 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let size = 0;
    const collect = (into: Buffer[]) => (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBuffer) {
        child.kill("SIGKILL");
        reject(new Error(`spawnAsync: ${command} output exceeded ${maxBuffer} bytes`));
        return;
      }
      into.push(chunk);
    };
    child.stdout!.on("data", collect(out));
    child.stderr!.on("data", collect(err));
    child.on("error", reject);
    child.on("close", (status, signal) => {
      resolve({ status, signal, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") });
    });
  });
}
