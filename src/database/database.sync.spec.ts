import { describe, expect, it } from "vitest";

import { IDatabaseService } from "@/src/database/database.service";
import type { TDatabase } from "@/src/database/database.types";

interface Row {
  id?: string | number;
  [key: string]: unknown;
}
interface Call {
  method: string;
  schema?: string;
  db?: TDatabase;
  payload?: unknown;
}

function createFakeDb(initial: Record<string, Row[]>) {
  const tables = new Map(
    Object.entries(initial).map(([name, rows]) => [
      name,
      rows.map((row) => ({ ...row })),
    ]),
  );
  const calls: Call[] = [];
  const tx = { fakeTransaction: true } as unknown as TDatabase;
  let nextId = 100;

  const rowsOf = (schema: string): Row[] => tables.get(schema) ?? [];
  const matches = (row: Row, columns: Record<string, unknown>) =>
    Object.entries(columns).every(([column, value]) =>
      Array.isArray(value)
        ? value.includes(row[column])
        : row[column] === value,
    );

  const db = Object.assign(Object.create(IDatabaseService.prototype), {
    withTransaction: (fn: (client: TDatabase) => Promise<unknown>) => {
      calls.push({ method: "withTransaction", db: tx });
      return fn(tx);
    },
    findAllByColumn: (
      schemaName: string,
      options?: { filter?: Record<string, unknown> },
      client?: TDatabase,
    ) => {
      calls.push({
        method: "findAllByColumn",
        schema: schemaName,
        db: client,
        payload: options?.filter,
      });
      return Promise.resolve(
        rowsOf(schemaName).filter((row) => matches(row, options?.filter ?? {})),
      );
    },
    createMany: (
      schemaName: string,
      data: Record<string, unknown>[],
      client?: TDatabase,
      silent?: boolean,
    ) => {
      calls.push({
        method: "createMany",
        schema: schemaName,
        db: client,
        payload: { data, silent },
      });
      const created = data.map((row) => ({ id: String(nextId++), ...row }));
      tables.set(schemaName, [...rowsOf(schemaName), ...created]);
      return Promise.resolve(created);
    },
    update: (
      schemaName: string,
      data: Record<string, unknown>,
      columns: Record<string, unknown>,
      client?: TDatabase,
    ) => {
      calls.push({
        method: "update",
        schema: schemaName,
        db: client,
        payload: { data, columns },
      });
      const targets = rowsOf(schemaName).filter((row) => matches(row, columns));
      for (const row of targets) {
        Object.assign(row, data);
      }
      if (targets.length === 0) {
        throw new Error("NotFound");
      }
      return Promise.resolve(targets);
    },
    delete: (
      schemaName: string,
      columns: Record<string, unknown>,
      silent?: boolean,
      client?: TDatabase,
    ) => {
      calls.push({
        method: "delete",
        schema: schemaName,
        db: client,
        payload: { columns, silent },
      });
      tables.set(
        schemaName,
        rowsOf(schemaName).filter((row) => !matches(row, columns)),
      );
      return Promise.resolve();
    },
  }) as unknown as IDatabaseService;

  return { db, tables, calls, tx };
}

describe("IDatabaseService sync helpers", () => {
  it("diffs a junction table inside one transaction and leaves other parents alone", async () => {
    const { db, tables, calls, tx } = createFakeDb({
      work_skills: [
        { workId: 1, topicId: 1 },
        { workId: 1, topicId: 2 },
        { workId: 2, topicId: 3 },
      ],
    });

    await db.syncJunctionTable(
      "work_skills",
      { column: "workId", value: 1 },
      "topicId",
      [2, 4],
    );

    const rows = (tables.get("work_skills") ?? []).map(
      ({ workId, topicId }) => [workId, topicId],
    );
    expect(rows).toEqual([
      [1, 2],
      [2, 3],
      [1, 4],
    ]);
    expect(calls.map((call) => call.method)).toEqual([
      "withTransaction",
      "findAllByColumn",
      "delete",
      "createMany",
    ]);
    expect(calls.slice(1).every((call) => call.db === tx)).toBe(true);
    expect(calls.find((call) => call.method === "createMany")?.payload).toEqual(
      {
        data: [{ workId: 1, topicId: 4 }],
        silent: true,
      },
    );
  });

  it("skips writes when a junction table already matches", async () => {
    const { db, calls } = createFakeDb({
      work_skills: [{ workId: 1, topicId: 3 }],
    });

    await db.syncJunctionTable(
      "work_skills",
      { column: "workId", value: 1 },
      "topicId",
      [3],
    );

    expect(calls.map((call) => call.method)).toEqual([
      "withTransaction",
      "findAllByColumn",
    ]);
  });

  it("reuses a caller-supplied transaction instead of opening another", async () => {
    const { db, calls, tx } = createFakeDb({
      session_topics: [{ sessionId: "s1", topicId: 1 }],
    });
    const existing = {} as unknown as TDatabase;

    await db.syncJunctionTable(
      "session_topics",
      { column: "sessionId", value: "s1" },
      "topicId",
      [2],
      existing,
    );

    expect(calls.some((call) => call.method === "withTransaction")).toBe(false);
    expect(calls.every((call) => call.db === existing)).toBe(true);
    expect(existing).not.toBe(tx);
  });

  it("updates, inserts, deletes and returns ids aligned to input order", async () => {
    const { db, tables, calls, tx } = createFakeDb({
      work_experience: [
        { id: "1", profileId: "p", title: "A" },
        { id: "2", profileId: "p", title: "B" },
        { id: "3", profileId: "p", title: "orphan" },
        { id: "4", profileId: "other", title: "other" },
      ],
    });

    const ids = await db.syncOneToMany(
      "work_experience",
      { column: "profileId", value: "p" },
      [
        { id: "1", title: "A2" },
        { title: "C" },
        { id: "999", title: "D" },
        { id: "2", title: "B2" },
      ],
    );

    expect(ids).toEqual(["1", "100", "101", "2"]);
    expect(tables.get("work_experience")).toEqual([
      { id: "1", profileId: "p", title: "A2" },
      { id: "2", profileId: "p", title: "B2" },
      { id: "4", profileId: "other", title: "other" },
      { id: "100", profileId: "p", title: "C" },
      { id: "101", profileId: "p", title: "D" },
    ]);
    expect(calls.map((call) => call.method)).toEqual([
      "withTransaction",
      "findAllByColumn",
      "update",
      "update",
      "createMany",
      "delete",
    ]);
    expect(calls.slice(1).every((call) => call.db === tx)).toBe(true);
    expect(calls.find((call) => call.method === "delete")?.payload).toEqual({
      columns: { id: ["3"] },
      silent: true,
    });
  });

  it("reuses a caller-supplied transaction for one-to-many sync", async () => {
    const { db, calls } = createFakeDb({ work_experience: [] });
    const existing = {} as unknown as TDatabase;

    const ids = await db.syncOneToMany(
      "work_experience",
      { column: "profileId", value: "p" },
      [{ title: "A" }],
      existing,
    );

    expect(ids).toEqual(["100"]);
    expect(calls.some((call) => call.method === "withTransaction")).toBe(false);
    expect(calls.every((call) => call.db === existing)).toBe(true);
  });
});
