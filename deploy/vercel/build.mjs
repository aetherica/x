// Vercel build step: bundle the fetch handler into deploy/vercel/dist/handler.js, which the
// committed api/index.ts entry point imports.
//
// Vercel's Node.js builder transpiles api/ but does not resolve the `cloudflare:workers` import in
// the shared OAuth library. The Node runtime normally supplies that module through a loader
// (deploy/node/register.mjs); a Vercel function cannot pass loader flags, so the import is aliased to
// the same minimal shim while bundling. Everything else (pg included) is bundled.
import { mkdir, rm } from "node:fs/promises";
import { build } from "esbuild";

const outfile = "deploy/vercel/dist/handler.js";
await mkdir("deploy/vercel/dist", { recursive: true });
await rm(outfile, { force: true });
await rm(`${outfile}.map`, { force: true });

await build({
	entryPoints: ["deploy/vercel/entry.ts"],
	outfile,
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node24",
	sourcemap: true,
	logLevel: "info",
	alias: { "cloudflare:workers": "./deploy/node/cloudflare-workers-shim.mjs" },
	banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
});
