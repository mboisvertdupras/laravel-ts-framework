import { and, count, eq, inArray, ne, type AnyColumn, type SQL } from "drizzle-orm";

export interface UniqueCheckOptions {
  readonly ignoreColumn?: AnyColumn;
  readonly ignoreValue?: string | number;
  readonly message?: string;
}

export interface ExistsCheckOptions {
  readonly message?: string;
}

/**
 * Checks uniqueness in the database without coupling to a specific SQL dialect.
 * Use inside Zod `.refine()` / `.superRefine()` or handler validation hooks.
 */
export async function isUniqueInDb(
  db: any,
  table: any,
  column: AnyColumn,
  value: unknown,
  options: UniqueCheckOptions = {},
): Promise<boolean> {
  if (value === null || value === undefined || value === "") return true;
  const conditions: SQL[] = [eq(column, value as never)];
  if (options.ignoreColumn && options.ignoreValue !== undefined) {
    conditions.push(ne(options.ignoreColumn, options.ignoreValue as never));
  }
  const rows = await db
    .select({ total: count() })
    .from(table)
    .where(conditions.length === 1 ? conditions[0] : and(...conditions));
  return Number(rows[0]?.total ?? 0) === 0;
}

/**
 * Checks whether a referenced record exists in the database.
 */
export async function existsInDb(
  db: any,
  table: any,
  column: AnyColumn,
  value: unknown,
): Promise<boolean> {
  if (value === null || value === undefined) return false;
  const rows = await db
    .select({ total: count() })
    .from(table)
    .where(eq(column, value as never));
  return Number(rows[0]?.total ?? 0) > 0;
}

/**
 * Batched `withCount` helper avoiding N+1 count queries (1 grouped query for all parent IDs).
 */
export async function attachRelationCounts<
  TParent extends Record<string, any>,
  TKey extends string,
>(
  db: any,
  parents: readonly TParent[],
  options: {
    readonly parentKey: keyof TParent;
    readonly childTable: any;
    readonly foreignKey: AnyColumn;
    readonly as: TKey;
  },
): Promise<Array<TParent & Record<TKey, number>>> {
  if (parents.length === 0) {
    return [];
  }

  const ids = [...new Set(parents.map((p) => p[options.parentKey]))];
  const rows = (await db
    .select({
      fk: options.foreignKey,
      total: count(),
    })
    .from(options.childTable)
    .where(inArray(options.foreignKey, ids))
    .groupBy(options.foreignKey)) as Array<{ fk: unknown; total: number }>;

  const countMap = new Map<unknown, number>();
  for (const row of rows) {
    countMap.set(row.fk, Number(row.total));
  }

  return parents.map((parent) => ({
    ...parent,
    [options.as]: countMap.get(parent[options.parentKey]) ?? 0,
  })) as Array<TParent & Record<TKey, number>>;
}
