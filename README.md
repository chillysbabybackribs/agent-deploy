This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/app/api-reference/cli/create-next-app).

## Getting Started

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

You can start editing the page by modifying `app/page.tsx`. The page auto-updates as you edit the file.

This project uses [`next/font`](https://nextjs.org/docs/app/building-your-application/optimizing/fonts) to automatically optimize and load [Geist](https://vercel.com/font), a new font family for Vercel.

## Learn More

To learn more about Next.js, take a look at the following resources:

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn) - an interactive Next.js tutorial.

You can check out [the Next.js GitHub repository](https://github.com/vercel/next.js) - your feedback and contributions are welcome!

## Deploy on Vercel

The easiest way to deploy your Next.js app is to use the [Vercel Platform](https://vercel.com/new?utm_medium=default-template&filter=next.js&utm_source=create-next-app&utm_campaign=create-next-app-readme) from the creators of Next.js.

Check out our [Next.js deployment documentation](https://nextjs.org/docs/app/building-your-application/deploying) for more details.

## Build Agents In Minutes

Templates now live in `agent-packs/core`, one file per template.

### 1) Add a template

Create a file like `agent-packs/core/my-template.ts` and export an `AgentTemplate` with:
- `varsSchema` (zod)
- `defaults`
- `render(vars) => config`

Then export it from `agent-packs/core/index.ts`.

### 2) Instantiate with vars

```bash
npm run agent:create-from-template -- \
  --user-id=dev-user-1 \
  --template=local_file_writer \
  --var=path=quickstart/output.txt \
  --var=contents='hello from vars'
```

Or JSON vars:

```bash
npm run agent:create-from-template -- \
  --user-id=dev-user-1 \
  --template=local_webhook_pinger \
  --vars='{"url":"http://127.0.0.1:8080/runtime-webhook","method":"POST","body":{"source":"readme"}}'
```

The command validates vars against template schema and prints resolved config JSON.

### 3) Run once immediately

From an existing agent:

```bash
npm run agent:run-once -- --user-id=dev-user-1 --agent-id=<agent-id>
```

From a template + vars:

```bash
npm run agent:run-once -- \
  --user-id=dev-user-1 \
  --template=local_webhook_pinger \
  --var=url=http://127.0.0.1:8080/runtime-webhook \
  --var=method=POST
```

## Runtime Bridge Live Validation

This runbook validates cloud control plane ↔ local runtime behavior (claiming, leases, crash recovery, duplicate report idempotency, tamper rejection).

### 1) Start API on 3011

```bash
PORT=3011 RUNTIME_DEV_TOKEN=test-token RUNTIME_DEV_USER_ID=user-local npm run dev
```

### 2) Seed one local run with 3 stub steps

```bash
npm run runtime:seed -- --user-id=user-local
```

### 3) Start simulators

Single simulator:

```bash
API_BASE_URL=http://localhost:3011 AUTH_TOKEN=test-token npm run runtime:sim -- --name=sim-1
```

Run 5 simulators in parallel (separate terminals):

```bash
API_BASE_URL=http://localhost:3011 AUTH_TOKEN=test-token npm run runtime:sim -- --name=sim-1
API_BASE_URL=http://localhost:3011 AUTH_TOKEN=test-token npm run runtime:sim -- --name=sim-2
API_BASE_URL=http://localhost:3011 AUTH_TOKEN=test-token npm run runtime:sim -- --name=sim-3
API_BASE_URL=http://localhost:3011 AUTH_TOKEN=test-token npm run runtime:sim -- --name=sim-4
API_BASE_URL=http://localhost:3011 AUTH_TOKEN=test-token npm run runtime:sim -- --name=sim-5
```

Single-command live validation (API already running):

```bash
API_BASE_URL=http://localhost:3011 npm run runtime:validate -- --user-id=dev-user-1
```

### 4) Fault injection examples

Crash before reporting step 1:

```bash
API_BASE_URL=http://localhost:3011 AUTH_TOKEN=test-token npm run runtime:sim -- --name=sim-crash --crash-before-report=1
```

Drop heartbeat after claim:

```bash
API_BASE_URL=http://localhost:3011 AUTH_TOKEN=test-token npm run runtime:sim -- --name=sim-drop-hb --drop-heartbeat-after-claim
```

Duplicate report:

```bash
API_BASE_URL=http://localhost:3011 AUTH_TOKEN=test-token npm run runtime:sim -- --name=sim-dup --duplicate-report
```

Tamper report:

```bash
API_BASE_URL=http://localhost:3011 AUTH_TOKEN=test-token npm run runtime:sim -- --name=sim-tamper --tamper-report
```

### Expected outcomes

- Under contention, exactly one simulator logs `claimed` for a given `runId` at a time.
- If heartbeat stops, lease expires and another simulator claims the run.
- Duplicate report submissions keep state consistent (no duplicate completion effects).
- Tamper attempts are rejected (4xx) and logged as `tamper_report`.
- Structured logs include `runtimeName`, `runId`, `leaseId`, `stepId`, `transition`, `idempotencyKey`.

### Bug indicators

- Two simulators claiming the same `runId` concurrently.
- Old lease owner still accepted after lease expiry.
- Duplicate reports changing terminal state multiple times.
- Tampered step reports accepted as valid transitions.

## Gmail E2E Validation

This runbook validates real Gmail end-to-end behavior for a dedicated test user:
- `gmail_new` trigger polling and cursor handling
- dedupe across replay polls (no duplicate actions)
- token refresh path
- transient Gmail API failure recovery
- lease-takeover recovery for cloud worker runs

### Prerequisites

1. A test user exists in your DB with a valid `gmail` OAuth credential row:
   - `accessToken`
   - `refreshToken`
   - `expiryDate`
   - `clientId`
   - `clientSecret`
2. API/DB env is configured (`DATABASE_URL` etc.).
3. Worker dependencies are installed.

**Bootstrap (dev-only)** — create the credential row from env vars:

```bash
GMAIL_CLIENT_ID=<your-client-id> \
GMAIL_CLIENT_SECRET=<your-client-secret> \
GMAIL_REFRESH_TOKEN=<your-refresh-token> \
npm run gmail:bootstrap -- --user-id=dev-user-1 --email=you@gmail.com
```

This inserts a gmail credential with `expiryDate=0` so the first real run forces a token refresh. It does not start any OAuth web flow — you must supply a valid refresh token obtained from the Google Cloud Console or an existing OAuth grant.

Set user id via arg or env:

```bash
export GMAIL_TEST_USER_ID=dev-user-1
```

### Run

```bash
npm run gmail:e2e -- --user-id=dev-user-1 --label=agent-deploy-e2e --count=3
```

Expected success output:

```text
[gmail-e2e] PASS trigger_count=3 action_count=3 duplicates=0
```
