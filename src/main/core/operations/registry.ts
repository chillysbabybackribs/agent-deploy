import type { OperationContext, OperationDefinition, OperationId, OperationResult } from "./types";
import { err } from "./types";

export class OperationRegistry {
  private readonly definitions = new Map<OperationId, OperationDefinition<any, any>>();

  register<TInput, TOutput>(definition: OperationDefinition<TInput, TOutput>): void {
    if (this.definitions.has(definition.id)) {
      throw new Error(`Operation already registered: ${definition.id}`);
    }
    this.definitions.set(definition.id, definition as OperationDefinition<any, any>);
  }

  list(): Array<{ id: OperationId; description: string }> {
    return Array.from(this.definitions.values()).map((def) => ({
      id: def.id,
      description: def.description,
    }));
  }

  async execute<TInput, TOutput>(
    id: OperationId,
    input: TInput,
    context: OperationContext
  ): Promise<OperationResult<TOutput>> {
    const definition = this.definitions.get(id);
    if (!definition) {
      return err("operation_not_found", `Operation not found: ${id}`);
    }
    return definition.execute(input, context) as Promise<OperationResult<TOutput>>;
  }
}
