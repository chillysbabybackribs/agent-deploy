import type { OperationId } from "../../core/operations/types";

export interface PlannedChatOperation {
  operationId: OperationId;
  input: Record<string, unknown>;
}

export function planAgentChatCommand(text: string): PlannedChatOperation | null {
  const q = String(text ?? "").toLowerCase();

  if (/(start|run|launch|resume).*(that agent|agent|it)/.test(q)) {
    return { operationId: "agent.run", input: { target: "latest" } };
  }
  if (/(pause).*(that agent|run|agent|it)/.test(q)) {
    return { operationId: "agent.pause", input: { target: "latest-active" } };
  }
  if (/(cancel|stop|kill).*(that agent|run|agent|it)/.test(q)) {
    return { operationId: "agent.cancel", input: { target: "latest-active" } };
  }

  return null;
}
