import { faker } from "@faker-js/faker/locale/en";
import type supertest from "supertest";

import type { TIndustry, TRole, TTopics } from "@/src/database/database.types";

// faker.word.noun() draws from a small list and can repeat inside one test,
// which trips the unique-name constraint on these lookups.
const uniqueName = () => `${faker.word.noun()} ${faker.string.alphanumeric(8)}`;

export const createTestRole = async (
  httpServer: ReturnType<typeof supertest>,
  cookie: string,
): Promise<TRole> => {
  const req = httpServer.post("/lookups/roles");
  if (cookie) req.set("Cookie", cookie);
  const { body } = await req.send({ name: uniqueName() }).expect(201);
  return body.data as TRole;
};

export const createTestTopic = async (
  httpServer: ReturnType<typeof supertest>,
  cookie: string,
): Promise<TTopics> => {
  const req = httpServer.post("/lookups/topics");
  if (cookie) req.set("Cookie", cookie);
  const { body } = await req.send({ name: uniqueName() }).expect(201);

  return body.data as TTopics;
};

export const createTestIndustry = async (
  httpServer: ReturnType<typeof supertest>,
  cookie: string,
): Promise<TIndustry> => {
  const req = httpServer.post("/lookups/industries");
  if (cookie) req.set("Cookie", cookie);
  const { body } = await req.send({ name: uniqueName() }).expect(201);

  return body.data as TIndustry;
};
