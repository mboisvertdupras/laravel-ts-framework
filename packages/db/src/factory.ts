import type { Clock } from "@tamarak/laravel-ts-core";

export type FactoryBuilderFn<TInsert> = (seq: number, clock: Clock) => Partial<TInsert>;

export interface FactoryDefinition<TTable, TInsert, TSelect = TInsert> {
  readonly table: TTable;
  readonly state: (
    name: string,
    fn: FactoryBuilderFn<TInsert>,
  ) => FactoryDefinition<TTable, TInsert, TSelect>;
  readonly make: (
    clock: Clock,
    overrides?: Partial<TInsert>,
    activeStates?: readonly string[],
  ) => TInsert;
  readonly create: (
    db: any,
    clock: Clock,
    overrides?: Partial<TInsert>,
    activeStates?: readonly string[],
  ) => Promise<TSelect>;
}

export function defineFactory<TTable, TInsert extends Record<string, unknown>, TSelect = TInsert>(
  table: TTable,
  defaults: (seq: number, clock: Clock) => TInsert,
  states: Record<string, FactoryBuilderFn<TInsert>> = {},
): FactoryDefinition<TTable, TInsert, TSelect> {
  let counter = 0;

  return {
    table,
    state(name, fn) {
      return defineFactory<TTable, TInsert, TSelect>(table, defaults, { ...states, [name]: fn });
    },
    make(clock, overrides = {}, activeStates = []) {
      counter += 1;
      const seq = counter;
      let record: Record<string, unknown> = { ...defaults(seq, clock) };
      for (const stateName of activeStates) {
        const stateFn = states[stateName];
        if (!stateFn) {
          throw new Error(`Unknown factory state: ${stateName}`);
        }
        record = { ...record, ...stateFn(seq, clock) };
      }
      return { ...record, ...overrides } as TInsert;
    },
    async create(db, clock, overrides = {}, activeStates = []) {
      const values = this.make(clock, overrides, activeStates);
      const rows = await db.insert(table).values(values).returning();
      return rows[0] as TSelect;
    },
  };
}
