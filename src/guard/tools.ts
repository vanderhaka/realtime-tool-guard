import { randomUUID } from "node:crypto";
import { z } from "zod";

import { describeItemCandidates, resolveGroup, resolveItem } from "../ledger/resolve.js";
import type { LedgerStore } from "../ledger/store.js";
import { cloneLedgerData, computeLedgerTotal, type AgentContext, type LedgerData, type LedgerItem } from "../ledger/types.js";
import { runOnce, type IdempotencyStore } from "./idempotency.js";
import { CONFIRM, defineTool, DESTRUCTIVE, fail, READ, WRITE, type ToolAnnotations, type ToolDefinition, type ToolPreview, type ToolResult } from "./types.js";
import { previewUndo, undoChange } from "./undo.js";

const STALE_PREVIEW_MESSAGE = "The ledger changed since the approval preview was shown, so nothing was changed. Preview it again.";

const LedgerTarget = {
  ledgerId: z.string().uuid().describe("Target ledger UUID"),
  versionId: z.string().uuid().optional().describe("Optional version UUID; defaults to newest version"),
};

const PreviewBinding = {
  expected_revision: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("Revision captured during preview; fails closed with stale_preview if changed"),
};

function resolveGroupOrFail(data: LedgerData, spoken: string) {
  const res = resolveGroup(data, spoken);
  if (res.kind === "match") return { ok: true as const, group: res.match.group };
  if (res.kind === "ambiguous") {
    const candidates = res.candidates.map((c) => ({ group: c.group }));
    return fail("ambiguous", `"${spoken}" could be ${candidates.map((c) => c.group).join(" or ")}. Ask which one.`, {
      candidates,
    });
  }
  return fail("not_found", `No group matches "${spoken}".`, {
    candidates: data.groups.map((g) => ({ group: g.name })),
  });
}

function resolveItemOrFail(
  data: LedgerData,
  target: { itemId?: string; item?: string; group?: string },
) {
  if (target.itemId) {
    for (const group of data.groups) {
      const found = group.items.find((i) => i.id === target.itemId);
      if (found) return { ok: true as const, group: group.name, item: found };
    }
    return fail("not_found", `No item has id "${target.itemId}".`);
  }

  let groupName: string | undefined;
  if (target.group) {
    const g = resolveGroupOrFail(data, target.group);
    if (!g.ok) return g;
    groupName = g.group;
  }

  const res = resolveItem(data, { group: groupName, spoken: target.item ?? "" });
  if (res.kind === "match") {
    const group = data.groups.find((g) => g.name === res.match.group)!;
    const item = group.items.find((i) => i.id === res.match.itemId)!;
    return { ok: true as const, group: group.name, item };
  }
  const where = groupName ? ` in ${groupName}` : "";
  if (res.kind === "ambiguous") {
    const candidates = res.candidates.map(({ score: _score, ...rest }) => rest);
    return fail(
      "ambiguous",
      `"${target.item}"${where} could be ${describeItemCandidates(candidates).join(" or ")}. Ask which one.`,
      { candidates },
    );
  }
  return fail("not_found", `No item matches "${target.item}"${where}. Call get_ledger to inspect items.`, {
    candidates: [],
  });
}

