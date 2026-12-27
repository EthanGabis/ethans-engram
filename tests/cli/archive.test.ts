import { describe, it, expect, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import { openDb } from "../../src/db";
import { runArchiveCommand } from "../../src/cli/commands/archive";

const scratchDirs: string[] = [];

function makeScratch(): string {
  const d = mkdtempSync(join(tmpdir(), "engram-archive-test-"));
  scratchDirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of scratchDirs) {
    try { Bun.spawnSync(["rm", "-rf", d]); } catch {}
  }
  scratchDirs.length = 0;
});

function makeTestDb(dir: string): string {
  const dbPath = join(dir, "engram.db");
  const db = openDb(dbPath);
  db.close();
  return dbPath;
}

describe("archive — happy path", () => {
  it("moves DB to dest, returns ok:true, original gone", async () => {
    const src = makeScratch();
    const dst = makeScratch();
    const dbPath = makeTestDb(src);

    const result = await runArchiveCommand({ _dbPath: dbPath, dest: dst });

    expect(result.ok).toBe(true);
    expect(result.files.length).toBeGreaterThan(0);
    expect(existsSync(dbPath)).toBe(false);
    expect(existsSync(result.archivedPath)).toBe(true);
    expect(result.archivedPath).toStartWith(dst);
  });
});

describe("archive — lockfile blocks", () => {
  it("returns ok:false with daemon message when lockfile exists", async () => {
    const src = makeScratch();
    const dst = makeScratch();
    const dbPath = makeTestDb(src);
    const lockPath = join(makeScratch(), "daemon.lock");
    writeFileSync(lockPath, "");

    const result = await runArchiveCommand({ _dbPath: dbPath, dest: dst, _lockPath: lockPath });

    expect(result.ok).toBe(false);
    expect(result.error).toContain("daemon running");
    // DB should still be intact — nothing was moved.
    expect(existsSync(dbPath)).toBe(true);
  });
});

describe("archive — force bypasses lockfile", () => {
  it("succeeds with force:true even when lockfile exists", async () => {
    const src = makeScratch();
    const dst = makeScratch();
    const dbPath = makeTestDb(src);
    const lockPath = join(makeScratch(), "daemon.lock");
    writeFileSync(lockPath, "");

    const result = await runArchiveCommand({ _dbPath: dbPath, dest: dst, _lockPath: lockPath, force: true });

    expect(result.ok).toBe(true);
    expect(existsSync(dbPath)).toBe(false);
  });
});

describe("archive — filename collision", () => {
  it("suffixes with -01 on repeated archives in same session", async () => {
    const src1 = makeScratch();
    const src2 = makeScratch();
    const dst = makeScratch();

    const dbPath1 = makeTestDb(src1);
    const dbPath2 = makeTestDb(src2);

    const r1 = await runArchiveCommand({ _dbPath: dbPath1, dest: dst });
    const r2 = await runArchiveCommand({ _dbPath: dbPath2, dest: dst });

    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(r1.archivedPath).not.toBe(r2.archivedPath);
    expect(r2.archivedPath).toMatch(/-01\.db$/);
  });
});

describe("archive — WAL + SHM sidecars moved", () => {
  it("moves .db-wal and .db-shm alongside the main DB", async () => {
    const src = makeScratch();
    const dst = makeScratch();
    const dbPath = makeTestDb(src);

    writeFileSync(`${dbPath}-wal`, "fake-wal-data");
    writeFileSync(`${dbPath}-shm`, "fake-shm-data");

    const result = await runArchiveCommand({ _dbPath: dbPath, dest: dst });

    expect(result.ok).toBe(true);
    expect(result.files).toContain("engram.db");
    expect(result.files).toContain("engram.db-wal");
    expect(result.files).toContain("engram.db-shm");

    expect(existsSync(dbPath)).toBe(false);
    expect(existsSync(`${dbPath}-wal`)).toBe(false);
    expect(existsSync(`${dbPath}-shm`)).toBe(false);

    const base = result.archivedPath.slice(0, -3);
    expect(existsSync(`${base}.db-wal`)).toBe(true);
    expect(existsSync(`${base}.db-shm`)).toBe(true);
  });
});

describe("archive — dest dir auto-created", () => {
  it("creates the destination directory if it does not exist", async () => {
    const src = makeScratch();
    const dbPath = makeTestDb(src);
    const dst = join(makeScratch(), "deep", "nested", "archive");
    expect(existsSync(dst)).toBe(false);

    const result = await runArchiveCommand({ _dbPath: dbPath, dest: dst });

    expect(result.ok).toBe(true);
    expect(existsSync(dst)).toBe(true);
    expect(existsSync(result.archivedPath)).toBe(true);
  });
});

describe("archive — busy checkpoint returns structured error", () => {
  it("refuses while another process reads the database, and moves nothing", async () => {
    const dir = makeScratch();
    const dbPath = makeTestDb(dir);
    const reader = new Database(dbPath);
    reader.run("BEGIN");
    reader.query("SELECT COUNT(*) FROM raw_events").get();
    const writer = openDb(dbPath);
    writer.run("INSERT INTO system_state (key, value) VALUES ('k', 'v')");

    const result = await runArchiveCommand({ _dbPath: dbPath, _lockPath: join(dir, "none.lock"), dest: join(dir, "archive") });

    reader.close();
    writer.close();
    expect(result.ok).toBe(false);
    expect(result.error).toContain("busy=1");
    expect(existsSync(dbPath)).toBe(true);
  });
});

describe("archive --help — does not run archive", () => {
  it("prints help and exits 0 without touching the DB when --help is passed", async () => {
    const src = makeScratch();
    const dbPath = makeTestDb(src);

    // Spawn the CLI with archive --help; use a throwaway ENGRAM_DB so even if
    // the guard somehow fails, it won't touch anything real.
    const proc = Bun.spawnSync(
      ["bun", new URL("../../src/cli/index.ts", import.meta.url).pathname, "archive", "--help"],
      { env: { ...process.env, ENGRAM_DB: dbPath }, stdout: "pipe", stderr: "pipe" },
    );

    expect(proc.exitCode).toBe(0);
    const stdout = new TextDecoder().decode(proc.stdout);
    expect(stdout).toContain("engram archive");
    expect(stdout).toContain("--force");
    // DB must still exist — archive was NOT run.
    expect(existsSync(dbPath)).toBe(true);
  });
});

describe("archive — 99-collision returns structured error (no throw)", () => {
  it("returns ok:false when all 100 archive slots are occupied", async () => {
    const src = makeScratch();
    const dst = makeScratch();
    const dbPath = makeTestDb(src);

    // Pre-populate dest with engram-<today>.db through engram-<today>-99.db (100 files total)
    const today = new Date().toISOString().slice(0, 10);
    writeFileSync(join(dst, `engram-${today}.db`), "");
    for (let i = 1; i <= 99; i++) {
      const suffix = String(i).padStart(2, "0");
      writeFileSync(join(dst, `engram-${today}-${suffix}.db`), "");
    }

    const result = await runArchiveCommand({ _dbPath: dbPath, dest: dst });

    expect(result.ok).toBe(false);
    expect(result.error).toBeDefined();
    expect(result.error).toContain("too many archives");
    // Ensure no exception escaped — the function returned cleanly
    expect(existsSync(dbPath)).toBe(true);
  });
});
