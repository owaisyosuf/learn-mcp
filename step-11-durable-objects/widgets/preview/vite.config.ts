import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

// A page on your own computer that plays the AI app (`npm run preview:widgets`). It is never
// deployed, and it uses made-up data: no sign-in, no database.
export default defineConfig({
	root: fileURLToPath(new URL(".", import.meta.url).href),
	server: { port: 5199, strictPort: true, fs: { allow: [fileURLToPath(new URL("../..", import.meta.url).href)] } },
});
