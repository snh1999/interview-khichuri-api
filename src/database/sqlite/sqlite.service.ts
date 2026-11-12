import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import {
  and,
  asc,
  desc,
  eq,
  gte,
  getTableColumns,
  getTableName,
  inArray,
  lte,
  InferInsertModel,
  InferSelectModel,
  is,
  like,
  or,
  sql,
} from "drizzle-orm";
import { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import {
  AnySQLiteColumn,
  SQLiteColumn,
  SQLiteTable,
  SQLiteUpdateSetSource,
} from "drizzle-orm/sqlite-core";

import {
  buildConditions,
  IDatabaseService,
} from "@/src/database/database.service";
import { TpgTableKey } from "@/src/database/postgres/postgres.service";

import { DATABASE_CONNECTION } from "../database.constants";
import {
  TSingleColumnFilter,
  TSearchResult,
  TFindAllByColumnOptions,
  TFindByIdOptions,
  TSearchOptions,
  TColumnFilter,
  TDateRangeOption,
} from "../database.types";
import * as schemas from "./schemas";

const sqliteTableRegistry = {
  [getTableName(schemas.jobs)]: schemas.jobs,
  [getTableName(schemas.tracked_jobs)]: schemas.tracked_jobs,
  [getTableName(schemas.categories)]: schemas.categories,
  [getTableName(schemas.roles)]: schemas.roles,
  [getTableName(schemas.topics)]: schemas.topics,
  [getTableName(schemas.job_topics)]: schemas.job_topics,
  [getTableName(schemas.prep_session)]: schemas.prep_session,
  [getTableName(schemas.session_topics)]: schemas.session_topics,
  [getTableName(schemas.questions)]: schemas.questions,
  [getTableName(schemas.notes)]: schemas.notes,
  [getTableName(schemas.interviews)]: schemas.interviews,
  [getTableName(schemas.profiles)]: schemas.profiles,
  [getTableName(schemas.profile_links)]: schemas.profile_links,
  [getTableName(schemas.work_overview)]: schemas.work_overview,
  [getTableName(schemas.work_skills)]: schemas.work_skills,
  [getTableName(schemas.industries)]: schemas.industries,
  [getTableName(schemas.work_industries)]: schemas.work_industries,
  [getTableName(schemas.work_experience)]: schemas.work_experience,
  [getTableName(schemas.education)]: schemas.education,
  [getTableName(schemas.job_preference)]: schemas.job_preference,
  [getTableName(schemas.preference_titles)]: schemas.preference_titles,
  [getTableName(schemas.publications)]: schemas.publications,
  [getTableName(schemas.projects)]: schemas.projects,
  [getTableName(schemas.project_skills)]: schemas.project_skills,
  [getTableName(schemas.references)]: schemas.references,
  [getTableName(schemas.activities)]: schemas.activities,
  [getTableName(schemas.resume)]: schemas.resume,
  [getTableName(schemas.companies)]: schemas.companies,
  [getTableName(schemas.api_key)]: schemas.api_key,
  [getTableName(schemas.calendar_events)]: schemas.calendar_events,
  [getTableName(schemas.prompts)]: schemas.prompts,
  [getTableName(schemas.prompt_likes)]: schemas.prompt_likes,
  [getTableName(schemas.user_default_prompts)]: schemas.user_default_prompts,
} as const;

export type TdbSqlite = BetterSQLite3Database<typeof schemas>;
export type TsqliteTableRegistry = typeof sqliteTableRegistry;
export type TsqliteTableKey = keyof TsqliteTableRegistry;

type TdbQuery = TdbSqlite extends { query: infer Q } ? Q : never;
export type TsqliteWithRelations<K extends TsqliteTableKey> =
  K extends keyof TdbQuery
    ? TdbQuery[K] extends { findMany: (args?: infer A) => unknown }
      ? Exclude<A, undefined> extends { with?: infer W }
        ? W
        : never
      : never
    : never;

export type TSqliteCols<K extends TpgTableKey> =
  keyof TsqliteTableRegistry[K]["_"]["columns"];

@Injectable()
// eslint-disable-next-line @darraghor/nestjs-typed/injectable-should-be-provided
export class SqliteService implements IDatabaseService {
  public constructor(
    @Inject(DATABASE_CONNECTION)
    private readonly db: TdbSqlite,
  ) {}

  public database(): TdbSqlite {
    return this.db;
  }

  public async withTransaction<T>(
    fn: (tx: TdbSqlite) => Promise<T>,
  ): Promise<T> {
    this.db.run(sql`BEGIN`);
    try {
      const result = await fn(this.db);
      this.db.run(sql`COMMIT`);
      return result;
    } catch (err) {
      try {
        this.db.run(sql`ROLLBACK`);
      } catch {}
      throw err;
    }
  }

  public create<K extends TsqliteTableKey>(
    schemaName: K,
    data: InferInsertModel<TsqliteTableRegistry[K]>,
    db: TdbSqlite = this.db,
  ): InferSelectModel<TsqliteTableRegistry[K]> {
    const schema = sqliteTableRegistry[schemaName] as SQLiteTable;
    return db.insert(schema).values(data).returning().get() as InferSelectModel<
      TsqliteTableRegistry[K]
    >;
  }

  public createMany<K extends TsqliteTableKey>(
    schemaName: K,
    data: InferInsertModel<TsqliteTableRegistry[K]>[],
    db: TdbSqlite = this.db,
    silent = false,
  ): InferSelectModel<TsqliteTableRegistry[K]>[] {
    const schema = sqliteTableRegistry[schemaName] as SQLiteTable;
    const result = silent
      ? db.insert(schema).values(data).onConflictDoNothing().returning().all()
      : db.insert(schema).values(data).returning().all();
    return result as InferSelectModel<TsqliteTableRegistry[K]>[];
  }

  public findAllByColumn<K extends TsqliteTableKey>(
    schemaName: K,
    options?: TFindAllByColumnOptions<K>,
    db: TdbSqlite = this.db,
  ): InferSelectModel<TsqliteTableRegistry[K]>[] {
    const {
      filter: columns,
      sortBy,
      pagination,
      relation: relations,
      dateRanges,
    } = options ?? {};
    const schema = sqliteTableRegistry[schemaName];

    const conditions = [
      ...(columns ? buildConditions(schema, columns) : []),
      ...(dateRanges ? this._buildDateRangeConditions(schema, dateRanges) : []),
    ];

    const orderBy = sortBy?.map((s) => {
      const col = schema[s.column as keyof typeof schema] as SQLiteColumn;
      return s.order === "desc" ? desc(col) : asc(col);
    });

    if (relations && Object.keys(relations).length > 0) {
      return db.query[schemaName].findMany({
        where: conditions.length ? and(...conditions) : undefined,
        with: relations,
        ...(orderBy && orderBy.length > 0 && { orderBy }),
        ...(pagination && {
          limit: pagination.limit,
          offset: pagination.offset,
        }),
      }) as unknown as InferSelectModel<TsqliteTableRegistry[K]>[];
    }

    const query = db
      .select()
      .from(schema)
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(...(orderBy ?? []));

    if (pagination) {
      query.limit(pagination.limit).offset(pagination.offset);
    }

    return query.all() as InferSelectModel<TsqliteTableRegistry[K]>[];
  }

  public async count<K extends TpgTableKey>(
    schemaName: K,
    columns?: TColumnFilter<K>,
    db: TdbSqlite = this.db,
  ): Promise<number> {
    const schema = sqliteTableRegistry[schemaName];
    const conditions = columns ? buildConditions(schema, columns) : [];

    return db.$count(
      schema,
      conditions.length ? and(...conditions) : undefined,
    );
  }

  public search<K extends TsqliteTableKey>(
    schemaName: K,
    columnNames: TSqliteCols<K>[],
    value: string,
    options?: TSearchOptions<K>,
  ): TSearchResult<K> {
    if (!value.trim()) return { data: [], total: 0 };
    const { filter, pagination, sortBy } = options ?? {};
    const schema = sqliteTableRegistry[schemaName];
    const schemaColumns = getTableColumns(schema);
    const tableName = getTableName(schema);

    const likeConditions = columnNames.map((col) => {
      const colName = String(col);
      if (!(colName in schemaColumns)) {
        throw new BadRequestException(
          `Column "${colName}" not supported by ${tableName}`,
        );
      }
      return like(schemaColumns[colName] as AnySQLiteColumn, `%${value}%`);
    });

    const exactConditions = filter ? buildConditions(schema, filter) : [];

    const whereClause = and(
      ...(likeConditions.length ? [or(...likeConditions)] : []),
      ...exactConditions,
    );

    const orderBy = sortBy?.map((sort) => {
      const column = schema[sort.column as keyof typeof schema] as SQLiteColumn;
      return sort.order === "desc" ? desc(column) : asc(column);
    });

    const query = this.db
      .select()
      .from(schema)
      .where(whereClause)
      .orderBy(...(orderBy ?? []));

    if (pagination) {
      query.limit(pagination.limit).offset(pagination.offset);
    }

    const data = query.all() as InferSelectModel<TsqliteTableRegistry[K]>[];

    const isFirstPage = !pagination || pagination.offset === 0;
    const countResult = isFirstPage
      ? this.db
          .select({ count: sql<number>`count(*)` })
          .from(schema)
          .where(whereClause)
          .get()
      : undefined;

    return {
      data,
      total: countResult?.count ?? 0,
    };
  }

  public async findById<K extends TsqliteTableKey>(
    schemaName: K,
    id: string | number,
    options?: TFindByIdOptions<K>,
  ): Promise<InferSelectModel<TsqliteTableRegistry[K]>> {
    const { filter, relation: relations } = options ?? {};
    const schema = sqliteTableRegistry[schemaName];

    const conditions = filter ? buildConditions(schema, filter) : [];

    const allConditions = [...conditions, eq(schema.id, id)];

    const queryWithRelations = relations && Object.keys(relations).length > 0;

    if (queryWithRelations) {
      const data = await this.db.query[schemaName].findFirst({
        where: conditions.length ? and(...allConditions) : eq(schema.id, id),
        with: relations,
      });
      if (!data)
        throw new NotFoundException(`${getTableName(schema)} ${id} not found`);
      return data as InferSelectModel<TsqliteTableRegistry[K]>;
    }

    const data = this.db
      .select()
      .from(schema)
      .where(and(...allConditions))
      .get();
    if (!data)
      throw new NotFoundException(`${getTableName(schema)} ${id} not found`);
    return data as InferSelectModel<TsqliteTableRegistry[K]>;
  }

  public update<K extends TsqliteTableKey>(
    schemaName: K,
    data: Partial<InferInsertModel<TsqliteTableRegistry[K]>>,
    columns: TColumnFilter<K>,
    db: TdbSqlite = this.db,
    silent = false,
  ): InferSelectModel<TsqliteTableRegistry[K]>[] {
    const schema = sqliteTableRegistry[schemaName];
    const conditions = buildConditions(schema, columns);

    const result = db
      .update(schema)
      .set(data as SQLiteUpdateSetSource<typeof schema>)
      .where(and(...conditions))
      .returning()
      .all() as InferSelectModel<TsqliteTableRegistry[K]>[] | undefined;

    if (!result || result.length === 0) {
      if (silent) return [];
      throw new NotFoundException(`Failed to update ${getTableName(schema)}`);
    }
    return result;
  }

  public delete<K extends TsqliteTableKey>(
    schemaName: K,
    columns: TColumnFilter<K>,
    silent = false,
    db: TdbSqlite = this.db,
  ): void {
    const schema = sqliteTableRegistry[schemaName];
    const conditions = buildConditions(schema, columns);

    const result = db
      .delete(schema)
      .where(and(...conditions))
      .run();

    if (result.changes === 0 && !silent) {
      throw new NotFoundException(
        `Nothing to delete in ${getTableName(schema)}`,
      );
    }
  }

  public dbPing(): void {
    this.db.run(sql`SELECT 1`);
  }

  public dbClear(): void {
    const allowedModes = ["development", "test", "local"];
    if (!allowedModes.includes(process.env.NODE_ENV ?? "")) {
      throw new BadRequestException("Cannot delete production data");
    }

    const tableNames = (Object.values(schemas) as unknown[])
      .filter((table): table is SQLiteTable => is(table, SQLiteTable))
      .map((table) => getTableName(table));

    if (tableNames.length === 0) return;

    this.db.run(sql.raw("PRAGMA foreign_keys = OFF"));
    try {
      this.db.transaction((tx) => {
        for (const table of tableNames) {
          tx.run(sql.raw(`DELETE FROM "${table}"`));
        }
      });
    } finally {
      this.db.run(sql.raw("PRAGMA foreign_keys = ON"));
    }
  }

  private _buildDateRangeConditions<K extends TsqliteTableKey>(
    schema: SQLiteTable,
    dateRanges: TDateRangeOption<K>[],
  ): ReturnType<typeof eq>[] {
    const schemaColumns = getTableColumns(schema);
    const conditions: ReturnType<typeof eq>[] = [];
    for (const { column, range } of dateRanges) {
      const col = schemaColumns[column as string];
      if (range.from) conditions.push(gte(col, range.from));
      if (range.to) conditions.push(lte(col, range.to));
    }
    return conditions;
  }

  public syncJunctionTable<K extends TsqliteTableKey>(
    schemaName: K,
    parentColumn: TSingleColumnFilter<K>,
    childColumn: TSqliteCols<K>,
    newIds: number[],
    db: TdbSqlite = this.db,
  ): void {
    const schema = sqliteTableRegistry[schemaName];
    const { column: parentColumnName, value: parentId } = parentColumn;

    const parentCol = this._resolveColumn<K>(
      schema,
      parentColumnName as TSqliteCols<K>,
    );
    const childCol = this._resolveColumn<K>(schema, childColumn);

    db.transaction((tx) => {
      const existing = tx
        .select({ childId: childCol })
        .from(schema)
        .where(eq(parentCol, parentId))
        .all();

      const existingIds = new Set(existing.map((row) => row.childId as number));
      const incomingIds = new Set(newIds);

      const toDeleteIds = [...existingIds.difference(incomingIds)];
      const toInsert = [...incomingIds.difference(existingIds)];

      if (toDeleteIds.length > 0) {
        tx.delete(schema)
          .where(and(eq(parentCol, parentId), inArray(childCol, toDeleteIds)))
          .run();
      }

      if (toInsert.length > 0) {
        tx.insert(schema as SQLiteTable)
          .values(
            toInsert.map((id) => ({
              [parentColumnName]: parentId,
              [childColumn]: id,
            })),
          )
          // Same duplicate-key guard as the Postgres twin.
          .onConflictDoNothing()
          .run();
      }
    });
  }

  public syncOneToMany<K extends TsqliteTableKey>(
    schemaName: K,
    parentColumn: TSingleColumnFilter<K>,
    data: (Partial<InferInsertModel<TsqliteTableRegistry[K]>> & {
      id?: string | number;
    })[],
    db?: TdbSqlite,
  ): (string | number)[] {
    const callbackSync = (tx: TdbSqlite) => {
      const schema = sqliteTableRegistry[schemaName];
      const schemaColumns = getTableColumns(schema);
      const parentCol = schemaColumns[
        parentColumn.column as string
      ] as SQLiteColumn;
      const idCol = schemaColumns.id as SQLiteColumn;

      const existing = tx
        .select({ id: idCol })
        .from(schema)
        .where(eq(parentCol, parentColumn.value))
        .all();

      const existingIds = new Set(
        existing.map((row) => row.id as string | number),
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
        this.update(
          schemaName,
          updateData as Partial<InferInsertModel<TsqliteTableRegistry[K]>>,
          { id } as TColumnFilter<K>,
          tx,
        );
      }

      let inserted: (string | number)[] = [];
      if (toInsert.length > 0) {
        const created = this.createMany(
          schemaName,
          toInsert.map(({ id: _id, ...insertData }) => ({
            [parentColumn.column]: parentColumn.value,
            ...insertData,
          })) as InferInsertModel<TsqliteTableRegistry[K]>[],
          tx,
        ) as { id: string | number | null }[];
        inserted = created.flatMap((row) => (row.id === null ? [] : [row.id]));
      }

      if (toDeleteIds.length > 0) {
        this.delete(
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
    };

    return db ? callbackSync(db) : this.db.transaction(callbackSync);
  }

  private _resolveColumn<K extends TsqliteTableKey>(
    schema: TsqliteTableRegistry[K],
    name: TSqliteCols<K>,
  ): SQLiteColumn {
    const col = getTableColumns(schema)[name] as SQLiteColumn | undefined;
    if (!col)
      throw new BadRequestException(
        `Column "${String(name)}" not found in ${getTableName(schema)}`,
      );
    return col;
  }
}
