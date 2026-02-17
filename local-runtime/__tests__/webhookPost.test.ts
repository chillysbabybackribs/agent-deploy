import { executeWebhookPost } from "../webhookPost";

describe("executeWebhookPost", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it("allows localhost and 127.0.0.1 URLs", async () => {
    const mockFetch = jest.fn().mockResolvedValue({
      status: 200,
      ok: true,
      text: async () => "ok",
    });
    global.fetch = mockFetch as unknown as typeof fetch;

    await executeWebhookPost({ url: "http://localhost:18080/hook", body: { a: 1 } });
    await executeWebhookPost({ url: "http://127.0.0.1:18081/hook", body: { b: 2 } });

    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("denies non-localhost host, https, and missing port", async () => {
    await expect(
      executeWebhookPost({ url: "http://example.com:8080/hook", body: {} })
    ).rejects.toThrow("localhost");
    await expect(
      executeWebhookPost({ url: "https://127.0.0.1:8080/hook", body: {} })
    ).rejects.toThrow("http");
    await expect(
      executeWebhookPost({ url: "http://127.0.0.1/hook", body: {} })
    ).rejects.toThrow("port");
  });

  it("enforces payload size cap <= 64KB", async () => {
    const tooLarge = "x".repeat(70 * 1024);
    await expect(
      executeWebhookPost({
        url: "http://127.0.0.1:18080/hook",
        body: { payload: tooLarge },
      })
    ).rejects.toThrow("64KB");
  });

  it("times out deterministically at 5s", async () => {
    jest.useFakeTimers();
    try {
      global.fetch = jest.fn().mockImplementation((_url, init) => {
        const signal = init?.signal as AbortSignal | undefined;
        return new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            const err = new Error("aborted");
            (err as Error & { name: string }).name = "AbortError";
            reject(err);
          });
        });
      }) as unknown as typeof fetch;

      const pending = executeWebhookPost({ url: "http://127.0.0.1:18080/hook", body: { x: 1 } });
      const assertion = expect(pending).rejects.toThrow("timed out");
      await jest.advanceTimersByTimeAsync(5_100);
      await assertion;
    } finally {
      jest.useRealTimers();
    }
  });
});
