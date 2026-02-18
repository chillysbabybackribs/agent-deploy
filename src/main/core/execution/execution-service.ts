import { OperationRegistry } from "../operations/registry";
import type { OperationContext, OperationId, OperationResult } from "../operations/types";

interface ExecutionServiceOptions {
  registry: OperationRegistry;
  now?: () => number;
}

interface ExecuteOptions {
  actor: OperationContext["actor"];
  source: string;
}

export class ExecutionService {
  private readonly registry: OperationRegistry;
  private readonly now: () => number;

  constructor(options: ExecutionServiceOptions) {
    this.registry = options.registry;
    this.now = options.now ?? (() => Date.now());
  }

  listOperations(): Array<{ id: OperationId; description: string }> {
    return this.registry.list();
  }

  async execute<TInput, TOutput>(
    id: OperationId,
    input: TInput,
    opts: ExecuteOptions
  ): Promise<OperationResult<TOutput>> {
    const context: OperationContext = {
      requestId: `${id}-${this.now()}-${Math.random().toString(36).slice(2, 8)}`,
      actor: opts.actor,
      source: opts.source,
      now: this.now(),
    };
    return this.registry.execute<TInput, TOutput>(id, input, context);
  }
}
