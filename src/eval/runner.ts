import { appendFileSync } from "node:fs";

import { runAllEvalScenarios, type EvalScenarioResult } from "./scenarios.js";

export function formatScorecardMarkdown(results: EvalScenarioResult[]): string {
  const passed = results.filter((r) => r.passed).length;
  const total = results.length;

  const totals = results.reduce(
    (acc, r) => ({
      inputTokens: acc.inputTokens + r.telemetry.inputTokens,
      outputTokens: acc.outputTokens + r.telemetry.outputTokens,
      audioTokens: acc.audioTokens + r.telemetry.audioTokens,
      toolCalls: acc.toolCalls + r.telemetry.toolCalls,
      idempotencyReplays: acc.idempotencyReplays + r.telemetry.idempotencyReplays,
      idempotencyConflicts: acc.idempotencyConflicts + r.telemetry.idempotencyConflicts,
      ambiguousRefusals: acc.ambiguousRefusals + r.telemetry.ambiguousRefusals,
      brokenPromisesDetected: acc.brokenPromisesDetected + r.telemetry.brokenPromisesDetected,
      brokenPromiseRecoveries: acc.brokenPromiseRecoveries + r.telemetry.brokenPromiseRecoveries,
      stalePreviewRefusals: acc.stalePreviewRefusals + r.telemetry.stalePreviewRefusals,
      staleUndoRefusals: acc.staleUndoRefusals + r.telemetry.staleUndoRefusals,
    }),
    {
      inputTokens: 0,
      outputTokens: 0,
      audioTokens: 0,
      toolCalls: 0,
      idempotencyReplays: 0,
      idempotencyConflicts: 0,
      ambiguousRefusals: 0,
      brokenPromisesDetected: 0,
      brokenPromiseRecoveries: 0,
      stalePreviewRefusals: 0,
      staleUndoRefusals: 0,
    },
  );

  const lines: string[] = [
    `## Offline Fake-Realtime Eval Scorecard (${passed}/${total} passed)`,
    "",
    "| Scenario | Category | Status | Tools | Tokens (in/out/audio) | Notes |",
    "| --- | --- | :---: | :---: | :---: | --- |",
  ];

  for (const r of results) {
    const status = r.passed ? "PASS" : "FAIL";
    const tok = `${r.telemetry.inputTokens}/${r.telemetry.outputTokens}/${r.telemetry.audioTokens}`;
    lines.push(`| \`${r.id}\` | ${r.category} | **${status}** | ${r.telemetry.toolCalls} | ${tok} | ${r.details} |`);
  }

  lines.push(
    "",
    "### Aggregate Session Telemetry",
    "",
    `- **Tokens (deterministic estimate):** ${totals.inputTokens} input / ${totals.outputTokens} output / ${totals.audioTokens} audio`,
    `- **Tool calls:** ${totals.toolCalls} total`,
    `- **Broken promises:** ${totals.brokenPromisesDetected} detected, ${totals.brokenPromiseRecoveries} recovered`,
    `- **Fail-closed guards:** ${totals.ambiguousRefusals} ambiguous refusals, ${totals.stalePreviewRefusals} stale preview refusals, ${totals.staleUndoRefusals} stale undo refusals`,
    `- **Idempotency:** ${totals.idempotencyReplays} safe replays, ${totals.idempotencyConflicts} payload-hash conflicts blocked`,
    "",
  );

  return lines.join("\n");
}

async function main() {
  const results = await runAllEvalScenarios();
  const markdown = formatScorecardMarkdown(results);
  console.log(markdown);

  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    appendFileSync(summaryPath, `${markdown}\n`);
  }

  const failed = results.filter((r) => !r.passed);
  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

main();
