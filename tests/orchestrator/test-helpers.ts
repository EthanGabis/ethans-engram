// Helpers for the orchestrator tests. They use the schema from src/orchestrator/schema.ts.

import { Database } from "bun:sqlite";
import { applyV6Schema } from "../../src/orchestrator/schema";

export function setupTestDb(): Database {
  const db = new Database(":memory:");
  applyV6Schema(db);
  return db;
}
