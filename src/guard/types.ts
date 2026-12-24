import { z } from "zod";
import type { AgentContext } from "../ledger/types.js";

export type ToolSuccess = {
  ok: true;
  summary: string;
  changeId?: string | null;
  undoable?: false;
  data?: unknown;
};

export type ToolFailure = {
  ok: false;
  code: string;
  message: string;
  /** Present for `ambiguous` and `not_found`, so the model can ask the user to choose. */
  candidates?: unknown[];
  /** Present for `stale`: later changes that must be undone first. */
  later?: string[];
  /** Present when this call was not run because its Idempotency-Key had already saved the change. */
  alreadyApplied?: true;
};

export type ToolResult = ToolSuccess | ToolFailure;

/**
 * One sentence describing what a destructive or confirmed tool would do, for an
 * approval card. Nothing is mutated. Carries `expected_revision` and optional
 * `binding` so the approved execution fails closed if state changed in between.
 */
export type ToolPreview =
  | {
      ok: true;
      preview: string;
      versionId?: string;
      expected_revision?: number;
      binding?: Record<string, unknown>;
    }
  | ToolFailure;

export type ToolAnnotations = {
  readOnly: boolean;
  destructive: boolean;
  /**
   * Irreversible or externally-visible action (e.g. publishing/locking a ledger).
   * Voice requires an on-screen approval card; MCP never lists confirm-gated tools.
   */
  confirm?: boolean;
};

export type ToolDefinition<S extends z.ZodType = z.ZodType> = {
  name: string;
  description: string;
  input: S;
  annotations: ToolAnnotations;
  run(ctx: AgentContext, input: z.output<S>): Promise<ToolResult>;
  preview?(ctx: AgentContext, input: z.output<S>): Promise<ToolPreview>;
};

export function defineTool<S extends z.ZodType>(tool: ToolDefinition<S>): ToolDefinition {
  return tool as unknown as ToolDefinition;
}

export const READ: ToolAnnotations = { readOnly: true, destructive: false };
export const WRITE: ToolAnnotations = { readOnly: false, destructive: false };
export const DESTRUCTIVE: ToolAnnotations = { readOnly: false, destructive: true };
export const CONFIRM: ToolAnnotations = { readOnly: false, destructive: true, confirm: true };

export const fail = (code: string, message: string, extra: Partial<ToolFailure> = {}): ToolFailure => ({
  ok: false,
  code,
  message,
  ...extra,
});