export function createLedgerTools(store: LedgerStore): readonly ToolDefinition[] {
  const getLedger = defineTool({
    name: "get_ledger",
    description: "Read the current ledger version, its groups, line items, revision, and subtotal.",
    input: z.strictObject(LedgerTarget),
    annotations: READ,
    async run(_ctx, { ledgerId, versionId }) {
      const version = await store.loadTargetVersion(ledgerId, versionId);
      if (!version) return fail("not_found", "Ledger version not found.");
      const totals = computeLedgerTotal(version.data);
      return {
        ok: true,
        summary: `Version ${version.versionNumber} (rev ${version.revision}, ${version.isPublished ? "published" : "draft"}): ${totals.itemCount} items, subtotal $${totals.subtotal.toFixed(2)}.`,
        data: {
          versionId: version.id,
          versionNumber: version.versionNumber,
          revision: version.revision,
          isPublished: version.isPublished,
          totals,
          groups: version.data.groups,
        },
      };
    },
  });

  const listChanges = defineTool({
    name: "list_changes",
    description: "List recent agent changes on a ledger, newest first, including change IDs and undo status.",
    input: z.strictObject({
      ledgerId: z.string().uuid(),
      limit: z.number().int().min(1).max(100).default(20),
    }),
    annotations: READ,
    async run(_ctx, { ledgerId, limit }) {
      const rows = await store.listChanges(ledgerId, limit);
      return {
        ok: true,
        summary: `${rows.length} recent ${rows.length === 1 ? "change" : "changes"}.`,
        data: rows.map((r) => ({
          id: r.id,
          changeNumber: r.changeNumber,
          kind: r.kind,
          summary: r.summary,
          undoneAt: r.undoneAt,
          createdAt: r.createdAt,
        })),
      };
    },
  });

  const addItem = defineTool({
    name: "add_item",
    description: "Add a new line item to an existing or new group in the draft ledger.",
    input: z.strictObject({
      ...LedgerTarget,
      group: z.string().trim().min(1).max(100),
      name: z.string().trim().min(1).max(120),
      category: z.string().trim().min(1).max(60).default("Standard"),
      label: z.string().trim().min(1).max(80).optional(),
      quantity: z.number().positive(),
      unit: z.string().trim().min(1).max(24).default("unit"),
      unitPrice: z.number().nonnegative(),
    }),
    annotations: WRITE,
    async run(ctx, input) {
      const version = await store.loadTargetVersion(input.ledgerId, input.versionId);
      if (!version) return fail("not_found", "Ledger version not found.");
      if (version.isPublished) return fail("published", "Published versions are locked and cannot be edited.");

      const before = cloneLedgerData(version.data);
      const next = cloneLedgerData(version.data);

      let targetGroup = next.groups.find((g) => g.name.toLowerCase() === input.group.toLowerCase());
      if (!targetGroup) {
        targetGroup = { name: input.group, items: [] };
        next.groups.push(targetGroup);
      }

      const item: LedgerItem = {
        id: randomUUID(),
        name: input.name,
        category: input.category,
        ...(input.label ? { label: input.label } : {}),
        quantity: input.quantity,
        unit: input.unit,
        unitPrice: input.unitPrice,
      };
      targetGroup.items.push(item);

      const saved = await store.saveVersion(input.ledgerId, version.id, version.revision, next);
      if (!saved.ok) return fail(saved.code, saved.message);

      const summary = `Added ${item.quantity} ${item.unit} of ${item.name} to ${targetGroup.name}.`;
      const change = await store.insertChange(ctx, {
        ledgerId: input.ledgerId,
        versionId: version.id,
        kind: "edit",
        summary,
        command: { kind: "add_item", itemId: item.id, group: targetGroup.name },
        revisionBefore: version.revision,
        revisionAfter: saved.revision,
        beforeData: before,
      });

      return {
        ok: true,
        summary,
        changeId: change.id,
        data: { itemId: item.id, revision: saved.revision, totals: computeLedgerTotal(next) },
      };
    },
  });

  const updateItem = defineTool({
    name: "update_item",
    description:
      "Update quantity, unit price, or label on an existing line item. Fails closed with candidates if the spoken name is ambiguous.",
    input: z
      .strictObject({
        ...LedgerTarget,
        itemId: z.string().trim().min(1).optional(),
        item: z.string().trim().min(1).max(120).optional(),
        group: z.string().trim().min(1).max(100).optional(),
        quantity: z.number().positive().optional(),
        unitPrice: z.number().nonnegative().optional(),
        label: z.string().trim().max(80).optional(),
      })
      .refine((v) => Boolean(v.itemId || v.item), "Provide itemId or item name")
      .refine(
        (v) => v.quantity !== undefined || v.unitPrice !== undefined || v.label !== undefined,
        "Provide at least one field to update",
      ),
    annotations: WRITE,
    async run(ctx, input) {
      const version = await store.loadTargetVersion(input.ledgerId, input.versionId);
      if (!version) return fail("not_found", "Ledger version not found.");
      if (version.isPublished) return fail("published", "Published versions are locked and cannot be edited.");

      const resolved = resolveItemOrFail(version.data, input);
      if (!resolved.ok) return resolved;

      const before = cloneLedgerData(version.data);
      const next = cloneLedgerData(version.data);
      const group = next.groups.find((g) => g.name === resolved.group)!;
      const target = group.items.find((i) => i.id === resolved.item.id)!;

      const updates: string[] = [];
      if (input.quantity !== undefined) {
        target.quantity = input.quantity;
        updates.push(`quantity to ${input.quantity} ${target.unit}`);
      }
      if (input.unitPrice !== undefined) {
        target.unitPrice = input.unitPrice;
        updates.push(`unit price to $${input.unitPrice.toFixed(2)}`);
      }
      if (input.label !== undefined) {
        target.label = input.label || undefined;
        updates.push(input.label ? `label to "${input.label}"` : "cleared label");
      }

      const saved = await store.saveVersion(input.ledgerId, version.id, version.revision, next);
      if (!saved.ok) return fail(saved.code, saved.message);

      const summary = `Updated ${target.name} in ${group.name}: set ${updates.join(", ")}.`;
      const change = await store.insertChange(ctx, {
        ledgerId: input.ledgerId,
        versionId: version.id,
        kind: "edit",
        summary,
        command: { kind: "update_item", itemId: target.id },
        revisionBefore: version.revision,
        revisionAfter: saved.revision,
        beforeData: before,
      });

      return {
        ok: true,
        summary,
        changeId: change.id,
        data: { itemId: target.id, revision: saved.revision, totals: computeLedgerTotal(next) },
      };
    },
  });

  const removeItem = defineTool({
    name: "remove_item",
    description: "Remove a line item from the draft ledger. Supports preview binding via expected_revision.",
    input: z
      .strictObject({
        ...LedgerTarget,
        ...PreviewBinding,
        itemId: z.string().trim().min(1).optional(),
        item: z.string().trim().min(1).max(120).optional(),
        group: z.string().trim().min(1).max(100).optional(),
      })
      .refine((v) => Boolean(v.itemId || v.item), "Provide itemId or item name"),
    annotations: DESTRUCTIVE,
    async preview(_ctx, input) {
      const version = await store.loadTargetVersion(input.ledgerId, input.versionId);
      if (!version) return fail("not_found", "Ledger version not found.");
      if (version.isPublished) return fail("published", "Published versions are locked and cannot be edited.");
      const resolved = resolveItemOrFail(version.data, input);
      if (!resolved.ok) return resolved;

      return {
        ok: true,
        preview: `Remove ${resolved.item.name} (${resolved.item.quantity} ${resolved.item.unit}) from ${resolved.group}.`,
        versionId: version.id,
        expected_revision: version.revision,
        binding: { itemId: resolved.item.id },
      };
    },
    async run(ctx, input) {
      const version = await store.loadTargetVersion(input.ledgerId, input.versionId);
      if (!version) return fail("not_found", "Ledger version not found.");
      if (version.isPublished) return fail("published", "Published versions are locked and cannot be edited.");
      if (input.expected_revision !== undefined && version.revision !== input.expected_revision) {
        return fail("stale_preview", STALE_PREVIEW_MESSAGE);
      }

      const resolved = resolveItemOrFail(version.data, input);
      if (!resolved.ok) return resolved;

      const before = cloneLedgerData(version.data);
      const next = cloneLedgerData(version.data);
      const group = next.groups.find((g) => g.name === resolved.group)!;
      group.items = group.items.filter((i) => i.id !== resolved.item.id);

      const saved = await store.saveVersion(input.ledgerId, version.id, version.revision, next);
      if (!saved.ok) {
        return saved.code === "conflict" ? fail("stale_preview", STALE_PREVIEW_MESSAGE) : fail(saved.code, saved.message);
      }

      const summary = `Removed ${resolved.item.name} from ${resolved.group}.`;
      const change = await store.insertChange(ctx, {
        ledgerId: input.ledgerId,
        versionId: version.id,
        kind: "edit",
        summary,
        command: { kind: "remove_item", itemId: resolved.item.id },
        revisionBefore: version.revision,
        revisionAfter: saved.revision,
        beforeData: before,
      });

      return {
        ok: true,
        summary,
        changeId: change.id,
        data: { removedItemId: resolved.item.id, revision: saved.revision, totals: computeLedgerTotal(next) },
      };
    },
  });

  const undoChangeTool = defineTool({
    name: "undo_change",
    description: "Undo a previous reversible agent change. Refuses if later changes have been applied on top of it.",
    input: z.strictObject({
      changeId: z.string().uuid(),
    }),
    annotations: DESTRUCTIVE,
    async preview(ctx, { changeId }) {
      const result = await previewUndo(store, ctx, changeId);
      if (!result.ok) return result;
      return { ok: true, preview: result.summary };
    },
    async run(ctx, { changeId }) {
      return undoChange(store, ctx, changeId);
    },
  });

  const publishLedger = defineTool({
    name: "publish_ledger",
    description:
      "Permanently publish and lock a draft ledger version. Cannot be undone. Requires explicit on-screen approval and is excluded from MCP.",
    input: z.strictObject({
      ...LedgerTarget,
      ...PreviewBinding,
    }),
    annotations: CONFIRM,
    async preview(_ctx, { ledgerId, versionId }) {
      const version = await store.loadTargetVersion(ledgerId, versionId);
      if (!version) return fail("not_found", "Ledger version not found.");
      if (version.isPublished) return fail("published", `Version ${version.versionNumber} is already published.`);
      const totals = computeLedgerTotal(version.data);
      return {
        ok: true,
        preview: `Publish version ${version.versionNumber} (${totals.itemCount} items, $${totals.subtotal.toFixed(2)}). This locks the version permanently.`,
        versionId: version.id,
        expected_revision: version.revision,
      };
    },
    async run(ctx, { ledgerId, versionId, expected_revision }) {
      const version = await store.loadTargetVersion(ledgerId, versionId);
      if (!version) return fail("not_found", "Ledger version not found.");
      if (version.isPublished) return fail("published", `Version ${version.versionNumber} is already published.`);
      if (expected_revision !== undefined && version.revision !== expected_revision) {
        return fail("stale_preview", STALE_PREVIEW_MESSAGE);
      }

      const published = await store.publishVersion(ledgerId, version.id, version.revision);
      if (!published.ok) {
        return published.code === "conflict"
          ? fail("stale_preview", STALE_PREVIEW_MESSAGE)
          : fail(published.code, published.message);
      }

      const totals = computeLedgerTotal(version.data);
      const summary = `Published version ${version.versionNumber} ($${totals.subtotal.toFixed(2)}). It is now locked.`;
      const change = await store.insertChange(ctx, {
        ledgerId,
        versionId: version.id,
        kind: "action",
        summary,
        command: { kind: "action", tool: "publish_ledger", versionId: version.id },
      });

      return {
        ok: true,
        summary,
        changeId: change.id,
        undoable: false,
        data: { versionId: version.id, revision: published.revision },
      };
    },
  });

  return [getLedger, listChanges, addItem, updateItem, removeItem, undoChangeTool, publishLedger];
}

