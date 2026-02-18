import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const templates = require("../dist/main/workflow-templates.js");

test("local_diagnostics template builds script-first chain", () => {
  const res = templates.buildWorkflowTemplate("local_diagnostics", {});
  assert.equal(res.templateId, "local_diagnostics");
  assert.ok(Array.isArray(res.tasks));
  assert.equal(res.tasks[0].channel, "script");
  assert.equal(res.tasks[0].action, "command");
});

test("youtube_transcript template is removed", () => {
  assert.throws(
    () => templates.buildWorkflowTemplate("youtube_transcript", { url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" }),
    /unknown workflow template/i
  );
});

test("ui_component_extraction template builds browser workflow", () => {
  const res = templates.buildWorkflowTemplate("ui_component_extraction", {
    url: "https://example.com",
    selector: "main",
  });
  assert.equal(res.tasks[0].channel, "browser");
  assert.equal(res.tasks[0].action, "navigate");
  assert.equal(res.tasks[2].action, "evaluate");
});
