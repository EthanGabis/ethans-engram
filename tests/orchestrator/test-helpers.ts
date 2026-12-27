// Helpers for the orchestrator tests. They use the schema from src/orchestrator/schema.ts.

import { Database } from "bun:sqlite";
import { applyOrchestratorSchema } from "../../src/orchestrator/schema";

export function setupTestDb(): Database {
  const db = new Database(":memory:");
  applyOrchestratorSchema(db);
  return db;
}
