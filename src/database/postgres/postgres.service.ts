import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import {
  getTableName,
  is,
  sql,
  eq,
  InferSelectModel,
  InferInsertModel,
  getTableColumns,
  and,
  inArray,
  desc,
  asc,
  gte,
  lte,
} from "drizzle-orm";
import {
  AnyPgColumn,
  AnyPgTable,
  PgTable,
  PgUpdateSetSource,
} from "drizzle-orm/pg-core";
import { PostgresJsDatabase } from "drizzle-orm/postgres-js";

import {
  buildConditions,
  IDatabaseService,
} from "@/src/database/database.service";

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

export type TdbPostgres = PostgresJsDatabase<typeof schemas>;

const postgresTableRegistry = {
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
  [getTableName(schemas.feedback)]: schemas.feedback,
} as const;

type TdbQuery = TdbPostgres extends { query: infer Q } ? Q : never;
export type TpgWithRelations<K extends TpgTableKey> = K extends keyof TdbQuery
  ? TdbQuery[K] extends { findMany: (args?: infer A) => unknown }
    ? Exclude<A, undefined> extends { with?: infer W }
      ? W
      : never
    : never
  : never;

export type TpgTableRegistry = typeof postgresTableRegistry;
// `feedback` is Postgres-only (it has no SQLite twin), so keep it out of the shared IDatabaseService key union that assumes both drivers implement a table.
export type TpgTableKey = Exclude<keyof TpgTableRegistry, "feedback">;

type PgTableWithId = AnyPgTable & { id: AnyPgColumn };

export type TpgCols<K extends TpgTableKey> =
  keyof TpgTableRegistry[K]["_"]["columns"];

@Injectable()
// eslint-disable-next-line @darraghor/nestjs-typed/injectable-should-be-provided
export class PostgresService implements IDatabaseService {
  public constructor(
    @Inject(DATABASE_CONNECTION)
    private readonly db: TdbPostgres,
  ) {}

  public database(): TdbPostgres {
    return this.db;
  }

  public async dbPing(): Promise<void> {
    await this.db.execute(sql`SELECT 1`);
  }

  public async withTransaction<T>(
    fn: (tx: TdbPostgres) => Promise<T>,
  ): Promise<T> {
    return this.db.transaction(fn);
  }

  public async create<K extends TpgTableKey>(
    schemaName: K,
    data: InferInsertModel<TpgTableRegistry[K]>,
    db: TdbPostgres = this.db,
  ): Promise<InferSelectModel<TpgTableRegistry[K]>> {
    const schema = postgresTableRegistry[schemaName];
    const [result] = await db.insert(schema).values(data).returning();
    return result as InferSelectModel<TpgTableRegistry[K]>;
  }

  public async createMany<K extends TpgTableKey>(
    schemaName: K,
    data: InferInsertModel<TpgTableRegistry[K]>[],
    db: TdbPostgres = this.db,
    silent = false,
  ): Promise<InferSelectModel<TpgTableRegistry[K]>[]> {
    const schema = postgresTableRegistry[schemaName];
    const result = silent
      ? await db.insert(schema).values(data).onConflictDoNothing().returning()
      : await db.insert(schema).values(data).returning();
    return result as InferSelectModel<TpgTableRegistry[K]>[];
  }

  public async findAllByColumn<K extends TpgTableKey>(
    schemaName: K,
    options?: TFindAllByColumnOptions<K>,
    db: TdbPostgres = this.db,
  ): Promise<InferSelectModel<TpgTableRegistry[K]>[]> {
    const {
      filter: columns,
      sortBy,
      pagination,
      relation: relations,
      dateRanges,
    } = options ?? {};
    const schema = postgresTableRegistry[schemaName];

    const conditions = [
      ...(columns ? buildConditions(schema, columns) : []),
      ...(dateRanges ? this._buildDateRangeConditions(schema, dateRanges) : []),
    ];

    const orderBy = sortBy?.map((sort) => {
      const col = schema[sort.column as keyof typeof schema] as AnyPgColumn;
      return sort.order === "desc" ? desc(col) : asc(col);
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
      }) as Promise<InferSelectModel<TpgTableRegistry[K]>[]>;
    }

    const query = db
      .select()
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
      .from(schema as AnyPgTable)
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(...(orderBy ?? []));

    if (pagination) {
      query.limit(pagination.limit).offset(pagination.offset);
    }

