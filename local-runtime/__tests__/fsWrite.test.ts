import { promises as fs } from "node:fs";
import path from "node:path";
import { getRuntimeSandboxRoot, writeFileInRuntimeSandbox } from "../fsWrite";

describe("writeFileInRuntimeSandbox", () => {
  const userId = "jest-fs-user";
  const sandboxRoot = getRuntimeSandboxRoot(userId);

  beforeEach(async () => {
    await fs.rm(sandboxRoot, { recursive: true, force: true });
  });

  afterAll(async () => {
    await fs.rm(sandboxRoot, { recursive: true, force: true });
  });

  it("blocks path traversal", async () => {
    await expect(
      writeFileInRuntimeSandbox(userId, {
        path: "../escape.txt",
        contents: "x",
      })
    ).rejects.toThrow("traversal");
  });

  it("writes inside sandbox and returns metadata", async () => {
    const result = await writeFileInRuntimeSandbox(userId, {
      path: "nested/output.txt",
      contents: "hello sandbox",
    });

    expect(result.wrote).toBe(true);
    expect(result.bytes).toBe(Buffer.byteLength("hello sandbox", "utf8"));
    expect(result.fullPath).toBe(path.resolve(sandboxRoot, "nested/output.txt"));

    const stored = await fs.readFile(result.fullPath, "utf8");
    expect(stored).toBe("hello sandbox");
  });
});
