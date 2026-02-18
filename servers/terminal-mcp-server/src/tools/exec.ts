import { execFile } from "child_process";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const MAX_OUTPUT_BYTES = 50 * 1024; // 50KB

export function registerExecTool(server: McpServer): void {
  server.registerTool(
    "terminal_exec",
    {
      title: "Execute Terminal Command",
      description:
        "Execute a shell command and return stdout, stderr, and exit code. " +
        "Use for one-off commands. Output is truncated if it exceeds the limit.",
      inputSchema: {
        command: z.string().describe("Shell command to execute"),
        cwd: z
          .string()
          .optional()
          .describe("Working directory (default: user home)"),
        timeout_ms: z
          .number()
          .int()
          .min(1000)
          .max(300000)
          .default(30000)
          .describe("Timeout in milliseconds"),
        env: z
          .record(z.string())
          .optional()
          .describe("Additional environment variables"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ command, cwd, timeout_ms, env }) => {
      const startTime = Date.now();
      const workingDir = cwd || process.env.HOME || "/tmp";
      const mergedEnv = { ...process.env, ...(env || {}) };

      try {
        const result = await new Promise<{
          stdout: string;
          stderr: string;
          exitCode: number;
        }>((resolve) => {
          execFile(
            "/bin/bash",
            ["-c", command],
            {
              cwd: workingDir,
              env: mergedEnv,
              timeout: timeout_ms,
              maxBuffer: MAX_OUTPUT_BYTES,
              killSignal: "SIGKILL",
            },
            (error, stdout, stderr) => {
              if (error && (error as any).killed) {
                resolve({
                  stdout: String(stdout || ""),
                  stderr: `Command timed out after ${timeout_ms}ms and was killed.\n${stderr || ""}`,
                  exitCode: 137,
                });
              } else {
                resolve({
                  stdout: String(stdout || ""),
                  stderr: String(stderr || ""),
                  exitCode: error ? (error as any).status ?? 1 : 0,
                });
              }
            }
          );
        });

        const durationMs = Date.now() - startTime;
        const stdoutTruncated = result.stdout.length > MAX_OUTPUT_BYTES;
        const stderrTruncated = result.stderr.length > MAX_OUTPUT_BYTES;
        const truncated = stdoutTruncated || stderrTruncated;

        const output = JSON.stringify({
          stdout: result.stdout.slice(0, MAX_OUTPUT_BYTES),
          stderr: result.stderr.slice(0, MAX_OUTPUT_BYTES),
          exit_code: result.exitCode,
          truncated,
          duration_ms: durationMs,
        });

        return {
          content: [{ type: "text" as const, text: output }],
          isError: result.exitCode !== 0,
        };
      } catch (error: any) {
        const durationMs = Date.now() - startTime;
        const output = JSON.stringify({
          stdout: "",
          stderr: error.message || String(error),
          exit_code: 1,
          truncated: false,
          duration_ms: durationMs,
        });

        return {
          content: [{ type: "text" as const, text: output }],
          isError: true,
        };
      }
    }
  );
}
