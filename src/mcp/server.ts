import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import type { ToolDefinition, ToolResult } from "../guard/types.js";
import type { AgentContext } from "../ledger/types.js";

export type TokenScope = "read" | "write";

export type ToolRegistrar = {
  registerTool(
    name: string,
    config: {
      description?: string;
      inputSchema?: unknown;
      annotations?: {
        readOnlyHint?: boolean;
        destructiveHint?: boolean;
        idempotentHint?: boolean;
        openWorldHint?: boolean;
      };
    },
    cb: (input: unknown, extra: unknown) => Promise<CallToolResult>,
  ): unknown;
};

export type RegisterGuardedToolsOptions<TExtra = unknown> = {
  scope: TokenScope;
  runTool: (ctx: AgentContext, tool: ToolDefinition, input: unknown) => Promise<ToolResult>;
  ctxFor: (extra: TExtra) => AgentContext | null;
};

/**
 * Confirm-gated tools (irreversible / externally-visible actions like publishing)
 * require an on-screen approval card and are never registered over MCP.
 * A `read` scope excludes all mutating tools so they are neither listed nor callable.
 */
export function toolsForScope(tools: readonly ToolDefinition[], scope: TokenScope): ToolDefinition[] {
  const nonConfirm = tools.filter((tool) => !tool.annotations.confirm);
  return scope === "write" ? nonConfirm : nonConfirm.filter((tool) => tool.annotations.readOnly);
}

export function registerGuardedTools<TExtra = unknown>(
  server: ToolRegistrar | Pick<McpServer, "registerTool">,
  tools: readonly ToolDefinition[],
  { scope, runTool, ctxFor }: RegisterGuardedToolsOptions<TExtra>,
): ToolDefinition[] {
  const registrar = server as ToolRegistrar;
  const registered = toolsForScope(tools, scope);
  for (const tool of registered) {
    const { readOnly, destructive } = tool.annotations;
    registrar.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.input,
        annotations: {
          readOnlyHint: readOnly,
          destructiveHint: !readOnly && destructive,
          idempotentHint: readOnly,
          openWorldHint: false,
        },
      },
      async (input: unknown, extra: unknown) => {
        const ctx = ctxFor(extra as TExtra);
        if (!ctx) {
          return toCallToolResult({
            ok: false,
            code: "unauthorized",
            message: "A valid agent token is required.",
          });
        }
        try {
          return toCallToolResult(await runTool(ctx, tool, input));
        } catch {
          return toCallToolResult({
            ok: false,
            code: "unexpected",
            message: `${tool.name} failed unexpectedly. Try again.`,
          });
        }
      },
    );
  }
  return registered;
}

export function toCallToolResult(result: ToolResult): CallToolResult {
  if (!result.ok) {
    const candidates = result.candidates?.length
      ? `\nDid you mean: ${result.candidates.map(describe).join(", ")}`
      : "";
    return {
      isError: true,
      content: [{ type: "text", text: `${result.message}${candidates}` }],
      structuredContent: { ...result },
    };
  }
  const details = result.data === undefined ? "" : `\n\n${JSON.stringify(result.data, null, 2)}`;
  return {
    content: [{ type: "text", text: `${result.summary}${details}` }],
    structuredContent: { ...result },
  };
}

const describe = (candidate: unknown): string =>
  typeof candidate === "string" ? candidate : JSON.stringify(candidate);
