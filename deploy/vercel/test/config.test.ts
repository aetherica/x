import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const config = JSON.parse(await readFile(new URL("../../../vercel.json", import.meta.url), "utf8"));

test("vercel.json uses the Node function schema and preserves the request path", () => {
	const fn = config.functions["api/*.ts"];
	assert.equal(typeof fn.includeFiles, "string");
	assert.match(fn.includeFiles, /public/);
	assert.match(fn.includeFiles, /migrations\/accounts/);
	assert.equal(config.routes.length, 1);
	assert.equal(config.routes[0].dest, "/api/index");
	assert.deepEqual(config.routes[0].transforms, [
		{ type: "request.path", op: "set", args: "/$1" },
	]);
	assert.equal(config.rewrites, undefined);
});
