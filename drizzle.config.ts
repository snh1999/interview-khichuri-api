import { defineConfig } from "drizzle-kit";

// The same strict check the app uses: "false" must not select the SQLite
// dialect and generate the wrong migrations.
const isApplicationMode = process.env.IS_APP_MODE === "true";
const dirPath = isApplicationMode ? "sqlite" : "postgres";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error("Missing database url from .env");
}

export default defineConfig({
  schema: `./src/database/${dirPath}/schemas`,
  out: `./src/database/${dirPath}/migrations`,
  dialect: isApplicationMode ? "sqlite" : "postgresql",
  dbCredentials: {
    url: databaseUrl,
  },
});
