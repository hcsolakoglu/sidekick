import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CliError } from "../utils/errors.js";
import { processIdentity } from "./process.js";

const LEGACY_GRACE_MS = 30_000;
const UNIQUE_OWNER = /^owner-[0-9a-f-]{36}$/u;

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

function moved(error: unknown): boolean {
  return ["ENOENT", "ENOTDIR", "EISDIR"].includes(errorCode(error) ?? "");
}

function transientWindowsError(error: unknown): boolean {
  return (
    process.platform === "win32" && ["EACCES", "EBUSY", "EPERM"].includes(errorCode(error) ?? "")
  );
}

interface Owner {
  pid: number;
  identity: string;
}

function parseOwner(raw: string): Owner | undefined {
  const legacy = /^\d+$/u.test(raw);
  let value: unknown;
  try {
    value = legacy ? { pid: Number(raw), identity: "" } : JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object") return undefined;
  const { pid, identity = "" } = value as Partial<Owner>;
  return typeof pid === "number" &&
    Number.isInteger(pid) &&
    pid > 0 &&
    pid <= 0x7fff_ffff &&
    typeof identity === "string"
    ? { pid, identity }
    : undefined;
}

async function ownerIsGone(owner: Owner, identify: typeof processIdentity): Promise<boolean> {
  try {
    process.kill(owner.pid, 0);
  } catch (error) {
    if (errorCode(error) === "ESRCH") return true;
    return false; // Lack of process access does not prove exit.
  }
  const current = owner.identity ? await identify(owner.pid) : "";
  // On Windows CIM may fail transiently when the process is still alive.
  return current !== "" && current !== owner.identity;
}

async function removeEmptyLock(path: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rmdir(path);
      return;
    } catch (error) {
      // On POSIX another claimant can replace the empty directory atomically.
      // Never delete that claim's owner and never recursively remove this path.
      if (moved(error) || ["EEXIST", "ENOTEMPTY"].includes(errorCode(error) ?? "")) return;
      if (!transientWindowsError(error) || attempt === 5) throw error;
      await delay(25);
    }
  }
}

async function removeOwner(path: string, marker: string): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    try {
      await unlink(join(path, marker));
      break;
    } catch (error) {
      if (moved(error)) return false;
      if (!transientWindowsError(error) || attempt === 5) throw error;
      await delay(25);
    }
  }
  await removeEmptyLock(path);
  return true;
}

export async function reclaimRunLock(
  path: string,
  identify: typeof processIdentity = processIdentity,
): Promise<boolean> {
  try {
    const info = await lstat(path);
    const aged = Date.now() - info.mtimeMs > LEGACY_GRACE_MS;
    if (info.isFile()) {
      const raw = (await readFile(path, "utf8")).trim();
      const owner = parseOwner(raw);
      if ((!raw && aged) || (owner && (await ownerIsGone(owner, identify)))) {
        await unlink(path); // A replacement lock directory cannot be unlinked.
        return true;
      }
    } else if (info.isDirectory()) {
      const entries = await readdir(path, { withFileTypes: true });
      if (!entries.length && aged) {
        await removeEmptyLock(path); // Legacy crash between mkdir and writing owner.
        return true;
      }
      const entry = entries[0];
      if (
        entries.length === 1 &&
        entry?.isFile() &&
        (entry.name === "owner" || UNIQUE_OWNER.test(entry.name))
      ) {
        const raw = (await readFile(join(path, entry.name), "utf8")).trim();
        const owner = parseOwner(raw);
        // A racing reaper has only the old marker name. It cannot unlink
        // a successor's unique marker, even if cwd/mtime/PID were reused.
        if (
          (!raw && aged && entry.name === "owner") ||
          (owner && (await ownerIsGone(owner, identify)))
        )
          return await removeOwner(path, entry.name);
      }
    }
    return false;
  } catch (error) {
    if (moved(error) || transientWindowsError(error)) return false;
    throw error;
  }
}

export async function withRunLock<T>(
  path: string,
  name: string,
  interrupted: () => boolean,
  callback: () => Promise<T>,
): Promise<T> {
  const root = dirname(path);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const claim = await mkdtemp(join(root, ".claim-"));
  const marker = `owner-${randomUUID()}`;
  let acquired = false;
  try {
    const owner = { pid: process.pid, identity: await processIdentity(process.pid) };
    await writeFile(join(claim, marker), `${JSON.stringify(owner)}\n`, { mode: 0o600 });
    const deadline = Date.now() + 10_000;
    while (!acquired) {
      if (interrupted()) throw new CliError("interrupted", 130);
      try {
        // Publish a non-empty directory in one same-filesystem operation.
        // rename cannot overwrite a non-empty directory (or a legacy file).
        await rename(claim, path);
        acquired = true;
      } catch (error) {
        if (
          !["EEXIST", "ENOTEMPTY", "ENOTDIR", "EISDIR"].includes(errorCode(error) ?? "") &&
          !transientWindowsError(error)
        )
          throw error;
        const reclaimed = await reclaimRunLock(path);
        if (Date.now() >= deadline) throw new CliError(`timed out acquiring lock for ${name}`, 1);
        if (!reclaimed) await delay(25);
      }
    }
    return await callback();
  } finally {
    if (acquired) await removeOwner(path, marker);
    else await rm(claim, { recursive: true, force: true });
  }
}
