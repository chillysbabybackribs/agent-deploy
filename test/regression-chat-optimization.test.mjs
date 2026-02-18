import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const opt = require("../dist/main/chat-optimization.js");

test("resolveOptimizationLevel defaults to moderate", () => {
  assert.equal(opt.resolveOptimizationLevel("what gpu do i have"), "moderate");
});

test("resolveOptimizationLevel supports env override", () => {
  assert.equal(opt.resolveOptimizationLevel("anything", "low"), "low");
  assert.equal(opt.resolveOptimizationLevel("anything", "high"), "high");
});

test("resolveOptimizationLevel supports prompt override token", () => {
  assert.equal(opt.resolveOptimizationLevel("check gpu #opt:high"), "high");
  assert.equal(opt.resolveOptimizationLevel("check gpu #opt:low"), "low");
});

test("buildOptimizationProfile tunes complexity and tool limits", () => {
  const low = opt.buildOptimizationProfile("low", "general", 4);
  assert.equal(low.effectiveComplexity, 3);
  assert.equal(low.preferredToolLimit, 2);
  assert.equal(low.boostParallelism, 0);

  const mod = opt.buildOptimizationProfile("moderate", "general", 4);
  assert.equal(mod.effectiveComplexity, 4);
  assert.equal(mod.preferredToolLimit, 3);
  assert.equal(mod.boostParallelism, 1);

  const highLocal = opt.buildOptimizationProfile("high", "local", 4);
  assert.equal(highLocal.effectiveComplexity, 5);
  assert.equal(highLocal.preferredToolLimit, 5);
  assert.equal(highLocal.includeBinariesInCapabilities, true);
  assert.equal(highLocal.boostParallelism, 2);
});
