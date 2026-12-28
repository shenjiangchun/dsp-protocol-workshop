import assert from "node:assert/strict";
import test from "node:test";
import { VERSION } from "../src/index.ts";

test("package loads", () => {
  assert.match(VERSION, /^\d+\.\d+\.\d+$/);
});
