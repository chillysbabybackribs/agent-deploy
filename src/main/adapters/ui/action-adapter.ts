import type { OperationId, OperationResult } from "../../core/operations/types";
import type { ExecutionService } from "../../core/execution/execution-service";

export async function executeUiAction<TInput, TOutput>(
  executionService: ExecutionService,
  operationId: OperationId,
  input: TInput,
  source: string
): Promise<OperationResult<TOutput>> {
  return executionService.execute<TInput, TOutput>(operationId, input, {
    actor: "ui",
    source,
  });
}
