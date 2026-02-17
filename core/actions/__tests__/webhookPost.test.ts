import { webhookPostAction } from "../webhookPost";

describe("webhookPost action", () => {
  it("requires webhook_post capability", () => {
    expect(webhookPostAction.requiredCapabilities).toEqual(["webhook_post"]);
  });

  it("validates config schema", async () => {
    await expect(
      webhookPostAction.execute(
        { url: "http://127.0.0.1:8080/hook", method: "POST", body: { ok: true } },
        { id: "e1", data: {}, timestamp: new Date() },
        { agentId: "a1", userId: "u1", runAt: new Date(), credentials: {} }
      )
    ).resolves.toMatchObject({ success: true });

    await expect(
      webhookPostAction.execute(
        { url: "" },
        { id: "e1", data: {}, timestamp: new Date() },
        { agentId: "a1", userId: "u1", runAt: new Date(), credentials: {} }
      )
    ).rejects.toThrow();
  });
});
