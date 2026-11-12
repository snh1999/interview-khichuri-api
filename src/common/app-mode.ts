/**
 * App mode (the desktop app) is on only when the env var is exactly "true".
 * A truthiness check would read "false" and "0" as on, which disables the
 * crawler and swaps Postgres for SQLite on a web deployment.
 */
export const isAppMode = (): boolean => process.env.IS_APP_MODE === "true";
