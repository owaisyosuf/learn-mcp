// Used only by Better Auth's CLI (npm run auth:generate), which runs in Node and
// reads the plugins below to write the D1 schema. The Worker never imports this file.
// D1 is SQLite, so an empty in-memory SQLite database gives the same CREATE TABLEs.
import { DatabaseSync } from "node:sqlite";
import { createAuth } from "./src/auth.ts";

export const auth = createAuth({
	database: new DatabaseSync(":memory:"),
	baseURL: "http://localhost:5173",
	secret: "only-used-to-generate-the-schema",
});
