import { fsWriteAction } from "../fsWrite";

describe("fsWrite action", () => {
  it("requires fs_write capability", () => {
    expect(fsWriteAction.requiredCapabilities).toEqual(["fs_write"]);
  });

  it("validates config schema", async () => {
    await expect(
      fsWriteAction.execute(
        { path: "x.txt", contents: "hello" },
        { id: "e1", data: {}, timestamp: new Date() },
        { agentId: "a1", userId: "u1", runAt: new Date(), credentials: {} }
      )
    ).resolves.toMatchObject({ success: true });

    await expect(
      fsWriteAction.execute(
        { path: "", contents: "hello" },
        { id: "e1", data: {}, timestamp: new Date() },
        { agentId: "a1", userId: "u1", runAt: new Date(), credentials: {} }
      )
    ).rejects.toThrow();
  });
});
