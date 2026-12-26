import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, renameSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { homedir } from "node:os";

export interface ArchiveFlags {
  force?: boolean;
  dest?: string;
  /** Override the DB path (for testing). Defaults to ENGRAM_DB env or ~/.engram/engram.db. */
  _dbPath?: string;
  /** Override the lockfile path (for testing). */
  _lockPath?: string;
}

export interface ArchiveResult {
  ok: boolean;
  archivedPath: string;
  files: string[];
  error?: string;
}

function defaultLockfilePath(): string {
  return join(homedir(), ".engram", "daemon.lock");
}

function resolveDbPath(flags: ArchiveFlags): string {
  if (flags._dbPath) return flags._dbPath;
  return process.env.ENGRAM_DB ?? join(homedir(), ".engram", "engram.db");
}

function isoDate(): string {
  return new Date().toISOString().slice(0, 10);
}

function findArchiveName(destDir: string, base: string): string {
  const candidate = join(destDir, `${base}.db`);
  if (!existsSync(candidate)) return candidate;
  for (let i = 1; i <= 99; i++) {
    const suffix = String(i).padStart(2, "0");
    const c = join(destDir, `${base}-${suffix}.db`);
    if (!existsSync(c)) return c;
  }
  throw new Error(`too many archives for ${base} in ${destDir}`);
}

export async function runArchiveCommand(flags: ArchiveFlags = {}): Promise<ArchiveResult> {
  const lock = flags._lockPath ?? defaultLockfilePath();
  if (!flags.force && existsSync(lock)) {
    return {
      ok: false,
      archivedPath: "",
      files: [],
      error: "daemon running — stop it first: engram daemon stop (or pass --force)",
    };
  }

  const dbPath = resolveDbPath(flags);
  const sourceDir = dirname(dbPath);
  const destDir = flags.dest ?? join(sourceDir, "archive");

  mkdirSync(destDir, { recursive: true });

  const base = `engram-${isoDate()}`;
  let archivePath: string;
  try {
    archivePath = findArchiveName(destDir, base);
  } catch (e) {
    return { ok: false, archivedPath: "", files: [], error: e instanceof Error ? e.message : String(e) };
  }
  const archiveBase = archivePath.slice(0, -3); // strip .db

  // Checkpoint WAL before moving files
  if (existsSync(dbPath)) {
    const db = new Database(dbPath);
    try {
      const row = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number; log: number; checkpointed: number };
      if (row.busy !== 0) {
        db.close();
        return {
          ok: false,
          archivedPath: "",
          files: [],
          error: `wal_checkpoint(TRUNCATE) returned busy=${row.busy}. A concurrent reader or writer holds the DB. Stop other engram processes and retry.`,
        };
      }
    } finally {
      db.close();
    }
  }

  const sidecars = [
    { src: `${dbPath}-wal`, dst: `${archiveBase}.db-wal` },
    { src: `${dbPath}-shm`, dst: `${archiveBase}.db-shm` },
  ];

  const moved: Array<{ src: string; dst: string }> = [];

  try {
    // Move main DB first
    renameSync(dbPath, archivePath);
    moved.push({ src: dbPath, dst: archivePath });

    // Move sidecars if they exist
    for (const { src, dst } of sidecars) {
      if (existsSync(src)) {
        renameSync(src, dst);
        moved.push({ src, dst });
      }
    }
  } catch (e) {
    // Attempt rollback
    const rollbackErrors: string[] = [];
    for (const { src, dst } of [...moved].reverse()) {
      try {
        renameSync(dst, src);
      } catch (re) {
        rollbackErrors.push(`rollback ${dst} → ${src}: ${re instanceof Error ? re.message : String(re)}`);
      }
    }
    const msg = e instanceof Error ? e.message : String(e);
    const detail = rollbackErrors.length > 0
      ? `${msg}; rollback errors: ${rollbackErrors.join("; ")}`
      : msg;
    return { ok: false, archivedPath: archivePath, files: [], error: detail };
  }

  return {
    ok: true,
    archivedPath: archivePath,
    files: moved.map(({ src }) => basename(src)),
  };
}
