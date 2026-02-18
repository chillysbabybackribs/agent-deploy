import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const routing = require("../dist/main/chat-routing.js");

test("classifyIntent identifies local diagnostics", () => {
  assert.equal(routing.classifyIntent("what gpu do i have"), "local");
  assert.equal(routing.classifyIntent("check system memory and cpu"), "local");
});

test("classifyIntent keeps research and account buckets", () => {
  assert.equal(routing.classifyIntent("research latest browser automation frameworks"), "research");
  assert.equal(routing.classifyIntent("open my gmail inbox"), "account");
});

test("preferred tools prioritize script for local intent", () => {
  const tools = routing.getPreferredToolsForIntent("local");
  assert.deepEqual(tools, ["channel_execute", "chain_execute", "runtime_capabilities"]);
});

test("local first-call web search is blocked", () => {
  const guard = routing.shouldBlockLocalFirstTool("local", false, "browser_google_search", {});
  assert.equal(guard.blocked, true);
  assert.match(String(guard.error ?? ""), /script execution before web search/i);
});

test("local first-call chain requires script channel", () => {
  const blocked = routing.shouldBlockLocalFirstTool("local", false, "chain_execute", {
    tasks: [{ id: "a", channel: "browser", action: "navigate", input: {} }],
  });
  assert.equal(blocked.blocked, true);

  const allowed = routing.shouldBlockLocalFirstTool("local", false, "chain_execute", {
    tasks: [{ id: "a", channel: "script", action: "command", input: { command: "uname -a" } }],
  });
  assert.equal(allowed.blocked, false);
});

test("install command provenance detection", () => {
  assert.equal(routing.requiresInstallCommandProvenance("apt-get install -y ffmpeg"), true);
  assert.equal(routing.requiresInstallCommandProvenance("brew install yt-dlp"), true);
  assert.equal(routing.requiresInstallCommandProvenance("lspci | grep -i vga"), false);
});

test("install command source requirement", () => {
  assert.equal(routing.hasInstallSource({}), false);
  assert.equal(routing.hasInstallSource({ source: "https://packages.ubuntu.com" }), true);
  assert.equal(routing.hasInstallSource({ sourceUrl: "https://brew.sh" }), true);
});
