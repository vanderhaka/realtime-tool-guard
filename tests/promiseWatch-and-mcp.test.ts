import { describe, expect, it, vi } from "vitest";

import { InMemoryIdempotencyStore } from "../src/guard/idempotency.js";
import { createToolExecutor } from "../src/guard/tools.js";
import { InMemoryLedgerStore } from "../src/ledger/store.js";
import { registerGuardedTools, toolsForScope, type ToolRegistrar } from "../src/mcp/server.js";
import { createPromiseWatch, saysMutationOccurred } from "../src/voice/promiseWatch.js";

describe("saysMutationOccurred & createPromiseWatch", () => {
  it("distinguishes mutation claims from questions and conditional offers", () => {
    expect(saysMutationOccurred("Done, I've updated the relay quantity to 12.")).toBe(true);
    expect(saysMutationOccurred("I'll remove the duplicate sensor now.")).toBe(true);
    expect(saysMutationOccurred("Would you like me to update the relay quantity?")).toBe(false);
    expect(saysMutationOccurred("Once you tell me which sensor, I'll update it.")).toBe(false);
  });

  it("detects a broken promise, reminds once after audio finishes, and never loops", async () => {
    vi.useFakeTimers();
    try {
      const broken: string[] = [];
      const remind = vi.fn();
      const watch = createPromiseWatch({ onBroken: (id) => broken.push(id), remind, delayMs: 500 });

      watch.history([{ type: "message", role: "user", itemId: "u1", content: [{ type: "input_audio", transcript: "Set relay to 10" }] }]);
      watch.event({
        type: "response.done",
        response: {
          id: "r1",
          status: "completed",
          output: [{ id: "a1", type: "message", role: "assistant", content: [{ transcript: "Done, updated the relay to 10." }] }],
        },
      });
      expect(broken).toEqual(["a1"]);
      expect(remind).not.toHaveBeenCalled();

      // Reminder waits until playback stops + delayMs
      watch.event({ type: "output_audio_buffer.stopped", response_id: "r1" });
      vi.advanceTimersByTime(500);
      expect(remind).toHaveBeenCalledTimes(1);

      // If the assistant replies to the reminder with another broken claim, no second reminder fires.
      watch.event({
        type: "response.done",
        response: {
          id: "r2",
          status: "completed",
          output: [{ id: "a2", type: "message", role: "assistant", content: [{ transcript: "All done now." }] }],
        },
      });
      watch.event({ type: "output_audio_buffer.stopped", response_id: "r2" });
      vi.advanceTimersByTime(2_000);
      expect(remind).toHaveBeenCalledTimes(1);

      watch.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("createPromiseWatch and look-ups", () => {
  const says = (id: string, transcript: string) => ({ id, type: "message", role: "assistant", content: [{ transcript }] });
  const calls = (name?: string) => ({ id: `fc_${name}`, type: "function_call", ...(name ? { name } : {}) });

  /** Runs one user turn, then each response in order, and returns the replies flagged as untrue. */
  function flagged(
    responses: Array<Array<ReturnType<typeof says> | ReturnType<typeof calls>>>,
    options: { readOnlyTools?: readonly string[] } = {},
  ): string[] {
    const broken: string[] = [];
    const watch = createPromiseWatch({ onBroken: (id) => broken.push(id), remind: () => undefined, ...options });
    watch.history([{ type: "message", role: "user", itemId: "u1", content: [{ type: "input_audio", transcript: "Set relay to 10" }] }]);
    responses.forEach((output, index) => {
      watch.event({ type: "response.done", response: { id: `r${index}`, status: "completed", output } });
    });
    watch.dispose();
    return broken;
  }

  it.each(["get_ledger", "list_changes"])("flags a claimed change after only %s", (name) => {
    expect(flagged([[calls(name)], [says("a1", "Done, updated!")]])).toEqual(["a1"]);
  });

  it.each(["add_item", "update_item", "remove_item", "undo_change", "publish_ledger"])("trusts the claim after %s", (name) => {
    expect(flagged([[calls("get_ledger")], [calls(name)], [says("a1", "Done, updated!")]])).toEqual([]);
    expect(flagged([[calls(name)], [calls("get_ledger")], [says("a1", "Done, updated!")]])).toEqual([]);
    expect(flagged([[calls(name), calls("get_ledger")], [says("a1", "Done, updated!")]])).toEqual([]);
  });

  it("does not flag a promise spoken alongside the look-up that starts the work", () => {
    expect(
      flagged([[says("a1", "I'll update that now."), calls("get_ledger")], [calls("update_item")], [says("a2", "Done!")]]),
    ).toEqual([]);
  });

  it("trusts tools it does not know and calls with no name", () => {
    expect(flagged([[calls("send_invoice")], [says("a1", "Done, updated!")]])).toEqual([]);
    expect(flagged([[calls()], [says("a1", "Done, updated!")]])).toEqual([]);
  });

  it("uses the caller's own list of look-up tools", () => {
    expect(flagged([[calls("find_client")], [says("a1", "Done, updated!")]], { readOnlyTools: ["find_client"] })).toEqual(["a1"]);
  });

  it("knows every read-only tool the library ships", () => {
    const { tools } = createToolExecutor(new InMemoryLedgerStore(), new InMemoryIdempotencyStore());
    for (const tool of tools) {
      const expected = tool.annotations.readOnly ? ["a1"] : [];
      expect(flagged([[calls(tool.name)], [says("a1", "Done, updated!")]])).toEqual(expected);
    }
  });
});

describe("MCP tool scoping", () => {
  it("excludes confirm-gated tools from MCP and separates read vs write scopes", () => {
    const store = new InMemoryLedgerStore();
    const executor = createToolExecutor(store, new InMemoryIdempotencyStore());

    const readList = toolsForScope(executor.tools, "read").map((t) => t.name);
    const writeList = toolsForScope(executor.tools, "write").map((t) => t.name);

    expect(readList).toEqual(["get_ledger", "list_changes"]);
    expect(writeList).toContain("add_item");
    expect(writeList).toContain("remove_item");
    expect(writeList).not.toContain("publish_ledger");

    const registered: string[] = [];
    const fakeServer: ToolRegistrar = {
      registerTool: (name: string) => {
        registered.push(name);
      },
    };

    registerGuardedTools(fakeServer, executor.tools, {
      scope: "read",
      runTool: executor.runTool,
      ctxFor: () => null,
    });
    expect(registered).toEqual(["get_ledger", "list_changes"]);
  });
});
