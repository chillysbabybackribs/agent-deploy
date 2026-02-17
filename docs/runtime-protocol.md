# Runtime Execution Protocol (v1)

Protocol version: `v1`

This document defines the cloud-to-runtime protocol for non-cloud execution targets (local/container). It is structural only and does not define daemon implementation details.

Authentication:
- Runtimes send `Authorization: Bearer <AUTH_TOKEN>` on all runtime protocol requests.

## Lifecycle

1. Register
- Runtime calls `POST /api/runtime/register` with machine/runtime metadata and capabilities.
- Cloud responds whether registration is accepted.

2. Poll `/jobs`
- Runtime polls `GET /api/runtime/jobs?runtimeId=...`.
- Cloud returns either a single `RuntimeJob` or `null` when no work is available.

3. Execute
- Runtime executes steps from `executionPlan.steps` in ascending `stepIdx` order.
- Runtime applies step semantics by `kind` (`trigger`, `condition`, `action`).

4. Report
- Runtime sends batched step reports to `POST /api/runtime/report`.
- Cloud acknowledges acceptance.

5. Heartbeat
- Runtime periodically calls `POST /api/runtime/heartbeat`.
- Cloud uses this for liveness tracking and timeout handling.

Local simulator behavior:
- The simulator never executes real capabilities.
- For every claimed step it reports `started`, then `succeeded` with `{"simulated": true}`.

## API Contracts

### `POST /api/runtime/register`
Request JSON (`RuntimeRegistrationRequest`):
```json
{
  "runtimeId": "rt_123",
  "machineId": "machine_abc",
  "version": "1.0.0",
  "capabilities": ["filesystem_read", "shell_exec"]
}
```

Response JSON (`RuntimeRegistrationResponse`):
```json
{
  "registered": true
}
```

Possible responses:
- `200`: valid payload, registration accepted.
- `400`: malformed JSON or invalid shape.

Validation requirements:
- `runtimeId`: non-empty string.
- `machineId`: non-empty string.
- `version`: non-empty string.
- `capabilities`: string array.

### `POST /api/runtime/heartbeat`
Request JSON (`RuntimeHeartbeatRequest`):
```json
{
  "runtimeId": "rt_123"
}
```

Response JSON:
```json
{
  "alive": true
}
```

Possible responses:
- `200`: heartbeat accepted.
- `400`: malformed JSON or missing `runtimeId`.

Validation requirements:
- `runtimeId`: non-empty string.

### `GET /api/runtime/jobs?runtimeId=...`
Query parameter:
- `runtimeId` (required)

Endpoint signature:
- `GET /api/runtime/jobs?runtimeId=<string> -> 200 RuntimeJob | null`

Response JSON (`RuntimeJob | null`):
```json
null
```
or
```json
{
  "runId": "run_123",
  "agentId": "agent_456",
  "executionPlan": {
    "steps": [
      {
        "stepIdx": 0,
        "kind": "trigger",
        "moduleType": "gmail_new",
        "input": {}
      }
    ]
  }
}
```

Possible responses:
- `200`: request accepted; returns job or `null`.
- `400`: missing/invalid `runtimeId`.

Validation requirements:
- `runtimeId`: non-empty string query parameter.

### `POST /api/runtime/report`
Request JSON (`RuntimeReportRequest`):
```json
{
  "runtimeId": "rt_123",
  "reports": [
    {
      "runId": "run_123",
      "stepIdx": 0,
      "status": "started"
    },
    {
      "runId": "run_123",
      "stepIdx": 0,
      "status": "succeeded",
      "output": { "events": 2 }
    }
  ]
}
```

Response JSON:
```json
{
  "accepted": true
}
```

Possible responses:
- `200`: report batch accepted.
- `400`: malformed JSON or invalid report payload.

Validation requirements:
- `runtimeId`: non-empty string.
- `reports`: array.
- `reports[*].runId`: non-empty string.
- `reports[*].stepIdx`: integer >= 0.
- `reports[*].status`: one of `started | succeeded | failed | skipped`.
- `reports[*].output`: optional object.
- `reports[*].error`: optional string.

Endpoint signature:
- `POST /api/runtime/report` body `RuntimeReportRequest` -> `200 { accepted: true }`

## Types

`ExecutionStep` example:
```json
{
  "stepIdx": 2,
  "kind": "action",
  "moduleType": "telegram_notify",
  "input": { "text": "hello" }
}
```

`StepReport` example:
```json
{
  "runId": "run_123",
  "stepIdx": 2,
  "status": "succeeded",
  "output": { "simulated": true }
}
```

## Cloud Orchestration

Cloud orchestration remains authoritative:
- Preflight runs in cloud before a job is offered to runtime.
- Job planning is produced by cloud and serialized as `executionPlan.steps`.
- Runtime responses are persisted by cloud into run/run-step storage.
- Lease ownership and run state transitions remain managed by cloud.

## Failure Modes

Heartbeat timeout:
- If heartbeats stop beyond timeout threshold, runtime is treated offline.
- Cloud may stop assigning new jobs to that runtime.

Step failure behavior:
- Runtime reports `failed` step status with error string.
- Cloud persists failure and applies existing run failure/continuation policy.

Run lease recovery:
- If runtime crashes after claim and before completion, cloud lease expiry allows reclaim/recovery.
- Recovered runs continue through existing lease-based semantics.
