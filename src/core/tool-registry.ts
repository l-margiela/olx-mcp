import { MCPTool } from './types.js';

export class ToolRegistry {
  private tools = new Map<string, MCPTool>();

  register<TArgs, TResult>(tool: MCPTool<TArgs, TResult>): this {
    if (this.tools.has(tool.name)) {
      throw new Error(`Tool ${tool.name} already registered`);
    }
    this.tools.set(tool.name, tool);
    return this;
  }

  get(name: string): MCPTool | undefined {
    return this.tools.get(name);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  getAllTools(): ReadonlyArray<MCPTool> {
    return Array.from(this.tools.values());
  }

  clear(): void {
    this.tools.clear();
  }
}