export type ToolManifestEntry = {
  name: string;
  description: string;
  annotations: ToolAnnotations;
  parameters: Record<string, unknown>;
};

export function createToolExecutor(store: LedgerStore, idempotency: IdempotencyStore) {
  const tools = createLedgerTools(store);
  const byName = new Map(tools.map((t) => [t.name, t]));

  function findTool(name: string): ToolDefinition | undefined {
    return byName.get(name);
  }

  function toolManifest(): ToolManifestEntry[] {
    return tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      annotations: tool.annotations,
      parameters: describeZodSchema(tool.input),
    }));
  }

  async function runTool(ctx: AgentContext, tool: ToolDefinition, rawInput: unknown): Promise<ToolResult> {
    if (!(await store.isTrustedActor(ctx.actorId))) {
      return fail("unauthorized", "Trusted actor required.");
    }
    const parsed = tool.input.safeParse(rawInput);
    if (!parsed.success) {
      return fail("invalid_input", parsed.error.issues.map((i) => i.message).join("; "));
    }
    if (tool.annotations.readOnly) {
      return tool.run(ctx, parsed.data);
    }
    return runOnce(idempotency, ctx, tool.name, parsed.data, () => tool.run(ctx, parsed.data));
  }

  async function previewTool(ctx: AgentContext, tool: ToolDefinition, rawInput: unknown): Promise<ToolPreview> {
    if (!tool.preview) return fail("invalid_input", `${tool.name} has no preview.`);
    if (!(await store.isTrustedActor(ctx.actorId))) {
      return fail("unauthorized", "Trusted actor required.");
    }
    const parsed = tool.input.safeParse(rawInput);
    if (!parsed.success) {
      return fail("invalid_input", parsed.error.issues.map((i) => i.message).join("; "));
    }
    return tool.preview(ctx, parsed.data);
  }

  return { tools, findTool, toolManifest, runTool, previewTool };
}

function describeZodSchema(schema: z.ZodType): Record<string, unknown> {
  const inner = schema instanceof z.ZodEffects ? schema._def.schema : schema;
  if (!(inner instanceof z.ZodObject)) {
    return { type: "object", properties: {} };
  }
  const shape = inner.shape as Record<string, z.ZodType>;
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const [key, field] of Object.entries(shape)) {
    const isOptional = field instanceof z.ZodOptional || field instanceof z.ZodDefault;
    if (!isOptional) required.push(key);
    const base = field instanceof z.ZodOptional || field instanceof z.ZodDefault ? field._def.innerType : field;
    const typeName =
      base instanceof z.ZodNumber
        ? "number"
        : base instanceof z.ZodBoolean
          ? "boolean"
          : base instanceof z.ZodArray
            ? "array"
            : "string";
    properties[key] = {
      type: typeName,
      ...(field.description ? { description: field.description } : {}),
    };
  }
  return {
    type: "object",
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
  };
}
