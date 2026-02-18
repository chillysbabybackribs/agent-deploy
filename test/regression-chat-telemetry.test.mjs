import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const telemetry = require("../dist/main/chat-telemetry.js");

test("summarizeSlowPath detects model-dominant slow path", () => {
  const summary = telemetry.summarizeSlowPath(
    {
      modelLatencyMs: 18000,
      toolLatencyByName: {
        channel_execute: 4000,
        browser_google_search: 6000,
      },
    },
    12000
  );
  assert.equal(summary.slowModel, true);
  assert.equal(summary.slowTool, false);
  assert.equal(summary.dominant, "model");
});

test("summarizeSlowPath detects tool-dominant slow path", () => {
  const summary = telemetry.summarizeSlowPath(
    {
      modelLatencyMs: 5000,
      toolLatencyByName: {
        browser_google_search: 22000,
        channel_execute: 6000,
      },
    },
    12000
  );
  assert.equal(summary.slowModel, false);
  assert.equal(summary.slowTool, true);
  assert.equal(summary.dominant, "tool");
  assert.equal(summary.topSlowTools[0].name, "browser_google_search");
});

test("summarizeSlowPath returns none when below threshold", () => {
  const summary = telemetry.summarizeSlowPath(
    {
      modelLatencyMs: 3000,
      toolLatencyByName: {
        runtime_capabilities: 1200,
      },
    },
    12000
  );
  assert.equal(summary.slowModel, false);
  assert.equal(summary.slowTool, false);
  assert.equal(summary.dominant, "none");
});
