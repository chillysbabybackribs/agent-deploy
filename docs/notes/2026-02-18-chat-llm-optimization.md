# Chat + LLM Optimization Note (2026-02-18)

## What was optimized
- Added non-destructive conversation history trimming before each Anthropic API call.
- Added a lightweight token estimator using `chars / 4` budgeting.
- Set history send budget to `150,000` estimated tokens to leave context headroom.
- Added trim notice injection so the model knows older context was dropped.
- Added overflow safety net: on context-overflow 400 errors, apply nuclear trim and retry once.
- Reduced tool result payload cap from `8000` to `4000` chars.
- Increased max tool loop iterations from `40` to `160`.

## Key constants
- `MAX_HISTORY_TOKENS = 150_000`
- `CHARS_PER_TOKEN = 4`
- `MAX_TOOL_RESULT_CHARS = 4000`
- `MAX_TOOL_ITERATIONS = 160`
- `max_tokens = 16384` (Anthropic call)

## Primary file
- `src/main/mcp-host.ts`

## Why this exists
This prevents context-window hard failures (`... > 200,000 maximum`) during heavy tool-call turns while preserving normal behavior and recent context.
