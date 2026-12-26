// Shared test helpers for orchestrator tests.
// Uses the canonical V6 schema from src/orchestrator/schema.ts so test
// schema and production schema can never drift.

import { Database } from "bun:sqlite";
import { applyV6Schema } from "../../src/orchestrator/schema";

export function setupTestDb(): Database {
  const db = new Database(":memory:");
  applyV6Schema(db);
  return db;
}
