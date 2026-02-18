import type { OperationId } from "../../core/operations/types";

export interface PlannedChatOperation {
  operationId: OperationId;
  input: Record<string, unknown>;
}

function startsWithAgentCommand(text: string): boolean {
  const normalized = text.trim().toLowerCase();
  return normalized.startsWith("/agent ") || normalized.startsWith("agent:");
}

export function planAgentChatCommand(text: string): PlannedChatOperation | null {
  const raw = String(text ?? "");
  const q = raw.toLowerCase();

  // Safety gate: never infer agent control from regular conversation.
  // Agent control is only enabled for explicit agent commands.
  if (!startsWithAgentCommand(raw)) {
    return null;
  }

  if (/(start|run|launch|resume).*(that agent|agent|it|latest)/.test(q)) {
    return { operationId: "agent.run", input: { target: "latest" } };
  }
  if (/(pause).*(that agent|run|agent|it|latest)/.test(q)) {
    return { operationId: "agent.pause", input: { target: "latest-active" } };
  }
  if (/(cancel|stop|kill).*(that agent|run|agent|it|latest)/.test(q)) {
    return { operationId: "agent.cancel", input: { target: "latest-active" } };
  }

  return null;
}
