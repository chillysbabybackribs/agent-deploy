import { getProfile, listHistory, getMessage } from "../client";

describe("Gmail client", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  describe("getProfile", () => {
    it("should return email and historyId", async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          emailAddress: "user@gmail.com",
          messagesTotal: 1000,
          threadsTotal: 500,
          historyId: "12345",
        }),
      }) as unknown as typeof fetch;

      const profile = await getProfile("access-token");
      expect(profile.emailAddress).toBe("user@gmail.com");
      expect(profile.historyId).toBe("12345");

      const call = (global.fetch as jest.Mock).mock.calls[0];
      expect(call[0]).toBe("https://gmail.googleapis.com/gmail/v1/users/me/profile");
      expect(call[1].headers.Authorization).toBe("Bearer access-token");
    });

    it("should throw on HTTP error", async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 401,
        text: async () => "Unauthorized",
      }) as unknown as typeof fetch;

      await expect(getProfile("bad-token")).rejects.toThrow("Gmail API error (401)");
    });
  });

  describe("listHistory", () => {
    it("should return history records and new historyId", async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          history: [
            {
              id: "100",
              messagesAdded: [{ message: { id: "msg-1", threadId: "t-1" } }],
            },
            {
              id: "101",
              messagesAdded: [{ message: { id: "msg-2", threadId: "t-2" } }],
            },
          ],
          historyId: "102",
        }),
      }) as unknown as typeof fetch;

      const result = await listHistory("access-token", "99");
      expect(result.messageIds).toEqual(["msg-1", "msg-2"]);
      expect(result.historyId).toBe("102");
    });

    it("should handle empty history (no changes)", async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          historyId: "99",
        }),
      }) as unknown as typeof fetch;

      const result = await listHistory("access-token", "99");
      expect(result.messageIds).toEqual([]);
      expect(result.historyId).toBe("99");
    });

    it("should handle pagination", async () => {
      global.fetch = jest.fn()
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            history: [
              { id: "100", messagesAdded: [{ message: { id: "msg-1", threadId: "t-1" } }] },
            ],
            nextPageToken: "page2",
            historyId: "102",
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            history: [
              { id: "101", messagesAdded: [{ message: { id: "msg-2", threadId: "t-2" } }] },
            ],
            historyId: "102",
          }),
        }) as unknown as typeof fetch;

      const result = await listHistory("access-token", "99");
      expect(result.messageIds).toEqual(["msg-1", "msg-2"]);
      expect((global.fetch as jest.Mock).mock.calls).toHaveLength(2);
      const secondUrl = (global.fetch as jest.Mock).mock.calls[1][0];
      expect(secondUrl).toContain("pageToken=page2");
    });

    it("should deduplicate message IDs across pages", async () => {
      global.fetch = jest.fn()
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            history: [
              { id: "100", messagesAdded: [{ message: { id: "msg-1", threadId: "t-1" } }] },
            ],
            nextPageToken: "page2",
            historyId: "102",
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            history: [
              { id: "101", messagesAdded: [{ message: { id: "msg-1", threadId: "t-1" } }] },
            ],
            historyId: "102",
          }),
        }) as unknown as typeof fetch;

      const result = await listHistory("access-token", "99");
      expect(result.messageIds).toEqual(["msg-1"]);
    });

    it("should handle 404 (historyId expired) by returning empty with no historyId change", async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 404,
        text: async () => '{"error":{"code":404,"message":"notFound"}}',
      }) as unknown as typeof fetch;

      const result = await listHistory("access-token", "old-id");
      expect(result.messageIds).toEqual([]);
      expect(result.historyId).toBeNull();
      expect(result.historyExpired).toBe(true);
    });

    it("should throw on other HTTP errors", async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 500,
        text: async () => "Internal Server Error",
      }) as unknown as typeof fetch;

      await expect(listHistory("access-token", "99")).rejects.toThrow(
        "Gmail API error (500)"
      );
    });
  });

  describe("getMessage", () => {
    it("should return message metadata", async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          id: "msg-1",
          threadId: "t-1",
          labelIds: ["INBOX", "UNREAD"],
          snippet: "Hey there...",
          internalDate: "1700000000000",
          payload: {
            headers: [
              { name: "From", value: "alice@example.com" },
              { name: "Subject", value: "Hello World" },
              { name: "To", value: "me@gmail.com" },
              { name: "Date", value: "Wed, 15 Nov 2023 00:00:00 +0000" },
            ],
          },
        }),
      }) as unknown as typeof fetch;

      const msg = await getMessage("access-token", "msg-1");
      expect(msg.id).toBe("msg-1");
      expect(msg.threadId).toBe("t-1");
      expect(msg.from).toBe("alice@example.com");
      expect(msg.subject).toBe("Hello World");
      expect(msg.snippet).toBe("Hey there...");
      expect(msg.labels).toEqual(["INBOX", "UNREAD"]);
      expect(msg.internalDate).toBe("1700000000000");

      const url = (global.fetch as jest.Mock).mock.calls[0][0];
      expect(url).toContain("format=metadata");
    });

    it("should handle missing headers gracefully", async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          id: "msg-2",
          threadId: "t-2",
          labelIds: [],
          snippet: "",
          internalDate: "1700000000000",
          payload: { headers: [] },
        }),
      }) as unknown as typeof fetch;

      const msg = await getMessage("access-token", "msg-2");
      expect(msg.from).toBe("");
      expect(msg.subject).toBe("");
    });
  });
});
