import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { chunkCode, isEligibleCodePath } from "../lib/codebase/files";
import { isWithin, validateVector } from "../lib/codebase/scanner";

test("only supported paths outside hidden, generated and secret locations are indexed", () => {
  for (const path of ["src/orders.ts", "api/handler.py", "docs/guide.md"]) assert.equal(isEligibleCodePath(path), true, path);
  for (const path of [
    "../secret.ts", "src/.env", ".git/config.json", "node_modules/pkg/index.js",
    "src/credentials.json", "dist/app.js", "src/data.png", "src/app.min.js", "package-lock.json",
  ]) assert.equal(isEligibleCodePath(path), false, path);
});

test("chunks preserve line numbers and split long lines without losing content", () => {
  const longLine = "x".repeat(5000);
  const chunks = chunkCode("orders", "src/app.ts", `first\n${longLine}\nlast`);
  assert.deepEqual(chunks.map(({ startLine, endLine }) => [startLine, endLine]), [[1, 1], [2, 2], [2, 2], [2, 2], [3, 3]]);
  assert.equal(chunks.slice(1, 4).map((chunk) => chunk.content).join(""), longLine);
  assert.equal(chunks[0].content, "first");
  assert.equal(chunks[4].content, "last");
});

test("empty content produces no searchable chunks", () => {
  assert.deepEqual(chunkCode("app", "empty.ts", "\n  \n"), []);
});

test("invalid or zero embeddings are rejected instead of indexed", () => {
  assert.equal(validateVector([0.5, 1], 2), "[0.5,1]");
  assert.throws(() => validateVector([0, 0], 2), /invalid vector/);
  assert.throws(() => validateVector([1], 2), /invalid vector/);
  assert.throws(() => validateVector([1, Number.NaN], 2), /invalid vector/);
});

test("network share access cannot escape an allowed root or use a sibling prefix", () => {
  const root = path.resolve("allowed-share");
  assert.equal(isWithin(root, root), true);
  assert.equal(isWithin(root, path.join(root, "project")), true);
  assert.equal(isWithin(root, `${root}-other`), false);
  assert.equal(isWithin(root, path.resolve(root, "..")), false);
});
