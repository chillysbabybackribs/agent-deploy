import { expect } from "@jest/globals";

const JEST_DEBUG = process.env.JEST_DEBUG === "1";
const ALLOW_NETWORK = process.env.ALLOW_NETWORK === "1";

type ConsoleMethod = "log" | "warn" | "error";

interface LogEntry {
  method: ConsoleMethod;
  testName: string;
  args: unknown[];
}

const originalConsole = {
  log: console.log.bind(console),
  warn: console.warn.bind(console),
  error: console.error.bind(console),
};

const logsByTest = new Map<string, LogEntry[]>();

function currentTestName(): string {
  return expect.getState().currentTestName || "__unknown_test__";
}

function pushLog(method: ConsoleMethod, args: unknown[]): void {
  const key = currentTestName();
  const entries = logsByTest.get(key) ?? [];
  entries.push({ method, testName: key, args });
  logsByTest.set(key, entries);
}

function formatArgs(args: unknown[]): string {
  return args
    .map((arg) => {
      if (typeof arg === "string") return arg;
      try {
        return JSON.stringify(arg);
      } catch {
        return String(arg);
      }
    })
    .join(" ");
}

if (!JEST_DEBUG) {
  console.log = (...args: unknown[]) => {
    pushLog("log", args);
  };

  console.warn = (...args: unknown[]) => {
    pushLog("warn", args);
  };

  console.error = (...args: unknown[]) => {
    pushLog("error", args);
  };
}

if (!ALLOW_NETWORK) {
  const blockedFetch = async (..._args: unknown[]): Promise<never> => {
    throw new Error(
      "Outbound network blocked in Jest. Set ALLOW_NETWORK=1 for integration tests that need real fetch."
    );
  };

  // Allow tests to override with mocks per-test if needed.
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    writable: true,
    value: blockedFetch,
  });
}

afterEach(() => {
  if (JEST_DEBUG) return;

  const key = currentTestName();
  const entries = logsByTest.get(key) ?? [];

  // Best effort failure detection in jest-circus/expect state.
  const suppressedErrors = expect.getState().suppressedErrors ?? [];
  const failed = suppressedErrors.length > 0;

  if (failed && entries.length > 0) {
    originalConsole.error(`\n--- Captured logs for failed test: ${key} ---`);
    for (const entry of entries) {
      originalConsole.error(`[${entry.method}] ${formatArgs(entry.args)}`);
    }
    originalConsole.error("--- End captured logs ---\n");
  }

  logsByTest.delete(key);
});
