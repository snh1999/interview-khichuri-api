import { BadRequestException } from "@nestjs/common";
import {
  eq,
  getTableColumns,
  getTableName,
  inArray,
  isNull,
  or,
} from "drizzle-orm";
import type { AnyPgTable } from "drizzle-orm/pg-core";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";

import type {
  TSingleColumnFilter,
  TColumnNames,
  TDatabase,
  TInsert,
  TReturn,
  TSearchResult,
  TSelect,
  TFindAllByColumnOptions,
  TFindByIdOptions,
  TSearchOptions,
  TColumnFilter,
} from "@/src/database/database.types";
import type { TpgTableKey } from "@/src/database/postgres/postgres.service";

/**
 * Abstract database service. Wraps required drizzle operations behind a driver-agnostic interface.
 * Concrete impls: PostgresService, SqliteService.
 *
 * Pass optional `db` param to thread a transaction client through operations.
 * Caller is responsible for passing the same `db` to all ops within a transaction.
 *
 * @example
 * // normal use
 * await this.db.create('jobs', data);
 *
 * // transactional use (pseudo — withTransaction TBD)
 * await client.transaction(async (tx) => {
 *   await this.db.create('jobs', jobData, tx);
 *   await this.db.create('roles', roleData, tx);
 * });
 */
export abstract class IDatabaseService {
  public abstract database(): TDatabase;
  public abstract withTransaction<T>(
    fn: (tx: TDatabase) => Promise<T>,
  ): Promise<T>;

  public abstract dbPing(): TReturn<void>;
  public abstract dbClear(): TReturn<void>;

  abstract create<K extends TpgTableKey>(
    schemaName: K,
    data: TInsert<K>,
    db?: TDatabase,
  ): TReturn<TSelect<K>>;

  abstract createMany<K extends TpgTableKey>(
    schemaName: K,
    data: TInsert<K>[],
    db?: TDatabase,
    silent?: boolean,
  ): TReturn<TSelect<K>[]>;

  abstract count<K extends TpgTableKey>(
    schemaName: K,
    columns?: TColumnFilter<K>,
    db?: TDatabase,
  ): Promise<number>;

  abstract findAllByColumn<K extends TpgTableKey>(
    schemaName: K,
    options?: TFindAllByColumnOptions<K>,
    db?: TDatabase,
  ): TReturn<TSelect<K>[]>;

  abstract search<K extends TpgTableKey>(
    schemaName: K,
    columnNames: TColumnNames<K>[],
    value: string,
    options?: TSearchOptions<K>,
  ): TReturn<TSearchResult<K>>;

  abstract findById<K extends TpgTableKey>(
    schemaName: K,
    id: string | number,
    options?: TFindByIdOptions<K>,
  ): TReturn<TSelect<K>>;

  abstract update<K extends TpgTableKey>(
    schemaName: K,
    data: Partial<TInsert<K>>,
    columns: TColumnFilter<K>,
    db?: TDatabase,
    silent?: boolean,
  ): TReturn<TSelect<K>[]>;

  public abstract delete<K extends TpgTableKey>(
    schemaName: K,
    columns: TColumnFilter<K>,
    silent?: boolean,
    db?: TDatabase,
  ): TReturn<void>;

  /**
   * Synchronizes a many-to-many junction table for a given parent.
   *
   * Fetches existing child IDs for the parent,
   * - diffs against `newIds`,
   * - deletes orphans,
   * - inserts missing relations.
   * Unchanged rows are left alone.
   * The entire operation runs on the provided `db` client (uses a transaction client for atomicity).
   *
   * @example
   * await this.db.syncJunctionTable(
   *   'work_skills',
   *   { column: 'workId', value: 42 },
   *   'topicId',
   *   [1, 5, 12],
   *   transaction,
   * );
   */

  public async syncJunctionTable<K extends TpgTableKey>(
    schemaName: K,
    parentColumn: TSingleColumnFilter<K>,
    childColumn: TColumnNames<K>,
    // junction table PKs are number
    newIds: number[],
    db?: TDatabase,
  ): Promise<void> {
    await this._runInTransaction(db, async (tx) => {
      const existing = await this.findAllByColumn(
        schemaName,
        {
          filter: {
            [parentColumn.column]: parentColumn.value,
          } as TColumnFilter<K>,
        },
        tx,
      );
      const existingIds = new Set(
        existing.map(
          (row) =>
            (row as unknown as Record<string, unknown>)[
              childColumn as string
            ] as number,
        ),
      );
      const incomingIds = new Set(newIds);

      const toDeleteIds = [...existingIds.difference(incomingIds)];
      const toInsert = [...incomingIds.difference(existingIds)];

      if (toDeleteIds.length > 0) {
        await this.delete(
          schemaName,
          {
            [parentColumn.column]: parentColumn.value,
            [childColumn]: toDeleteIds,
          } as TColumnFilter<K>,
          true,
          tx,
        );
      }

      if (toInsert.length > 0) {
        await this.createMany(
          schemaName,
          toInsert.map((id) => ({
            [parentColumn.column]: parentColumn.value,
            [childColumn]: id,
          })) as TInsert<K>[],
          tx,
          true,
        );
      }
    });
  }

