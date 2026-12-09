export interface TransactionalSqlDriver {
  exec(sql: string): Promise<void> | void;
}

/**
 * Runs a test body inside a database transaction that always rolls back on completion,
 * providing Laravel-style RefreshDatabase isolation for persistent Postgres/SQLite test DBs.
 */
export async function withRollbackTransaction<T>(
  driver: TransactionalSqlDriver,
  run: () => Promise<T>,
): Promise<T> {
  await driver.exec("BEGIN");
  try {
    return await run();
  } finally {
    await driver.exec("ROLLBACK");
  }
}
