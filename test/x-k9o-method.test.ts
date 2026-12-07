import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const spec = readFileSync(new URL("../openapi.yaml", import.meta.url), "utf8");

const METHODS = new Set(["get", "put", "post", "delete", "options", "head", "patch", "trace"]);
const FORBIDDEN = new Set([
  "then",
  "constructor",
  "prototype",
  "toString",
  "valueOf",
  "hasOwnProperty",
  "__proto__",
  "toJSON",
]);
const NAME = /^[a-z][A-Za-z0-9]*\.[a-z][A-Za-z0-9]*$/;

// Minimal line-based reader: every `<path>:` under `paths:` and every HTTP method key under it.
function operations(): { id: string; method: string | null }[] {
  const lines = spec.split("\n");
  const start = lines.findIndex((l) => l === "paths:");
  const ops: { id: string; method: string | null }[] = [];
  let path = "";
  let current: { id: string; method: string | null } | null = null;
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break;
    const p = /^  (\/\S*):\s*$/.exec(line);
    if (p) {
      path = p[1]!;
      continue;
    }
    const m = /^    ([a-z]+):\s*$/.exec(line);
    if (m && METHODS.has(m[1]!)) {
      current = { id: `${m[1]!.toUpperCase()} ${path}`, method: null };
      ops.push(current);
      continue;
    }
    const x = /^      x-k9o-method:\s*"([^"]*)"\s*$/.exec(line);
    if (x && current) current.method = x[1]!;
  }
  return ops;
}

describe("x-k9o-method", () => {
  const ops = operations();

  test("the reader finds every operation", () => {
    expect(ops.map((o) => o.id)).toEqual([
      "POST /install",
      "POST /uninstall",
      "POST /jira",
      "GET /sync/status",
      "POST /sync/backfill",
    ]);
  });

  test("every operation declares an x-k9o-method of the form group.verb", () => {
    for (const o of ops) {
      expect([o.id, o.method]).not.toEqual([o.id, null]);
      expect([o.id, NAME.test(o.method ?? "")]).toEqual([o.id, true]);
    }
  });

  test("no group or verb is a forbidden name", () => {
    for (const o of ops) {
      for (const part of (o.method ?? "").split(".")) expect([o.id, FORBIDDEN.has(part)]).toEqual([o.id, false]);
    }
  });

  test("no two operations share a name", () => {
    const names = ops.map((o) => o.method);
    expect(new Set(names).size).toBe(names.length);
  });
});
