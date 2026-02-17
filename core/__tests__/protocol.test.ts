import {
  EXECUTION_PROTOCOL_VERSION,
  StepStatus,
  type RuntimeRegistrationRequest,
  type RuntimeReportRequest,
  type RuntimeJob,
} from "../executionProtocol";
jest.mock("../../lib/db", () => ({
  prisma: {
    $queryRawUnsafe: jest.fn(),
    $executeRawUnsafe: jest.fn(),
  },
}));
import {
  resetRuntimeBridgeTestState,
  seedLocalRunForTest,
} from "../../app/api/runtime/_testBridgeStore";
import { POST as registerPOST } from "../../app/api/runtime/register/route";
import { POST as heartbeatPOST } from "../../app/api/runtime/heartbeat/route";
import { GET as jobsGET } from "../../app/api/runtime/jobs/route";
import { POST as reportPOST } from "../../app/api/runtime/report/route";
import { RuntimeApiClient } from "../../local-runtime/client";

describe("execution protocol types", () => {
  it("uses deterministic version constant", () => {
    expect(EXECUTION_PROTOCOL_VERSION).toBe("v1");
  });

  it("serializes/deserializes RuntimeJob shape", () => {
    const job: RuntimeJob = {
      runId: "run-1",
      agentId: "agent-1",
      executionPlan: {
        steps: [
          { stepIdx: 0, kind: "trigger", moduleType: "gmail_new", input: {} },
          { stepIdx: 1, kind: "action", moduleType: "telegram_notify", input: { text: "hello" } },
        ],
      },
    };

    const roundTrip = JSON.parse(JSON.stringify(job)) as RuntimeJob;
    expect(roundTrip.runId).toBe("run-1");
    expect(roundTrip.executionPlan.steps).toHaveLength(2);
  });

  it("serializes/deserializes report payload with StepStatus", () => {
    const payload: RuntimeReportRequest = {
      runtimeId: "rt-1",
      reports: [{ runId: "run-1", stepIdx: 0, status: StepStatus.started }],
    };

    const roundTrip = JSON.parse(JSON.stringify(payload)) as RuntimeReportRequest;
    expect(roundTrip.reports[0].status).toBe("started");
  });
});

describe("runtime API contract stubs", () => {
  beforeEach(() => {
    process.env.RUNTIME_DEV_TOKEN = "test-token";
    process.env.RUNTIME_DEV_USER_ID = "user-1";
    resetRuntimeBridgeTestState(200);
  });

  it("register route returns 200 and registered=true for valid payload", async () => {
    const reqBody: RuntimeRegistrationRequest = {
      runtimeId: "rt-1",
      machineId: "machine-1",
      version: "1.0.0",
      capabilities: ["filesystem_read"],
    };

    const response = await registerPOST(
      new Request("http://localhost/api/runtime/register", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer test-token" },
        body: JSON.stringify(reqBody),
      })
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ registered: true });
  });

  it("heartbeat route returns 200 and alive=true for valid payload", async () => {
    await registerPOST(
      new Request("http://localhost/api/runtime/register", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer test-token" },
        body: JSON.stringify({
          runtimeId: "rt-1",
          machineId: "machine-1",
          version: "1.0.0",
          capabilities: [],
        }),
      })
    );
    const response = await heartbeatPOST(
      new Request("http://localhost/api/runtime/heartbeat", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer test-token" },
        body: JSON.stringify({ runtimeId: "rt-1" }),
      })
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ alive: true });
  });

  it("jobs route returns 200 and nullable RuntimeJob shape", async () => {
    await registerPOST(
      new Request("http://localhost/api/runtime/register", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer test-token" },
        body: JSON.stringify({
          runtimeId: "rt-1",
          machineId: "machine-1",
          version: "1.0.0",
          capabilities: [],
        }),
      })
    );

    const response = await jobsGET(
      new Request("http://localhost/api/runtime/jobs?runtimeId=rt-1", {
        headers: { authorization: "Bearer test-token" },
      })
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toBeNull();
  });

  it("report route returns 200 and accepted=true for valid payload", async () => {
    await registerPOST(
      new Request("http://localhost/api/runtime/register", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer test-token" },
        body: JSON.stringify({
          runtimeId: "rt-1",
          machineId: "machine-1",
          version: "1.0.0",
          capabilities: [],
        }),
      })
    );
    seedLocalRunForTest({ runId: "run-1", agentId: "agent-1", userId: "user-1", stepCount: 1 });
    await jobsGET(
      new Request("http://localhost/api/runtime/jobs?runtimeId=rt-1", {
        headers: { authorization: "Bearer test-token" },
      })
    );

    const response = await reportPOST(
      new Request("http://localhost/api/runtime/report", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer test-token" },
        body: JSON.stringify({
          runtimeId: "rt-1",
          reports: [{ runId: "run-1", stepIdx: 0, status: "succeeded" }],
        }),
      })
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ accepted: true });
  });
});

describe("runtime API malformed request edge cases", () => {
  beforeEach(() => {
    process.env.RUNTIME_DEV_TOKEN = "test-token";
    process.env.RUNTIME_DEV_USER_ID = "user-1";
    resetRuntimeBridgeTestState(200);
  });

  it("register route rejects malformed payload", async () => {
    const response = await registerPOST(
      new Request("http://localhost/api/runtime/register", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer test-token" },
        body: JSON.stringify({ runtimeId: "rt-1" }),
      })
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ registered: false });
  });

  it("jobs route rejects missing runtimeId", async () => {
    const response = await jobsGET(
      new Request("http://localhost/api/runtime/jobs", {
        headers: { authorization: "Bearer test-token" },
      })
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: "runtimeId required" });
  });

  it("report route rejects invalid step status", async () => {
    const response = await reportPOST(
      new Request("http://localhost/api/runtime/report", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer test-token" },
        body: JSON.stringify({
          runtimeId: "rt-1",
          reports: [{ runId: "run-1", stepIdx: 0, status: "bad_status" }],
        }),
      })
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ accepted: false });
  });
});

describe("simulator client response handling", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it("handles 200 responses", async () => {
    global.fetch = jest.fn().mockResolvedValue(
      new Response(JSON.stringify({ registered: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    ) as unknown as typeof fetch;

    const client = new RuntimeApiClient({
      baseUrl: "http://localhost:3000",
      authToken: "test-token",
      retries: 0,
    });

    const result = await client.register({
      runtimeId: "rt-1",
      machineId: "machine-1",
      version: "v1",
      capabilities: [],
    });

    expect(result).toEqual({ registered: true });
  });

  it("throws on 400 responses", async () => {
    global.fetch = jest.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: "bad request" }), {
        status: 400,
        statusText: "Bad Request",
        headers: { "content-type": "application/json" },
      })
    ) as unknown as typeof fetch;

    const client = new RuntimeApiClient({
      baseUrl: "http://localhost:3000",
      authToken: "test-token",
      retries: 0,
    });

    await expect(
      client.register({
        runtimeId: "rt-1",
        machineId: "machine-1",
        version: "v1",
        capabilities: [],
      })
    ).rejects.toThrow("HTTP 400");
  });
});
