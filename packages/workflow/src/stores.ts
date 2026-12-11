import { laravelSqliteTables } from "@tamarak/laravel-ts-db";
import { and, asc, eq, isNotNull, lte } from "drizzle-orm";
import type { WorkflowPersistedState, WorkflowStore } from "./types.js";

const defaultTables = laravelSqliteTables();

function cloneState(state: WorkflowPersistedState): WorkflowPersistedState {
  return JSON.parse(JSON.stringify(state)) as WorkflowPersistedState;
}

/**
 * In-memory WorkflowStore for unit tests and ephemeral runs.
 */
export class MemoryWorkflowStore implements WorkflowStore {
  private readonly records = new Map<string, WorkflowPersistedState>();

  async save(state: WorkflowPersistedState): Promise<void> {
    this.records.set(state.id, cloneState(state));
  }

  async load(id: string): Promise<WorkflowPersistedState | null> {
    const found = this.records.get(id);
    return found ? cloneState(found) : null;
  }

  async listDue(nowMs: number): Promise<WorkflowPersistedState[]> {
    const due: WorkflowPersistedState[] = [];
    for (const state of this.records.values()) {
      if (state.status === "suspended" && state.wakeAtMs !== undefined && state.wakeAtMs !== null && state.wakeAtMs <= nowMs) {
        due.push(cloneState(state));
      }
    }
    return due;
  }

  async listAll(): Promise<WorkflowPersistedState[]> {
    return [...this.records.values()].map(cloneState);
  }
}

/**
 * Durable Drizzle SQL WorkflowStore persisted to `laravel_workflows`.
 * Compatible with Bun SQLite, Cloudflare D1, and PostgreSQL.
 */
export class DatabaseWorkflowStore implements WorkflowStore {
  private readonly table: any;

  constructor(private readonly db: any, workflowsTable?: any) {
    this.table = workflowsTable ?? defaultTables.laravelWorkflows;
  }

  async save(state: WorkflowPersistedState): Promise<void> {
    const stateJson = JSON.stringify(state);
    const existing = await this.db
      .select({ id: this.table.id })
      .from(this.table)
      .where(eq(this.table.id, state.id))
      .limit(1);

    if (existing.length > 0) {
      await this.db
        .update(this.table)
        .set({
          name: state.name,
          status: state.status,
          stateJson,
          wakeAt: state.wakeAtMs ?? null,
          updatedAt: state.updatedAtMs,
        })
        .where(eq(this.table.id, state.id));
    } else {
      await this.db.insert(this.table).values({
        id: state.id,
        name: state.name,
        status: state.status,
        stateJson,
        wakeAt: state.wakeAtMs ?? null,
        updatedAt: state.updatedAtMs,
      });
    }
  }

  async load(id: string): Promise<WorkflowPersistedState | null> {
    const rows = (await this.db
      .select({ stateJson: this.table.stateJson })
      .from(this.table)
      .where(eq(this.table.id, id))
      .limit(1)) as Array<{ stateJson: string }>;
    const row = rows[0];
    if (!row) return null;
    return JSON.parse(row.stateJson) as WorkflowPersistedState;
  }

  async listDue(nowMs: number): Promise<WorkflowPersistedState[]> {
    const rows = (await this.db
      .select({ stateJson: this.table.stateJson })
      .from(this.table)
      .where(
        and(
          eq(this.table.status, "suspended"),
          isNotNull(this.table.wakeAt),
          lte(this.table.wakeAt, nowMs),
        ),
      )
      .orderBy(asc(this.table.wakeAt))) as Array<{ stateJson: string }>;

    return rows.map((row) => JSON.parse(row.stateJson) as WorkflowPersistedState);
  }

  async listAll(): Promise<WorkflowPersistedState[]> {
    const rows = (await this.db
      .select({ stateJson: this.table.stateJson })
      .from(this.table)
      .orderBy(asc(this.table.updatedAt))) as Array<{ stateJson: string }>;
    return rows.map((row) => JSON.parse(row.stateJson) as WorkflowPersistedState);
  }
}
