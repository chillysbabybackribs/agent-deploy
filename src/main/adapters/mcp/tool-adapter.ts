import type { OperationId } from "../../core/operations/types";

export interface MappedMcpTool {
  operationId: OperationId;
  input: Record<string, unknown>;
}

export function mapMcpToolToOperation(
  toolName: string,
  input: Record<string, unknown>
): MappedMcpTool | null {
  if (toolName === "browser_research") {
    return {
      operationId: "browser.research",
      input: {
        query: String(input.query ?? ""),
        maxResults: input.maxResults,
      },
    };
  }
  return null;
}
