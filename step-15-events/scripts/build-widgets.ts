// Builds each widget into ONE self-contained HTML file in widgets/dist/. The AI app shows it in
// a sandbox that can't load anything from outside, so React and the styles go inside the file.
//
//   npm run build:widgets        (npm run dev, npm test and npm run deploy do it first)
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const WIDGETS = { "orders-table": "Orders", "sales-chart": "Sales", "order-form": "New order", "task-status": "Sales report" };

const widgetsDir = fileURLToPath(new URL("../widgets/", import.meta.url).href);
mkdirSync(`${widgetsDir}dist`, { recursive: true });

for (const [name, title] of Object.entries(WIDGETS)) {
	const result = await build({
		configFile: false, // not the Worker's vite.config.ts
		root: widgetsDir,
		logLevel: "warn",
		build: {
			write: false,
			rolldownOptions: { input: `${widgetsDir}${name}/main.tsx`, output: { format: "iife" } },
		},
	});
	const output = (Array.isArray(result) ? result : [result]).flatMap((part) => ("output" in part ? part.output : []));
	const js = output.map((file) => (file.type === "chunk" ? file.code : "")).join("");
	// Vite puts the CSS inside the script in this format. If a new version stops doing that, fail here.
	if (!js.includes("--color-text-primary")) throw new Error(`${name}: the build has no script or no styles`);

	const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${title}</title>
</head>
<body>
<div id="root"></div>
<script type="module">${js.replaceAll("</script", "<\\/script")}</script>
</body>
</html>
`;
	writeFileSync(`${widgetsDir}dist/${name}.html`, html);
	console.log(`widgets/dist/${name}.html  ${Math.round(html.length / 1024)} KB`);
}
