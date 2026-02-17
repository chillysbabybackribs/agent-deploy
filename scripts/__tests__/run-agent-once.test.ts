import { parseArgs, runAgentOnce } from "../run-agent-once";

describe("run-agent-once script", () => {
  it("parses template args", () => {
    const args = parseArgs([
      "node",
      "script",
      "--user-id=u1",
      "--template=bridge_smoke",
      "--bridge-mode=test",
      "--timeout-ms=10000",
    ]);

    expect(args.userId).toBe("u1");
    expect(args.templateId).toBe("bridge_smoke");
    expect(args.bridgeMode).toBe("test");
    expect(args.timeoutMs).toBe(10000);
  });

  it("runs local noop template in test bridge mode", async () => {
    const result = await runAgentOnce({
      userId: "u-test",
      templateId: "bridge_smoke",
      vars: {},
      timeoutMs: 10_000,
      pollMs: 100,
      maxRuntimeMs: 2_000,
      bridgeMode: "test",
    });

    expect(result.runtimeType).toBe("local");
    expect(result.status).toBe("completed");
    expect(result.createdFromTemplate).toBe(true);
    expect(result.error).toBeNull();
  });
});