    return (await query) as unknown as InferSelectModel<TpgTableRegistry[K]>[];
  }

  public async count<K extends TpgTableKey>(
    schemaName: K,
    columns?: TColumnFilter<K>,
    db: TdbPostgres = this.db,
  ): Promise<number> {
    const schema = postgresTableRegistry[schemaName];
    const conditions = columns ? buildConditions(schema, columns) : [];

    return db.$count(
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
      schema as AnyPgTable,
      conditions.length ? and(...conditions) : undefined,
    );
  }

  public async findById<K extends TpgTableKey>(
    schemaName: K,
    id: string | number,
    options?: TFindByIdOptions<K>,
  ): Promise<InferSelectModel<TpgTableRegistry[K]>> {
    const { filter, relation: relations } = options ?? {};
    const schema = postgresTableRegistry[schemaName] as PgTableWithId;
    const conditions = filter ? buildConditions(schema, filter) : [];

    const allConditions = [...conditions, eq(schema.id, id)];

    if (relations && Object.keys(relations).length > 0) {
      const result = await this.db.query[schemaName].findFirst({
        where: and(...allConditions),
        with: relations,
      });
      if (!result)
        throw new NotFoundException(`${getTableName(schema)} ${id} not found`);
      return result as InferSelectModel<TpgTableRegistry[K]>;
    }
    const result = await this.db
      .select()
      // Drizzle #4367: generic indexed table types fail TableLikeHasEmptySelection.
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
      .from(schema as PgTableWithId)
      .where(and(...[...conditions, eq(schema.id, id)]));

    if (result.length === 0) {
      throw new NotFoundException(`${getTableName(schema)} ${id} not found`);
    }

    return result[0] as InferSelectModel<TpgTableRegistry[K]>;
  }

  public async search<K extends TpgTableKey>(
    schemaName: K,
    columnNames: TpgCols<K>[],
    value: string,
    options?: TSearchOptions<K>,
  ): Promise<TSearchResult<K>> {
    if (!value.trim()) return { data: [], total: 0 };

    const { filter, pagination, sortBy } = options ?? {};
    const schema = postgresTableRegistry[schemaName];

    const cols = columnNames.map((colName) => {
      return this._resolveColumn(schema, colName);
    });

    const vectorExpr =
      cols.length === 1
        ? sql`to_tsvector('english', ${cols[0]}::text)`
        : sql`to_tsvector('english', ${sql.join(
            cols.map((c) => sql`coalesce(${c}::text, '')`),
            sql` || ' ' || `,
          )})`;

    const queryExpr = sql`plainto_tsquery('english', ${value})`;
    const rankExpr = sql`ts_rank(${vectorExpr}, ${queryExpr})`;

    const ftsWhere = sql`${vectorExpr} @@ ${queryExpr}`;

    const conditions = filter ? buildConditions(schema, filter) : [];

    const whereClause = conditions.length
      ? and(ftsWhere, ...conditions)
      : ftsWhere;

    const orderBy = sortBy?.length
      ? sortBy.map((sort) => {
          const column = schema[
            sort.column as keyof typeof schema
          ] as AnyPgColumn;
          return sort.order === "desc" ? desc(column) : asc(column);
        })
      : [sql`${rankExpr} DESC`];

    const baseQuery = this.db
      .select()
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
      .from(schema as AnyPgTable)
      .where(whereClause)
      .orderBy(...orderBy);

    if (pagination) {
      baseQuery.limit(pagination.limit).offset(pagination.offset);
    }

    const isFirstPage = !pagination || pagination.offset === 0;
    const [data, countResult] = await Promise.all([
      baseQuery,
      isFirstPage
        ? this.db
            .select({ count: sql<number>`count(*)::int` })
            .from(schema as AnyPgTable)
            .where(whereClause)
        : Promise.resolve(null),
    ]);

    return {
      data: data as InferSelectModel<TpgTableRegistry[K]>[],
      total: countResult ? countResult[0].count : undefined,
    };
  }

  public async update<K extends TpgTableKey>(
    schemaName: K,
    data: Partial<InferInsertModel<TpgTableRegistry[K]>>,
    columns: TColumnFilter<K>,
    db: TdbPostgres = this.db,
    silent = false,
  ): Promise<InferSelectModel<TpgTableRegistry[K]>[]> {
    const schema = postgresTableRegistry[schemaName] as TpgTableRegistry[K] &
      PgTableWithId;
    const conditions = buildConditions(schema, columns);

    const result = await db
      .update(schema)
      .set(data as PgUpdateSetSource<typeof schema>)
      .where(and(...conditions))
      .returning();

    if (result.length === 0) {
      if (silent) return [];
      throw new NotFoundException(`Could not update ${getTableName(schema)}`);
    }
    return result as InferSelectModel<TpgTableRegistry[K]>[];
  }

  public async delete<K extends TpgTableKey>(
    schemaName: K,
    columns: TColumnFilter<K>,
    silent = false,
    db: TdbPostgres = this.db,
  ): Promise<void> {
    const schema = postgresTableRegistry[schemaName];
    const conditions = buildConditions(schema, columns);

    const result = await db
      .delete(schema)
      .where(and(...conditions))
      .returning();

    if (result.length === 0 && !silent) {
      throw new NotFoundException(
        `Nothing to delete in ${getTableName(schema)}`,
      );
    }
  }

  public async dbClear(): Promise<void> {
    const allowedModes = ["development", "test", "local"];
    if (!allowedModes.includes(process.env.NODE_ENV ?? "")) {
      throw new BadRequestException("Cannot delete production data");
    }

    const tableNames = (Object.values(schemas) as unknown[])
      .filter((table): table is PgTable => is(table, PgTable))
      .map((table) => `"${getTableName(table)}"`)
      .join(", ");

    if (tableNames.length === 0) return;

    await this.db.execute(sql.raw(`TRUNCATE TABLE ${tableNames} CASCADE`));
  }

  public async syncJunctionTable<K extends TpgTableKey>(
    schemaName: K,
    parentColumn: TSingleColumnFilter<K>,
    childColumn: TpgCols<K>,
    newIds: number[],
    db?: TdbPostgres,
  ): Promise<void> {
    const callbackSync = async (tx: TdbPostgres) => {
      const schema = postgresTableRegistry[schemaName];
      const { column: parentColumnName, value: parentId } = parentColumn;

      const parentCol = this._resolveColumn<K>(
        schema,
        parentColumnName as TpgCols<K>,
      );

      const childCol = this._resolveColumn<K>(schema, childColumn);

      const existing = await tx
        .select({ childId: childCol })
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
        .from(schema as AnyPgTable)
        .where(eq(parentCol, parentId));

      const existingIds = new Set(existing.map((row) => row.childId as number));
      const incomingIds = new Set(newIds);

      const toDeleteIds = [...existingIds.difference(incomingIds)];
      const toInsert = [...incomingIds.difference(existingIds)];

      await Promise.all([
        toDeleteIds.length > 0
          ? tx
              .delete(schema)
              .where(
                and(eq(parentCol, parentId), inArray(childCol, toDeleteIds)),
              )
          : Promise.resolve(),
        toInsert.length > 0
          ? tx
              .insert(schema)
              .values(
                toInsert.map((id) => ({
                  [parentColumnName]: parentId,
                  [childColumn]: id,
                })) as InferInsertModel<TpgTableRegistry[K]>[],
              )
              // shortcut: two concurrent replacements can still union (both
              // read the old set); this only stops the duplicate-key failure.
              // Lock the parent row if exact replacement under concurrency matters.
              .onConflictDoNothing()
          : Promise.resolve(),
      ]);
    };
    await (db ? callbackSync(db) : this.db.transaction(callbackSync));
  }

  public async syncOneToMany<K extends TpgTableKey>(
    schemaName: K,
    parentColumn: TSingleColumnFilter<K>,
    data: (Partial<InferInsertModel<TpgTableRegistry[K]>> & {
      id?: string | number;
    })[],
    db?: TdbPostgres,
  ): Promise<(string | number)[]> {
    const callbackSync = async (tx: TdbPostgres) => {
      const schema = postgresTableRegistry[schemaName];
      const schemaColumns = getTableColumns(schema);
      const parentCol = schemaColumns[
        parentColumn.column as string
      ] as AnyPgColumn;
      const idCol = schemaColumns.id as AnyPgColumn;

      const existing = await tx
        .select({ id: idCol })
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
        .from(schema as AnyPgTable)
        .where(eq(parentCol, parentColumn.value));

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

      const [, created] = await Promise.all([
        Promise.all(
          toUpdate.map((item) => {
            const { id, ...updateData } = item;
            return this.update(
              schemaName,
              updateData as Partial<InferInsertModel<TpgTableRegistry[K]>>,
              { id } as TColumnFilter<K>,
              tx,
            );
          }),
        ),
        toInsert.length > 0
          ? this.createMany(
              schemaName,
              toInsert.map(({ id: _id, ...insertData }) => ({
                [parentColumn.column]: parentColumn.value,
                ...insertData,
              })) as InferInsertModel<TpgTableRegistry[K]>[],
              tx,
            )
          : Promise.resolve([]),
      ]);

      const inserted = (created as { id: string | number | null }[]).flatMap(
        (row) => (row.id === null ? [] : [row.id]),
      );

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
    };

    return db ? callbackSync(db) : this.db.transaction(callbackSync);
  }

  private _buildDateRangeConditions<K extends TpgTableKey>(
    schema: AnyPgTable,
    dateRanges: TDateRangeOption<K>[],
  ): ReturnType<typeof eq>[] {
    const schemaColumns = getTableColumns(schema);
    const conditions: ReturnType<typeof eq>[] = [];
    for (const { column, range } of dateRanges) {
      const col = schemaColumns[column as string] as AnyPgColumn | undefined;
      if (col) {
        if (range.from) conditions.push(gte(col, range.from));
        if (range.to) conditions.push(lte(col, range.to));
      }
    }
    return conditions;
  }

  private _resolveColumn<K extends TpgTableKey>(
    schema: TpgTableRegistry[K],
    name: TpgCols<K>,
  ): AnyPgColumn {
    const col = getTableColumns(schema)[name] as AnyPgColumn | undefined;
    if (!col)
      throw new BadRequestException(
        `Column "${String(name)}" not found in ${getTableName(schema)}`,
      );
    return col;
  }
}
