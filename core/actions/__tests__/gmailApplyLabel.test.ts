jest.mock("../../../lib/gmail/client", () => ({
  ensureLabel: jest.fn(async () => ({ id: "Label_1", name: "agent-deploy-e2e" })),
  applyLabelToMessage: jest.fn(async () => {}),
}));

jest.mock("../../../lib/gmail/credential", () => ({
  gmailCredentialSchema: {
    safeParse: jest.fn(() => ({
      success: true,
      data: {
        accessToken: "token",
        refreshToken: "refresh",
        expiryDate: Date.now() + 3600_000,
        clientId: "id",
        clientSecret: "secret",
      },
    })),
  },
  isTokenExpired: jest.fn(() => false),
  refreshAccessToken: jest.fn(),
}));

import { gmailApplyLabelAction } from "../gmailApplyLabel";

describe("gmailApplyLabel action", () => {
  it("requires gmail_write capability", () => {
    expect(gmailApplyLabelAction.requiredCapabilities).toEqual(["gmail_write"]);
  });

  it("validates input and executes", async () => {
    await expect(
      gmailApplyLabelAction.execute(
        { labelName: "agent-deploy-e2e" },
        { id: "e1", data: { messageId: "msg-1" }, timestamp: new Date() },
        { agentId: "a1", userId: "u1", runAt: new Date(), credentials: {} }
      )
    ).resolves.toMatchObject({ success: true });
  });

  it("fails on missing labelName", async () => {
    await expect(
      gmailApplyLabelAction.execute(
        {},
        { id: "e1", data: { messageId: "msg-1" }, timestamp: new Date() },
        { agentId: "a1", userId: "u1", runAt: new Date(), credentials: {} }
      )
    ).rejects.toThrow("labelName");
  });
});