  /**
   * Synchronizes a one-to-many array of child rows for a given parent.
   *
   * Compares incoming items against existing DB rows by `id`.
   * Items with a matching existing ID are updated;
   * items without an ID (or unknown ID) are created with the parent FK attached;
   * existing rows not present in the input are deleted.
   *
   * Returns the persisted `id` for every item in `data`, aligned to the input order.
   * Use this when a caller needs the generated IDs of newly created rows
   * (e.g. to sync a nested junction table afterwards).
   *
   * @example
   * const ids = await this.db.syncOneToMany(
   *   'work_experience',
   *   { column: 'profileId', value: 'user-123' },
   *   dto.experiences,
   *   transaction,
   * );
   */
  public async syncOneToMany<K extends TpgTableKey>(
    schemaName: K,
    parentColumn: TSingleColumnFilter<K>,
    data: (Partial<TInsert<K>> & { id?: string | number })[],
    db?: TDatabase,
  ): Promise<(string | number)[]> {
    return this._runInTransaction(db, async (tx) => {
      const existing = await this.findAllByColumn(
        schemaName,
        {
          filter: {
            [parentColumn.column]: parentColumn.value,
          } as TColumnFilter<K>,
        },
        tx,
      );
      const existingIds = new Set(
        existing.map((row) => (row as { id: string | number }).id),
      );
      const incomingIds = new Set(data.map((e) => e.id));

      const toUpdate = data.filter(
        (item) => item.id && existingIds.has(item.id),
      );
      const toInsert = data.filter(
        (item) => !item.id || !existingIds.has(item.id),
      );
      const toDeleteIds = [...existingIds.difference(incomingIds)];

      for (const item of toUpdate) {
        const { id, ...updateData } = item;
        await this.update(
          schemaName,
          updateData as Partial<TInsert<K>>,
          { id } as TColumnFilter<K>,
          tx,
        );
      }

      let inserted: (string | number)[] = [];
      if (toInsert.length > 0) {
        const created = await this.createMany(
          schemaName,
          toInsert.map(({ id: _id, ...insertData }) => ({
            [parentColumn.column]: parentColumn.value,
            ...insertData,
          })) as TInsert<K>[],
          tx,
        );
        inserted = (created as { id: string | number | null }[]).flatMap(
          (row) => (row.id === null ? [] : [row.id]),
        );
      }

      if (toDeleteIds.length > 0) {
        await this.delete(
          schemaName,
          { id: toDeleteIds } as TColumnFilter<K>,
          true,
          tx,
        );
      }

      let insertIndex = 0;
      return data.map((item) => {
        if (item.id && existingIds.has(item.id)) return item.id;
        return inserted[insertIndex++];
      });
    });
  }

  private _runInTransaction<T>(
    db: TDatabase | undefined,
    fn: (tx: TDatabase) => Promise<T>,
  ): Promise<T> {
    return db ? fn(db) : this.withTransaction(fn);
  }
}

export function buildConditions(
  schema: AnyPgTable | SQLiteTable,
  columns: Record<string, unknown>,
): ReturnType<typeof eq>[] {
  const schemaColumns = getTableColumns(schema);
  return Object.entries(columns).flatMap(([colName, value]) => {
    if (!(colName in schemaColumns)) {
      throw new BadRequestException(
        `Column "${colName}" not supported by ${getTableName(schema)}`,
      );
    }
    const col = schemaColumns[colName];

    if (value === undefined) return [];
    if (value === null) return [isNull(col)];
    if (!Array.isArray(value)) return [eq(col, value)];

    if (value.length === 0) return [inArray(col, value)];

    const nonNull = value.filter((item) => item !== null);
    if (nonNull.length === 0) return [isNull(col)];
    if (nonNull.length === value.length) return [inArray(col, nonNull)];

    const nullOrIn = or(isNull(col), inArray(col, nonNull));
    if (!nullOrIn) return [];
    return [nullOrIn];
  });
}
