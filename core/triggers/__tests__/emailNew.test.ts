import { emailNewTrigger } from "../emailNew";

describe("emailNew trigger", () => {
  it("should have type email_new", () => {
    expect(emailNewTrigger.type).toBe("email_new");
  });

  it("should require gmail_read capability", () => {
    expect(emailNewTrigger.requiredCapabilities).toEqual(["gmail_read"]);
  });

  it("should return mock events", async () => {
    const result = await emailNewTrigger.run(
      { folder: "INBOX" },
      { agentId: "a1", userId: "u1", runAt: new Date(), credentials: {} }
    );
    expect(result.events.length).toBeGreaterThan(0);
    expect(result.events[0].data).toHaveProperty("subject");
  });
});
