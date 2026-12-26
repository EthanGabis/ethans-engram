// Memory and credentials are for this user only. macOS puts every account in the group
// `staff`, so a default 0644 file in the home folder is readable by other local accounts.

import { chmodSync, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";

function removeSharedAccess(path: string): void {
  try {
    const mode = statSync(path).mode & 0o777;
    if (mode & 0o077) chmodSync(path, mode & 0o700);
  } catch {
    // Not ours to change (for example a read-only mount): keep working.
  }
}

/** Create the folder of `path` for this user only. Also repairs an existing ~/.engram, but no other folder. */
export function ensurePrivateDir(path: string): void {
  const dir = dirname(path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (basename(dir) === ".engram") removeSharedAccess(dir);
}

/** Make an existing file readable by this user only. */
export function makePrivate(path: string): void {
  if (existsSync(path)) removeSharedAccess(path);
}

/** Write a secret. The mode option of writeFileSync has no effect on a file that exists. */
export function writePrivateFile(path: string, body: string): void {
  ensurePrivateDir(path);
  makePrivate(path);
  writeFileSync(path, body, { mode: 0o600 });
}
