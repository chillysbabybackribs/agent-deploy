/**
 * Shared cleanup helper for Gmail E2E harness — deletes all run-related data
 * for an agent so the harness starts from a clean state.
 */

export interface CleanupDb {
  runStep: { deleteMany: (args: unknown) => Promise<unknown> };
  triggerEventLog: { deleteMany: (args: unknown) => Promise<unknown> };
  actionExecution: { deleteMany: (args: unknown) => Promise<unknown> };
  agentLog: { deleteMany: (args: unknown) => Promise<unknown> };
  run: { deleteMany: (args: unknown) => Promise<unknown> };
  agentState: { deleteMany: (args: unknown) => Promise<unknown> };
}

export async function cleanupAgentData(agentId: string, db: CleanupDb): Promise<void> {
  // Order matters: children before parents (FK constraints).
  await db.runStep.deleteMany({ where: { run: { agentId } } });
  await db.triggerEventLog.deleteMany({ where: { agentId } });
  await db.actionExecution.deleteMany({ where: { agentId } });
  await db.agentLog.deleteMany({ where: { agentId } });
  await db.run.deleteMany({ where: { agentId } });
  await db.agentState.deleteMany({ where: { agentId } });
}
