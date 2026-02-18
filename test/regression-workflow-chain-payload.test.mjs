import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const templates = require("../dist/main/workflow-templates.js");

test("workflow chain payload: local_diagnostics preserves dependencies", () => {
  const built = templates.buildWorkflowTemplate("local_diagnostics", {});
  const chain = templates.toWorkflowChainInput(built, {
    continueOnError: true,
    maxParallel: 3,
  });

  assert.equal(chain.continueOnError, true);
  assert.equal(chain.maxParallel, 3);
  assert.ok(Array.isArray(chain.tasks));
  assert.equal(chain.tasks[0].id, "os_info");
  assert.equal(chain.tasks[0].channel, "script");
  assert.deepEqual(chain.tasks[0].dependsOn, []);
  for (const t of chain.tasks.slice(1)) {
    assert.ok(t.dependsOn.includes("os_info"));
  }
});

test("workflow chain payload: ui_component_extraction task order and dependsOn", () => {
  const built = templates.buildWorkflowTemplate("ui_component_extraction", {
    url: "https://example.com",
    selector: "main",
  });
  const chain = templates.toWorkflowChainInput(built, {
    continueOnError: false,
    maxParallel: 2,
  });

  assert.equal(chain.continueOnError, false);
  assert.equal(chain.maxParallel, 2);
  assert.equal(chain.tasks.length, 3);

  assert.deepEqual(chain.tasks.map((t) => t.id), ["open_page", "wait_target", "extract_components"]);
  assert.equal(chain.tasks[0].channel, "browser");
  assert.equal(chain.tasks[0].action, "navigate");
  assert.deepEqual(chain.tasks[0].dependsOn, []);

  assert.equal(chain.tasks[1].action, "wait_for_selector");
  assert.deepEqual(chain.tasks[1].dependsOn, ["open_page"]);

  assert.equal(chain.tasks[2].action, "evaluate");
  assert.deepEqual(chain.tasks[2].dependsOn, ["wait_target"]);
});

test("workflow chain payload: removed youtube template throws", () => {
  assert.throws(
    () =>
      templates.buildWorkflowTemplate("youtube_transcript", {
        url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      }),
    /unknown workflow template/i
  );
});
