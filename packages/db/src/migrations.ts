export interface MigrationContext {
  exec(sqlStatement: string): Promise<void> | void;
}

export interface Migration {
  readonly id: string;
  readonly transactional?: boolean;
  readonly up: (ctx: MigrationContext) => Promise<void> | void;
}

export function defineMigration(config: {
  id: string;
  transactional?: boolean;
  up: (ctx: MigrationContext) => Promise<void> | void;
}): Migration {
  return {
    id: config.id,
    transactional: config.transactional ?? true,
    up: config.up,
  };
}

export interface RawSqlExecutor {
  exec(sqlStatement: string): Promise<void> | void;
  queryAppliedMigrations(): Promise<string[]> | string[];
  recordAppliedMigration(id: string, appliedAtMs: number): Promise<void> | void;
}

/**
 * Forward-only migration runner (no down() rollbacks) supporting idempotent execution.
 */
export async function runMigrations(
  executor: RawSqlExecutor,
  migrations: readonly Migration[],
  nowMs: () => number = () => Date.now(),
): Promise<string[]> {
  await executor.exec(`
    CREATE TABLE IF NOT EXISTS laravel_migrations (
      id TEXT PRIMARY KEY,
      applied_at INTEGER NOT NULL
    )
  `);

  const applied = new Set(await executor.queryAppliedMigrations());
  const newlyApplied: string[] = [];

  for (const migration of migrations) {
    if (applied.has(migration.id)) continue;

    if (migration.transactional !== false) {
      await executor.exec("BEGIN");
      try {
        await migration.up({ exec: (s) => executor.exec(s) });
        await executor.recordAppliedMigration(migration.id, nowMs());
        await executor.exec("COMMIT");
      } catch (error) {
        await executor.exec("ROLLBACK");
        throw error;
      }
    } else {
      await migration.up({ exec: (s) => executor.exec(s) });
      await executor.recordAppliedMigration(migration.id, nowMs());
    }

    newlyApplied.push(migration.id);
  }

  return newlyApplied;
}
