/**
 * The tools an agent session may call, and their definitions for the model.
 */
import type { ToolDef } from '../llm/types.js';
import { schemaToJsonSchema } from '../skills/runner.js';
import type { AgentTool } from './types.js';

const NAME = /^[a-z][a-z0-9_]{0,63}$/u;

export class ToolRegistry {
  private readonly tools = new Map<string, AgentTool>();

  /**
   * Add a tool. Names are unique, snake_case, and at most 64 characters (the
   * providers' limit).
   */
  register<I, O>(tool: AgentTool<I, O>): this {
    if (!NAME.test(tool.name)) {
      throw new Error(`Invalid tool name "${tool.name}": use snake_case, at most 64 characters.`);
    }
    if (this.tools.has(tool.name)) throw new Error(`Tool "${tool.name}" is already registered.`);
    this.tools.set(tool.name, tool as unknown as AgentTool);
    return this;
  }

  get(name: string): AgentTool | undefined {
    return this.tools.get(name);
  }

  list(): readonly AgentTool[] {
    return [...this.tools.values()];
  }

  /** Tool definitions for the model, in registration order. */
  toolDefs(): ToolDef[] {
    return this.list().map((tool) => {
      const { $schema: _ignored, ...schema } = schemaToJsonSchema(tool.input);
      return { name: tool.name, description: tool.description, input_schema: schema };
    });
  }
}
