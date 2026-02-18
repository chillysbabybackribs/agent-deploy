import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const routing = require("../dist/main/chat-routing.js");
const templates = require("../dist/main/workflow-templates.js");

test("prompt sequencing: local GPU prompt is script-first and blocks browser-first", () => {
  const prompt = "what gpu do i have";
  const intent = routing.classifyIntent(prompt);
  assert.equal(intent, "local");

  const preferred = routing.getPreferredToolsForIntent(intent);
  assert.equal(preferred[0], "channel_execute");
  assert.equal(preferred[1], "chain_execute");

  const blockedSearch = routing.shouldBlockLocalFirstTool(
    intent,
    false,
    "browser_google_search",
    {}
  );
  assert.equal(blockedSearch.blocked, true);

  const allowedScript = routing.shouldBlockLocalFirstTool(
    intent,
    false,
    "channel_execute",
    { channel: "script", action: "command", input: { command: "lspci | grep -i vga" } }
  );
  assert.equal(allowedScript.blocked, false);
});

test("prompt sequencing: youtube transcript template is unavailable", () => {
  assert.throws(
    () => templates.buildWorkflowTemplate("youtube_transcript", { url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" }),
    /unknown workflow template/i
  );
});

test("prompt sequencing: UI extraction workflow is browser navigate -> wait -> evaluate", () => {
  const built = templates.buildWorkflowTemplate("ui_component_extraction", {
    url: "https://example.com",
    selector: "main",
  });
  assert.equal(built.tasks.length, 3);
  assert.equal(built.tasks[0].channel, "browser");
  assert.equal(built.tasks[0].action, "navigate");
  assert.equal(built.tasks[1].action, "wait_for_selector");
  assert.equal(built.tasks[2].action, "evaluate");
  assert.deepEqual(built.tasks[2].dependsOn, ["wait_target"]);
});

test("prompt sequencing: local diagnostics template starts from OS baseline then dependent checks", () => {
  const built = templates.buildWorkflowTemplate("local_diagnostics", {});
  assert.ok(built.tasks.length >= 2);
  assert.equal(built.tasks[0].id, "os_info");
  assert.equal(built.tasks[0].channel, "script");
  assert.equal(built.tasks[0].action, "command");
  for (const task of built.tasks.slice(1)) {
    assert.ok(Array.isArray(task.dependsOn));
    assert.ok(task.dependsOn.includes("os_info"));
  }
});
