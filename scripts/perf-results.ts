export const budgets = {
  startup: 100, reopen: 100, "first-add": 100, "warm-add": 100,
  "same-schema-smoke": 500, "next-schema-smoke": 500,
  "same-schema": 500, "next-schema": 500, "actual-migration": 500,
} as const;
export type Case = keyof typeof budgets;
export const cases = Object.keys(budgets) as Case[];
export type Arm = "candidate" | "baseline";
type Attempt = { case: Case; arm: Arm; trial: number };
export type Sample = Attempt & ({ outcome: "ok"; elapsedMs: number; dbBytes: number } | { outcome: "error"; error: string });

function rank(sorted: number[], percentile: number) {
  return sorted[Math.ceil(sorted.length * percentile) - 1] ?? null;
}

export function summarize(name: Case, arm: Arm, samples: Sample[]) {
  const elapsed = samples.flatMap(row => row.outcome === "ok" ? [row.elapsedMs] : []).sort((a, b) => a - b);
  const budgetMs = budgets[name];
  return { case: name, arm, attempts: samples.length, errors: samples.length - elapsed.length, budgetMs,
    p50Ms: rank(elapsed, .5), p95Ms: rank(elapsed, .95), maxMs: elapsed.at(-1) ?? null,
    overBudget: elapsed.filter(ms => ms >= budgetMs).length };
}

export function pairedDelta(name: Case, samples: Sample[]) {
  const rows = samples.filter(row => row.case === name);
  const base = new Map(rows.flatMap(row => row.arm === "baseline" && row.outcome === "ok" ? [[row.trial, row.elapsedMs]] : []));
  const deltas = rows.flatMap(row => {
    if (row.arm !== "candidate" || row.outcome !== "ok") return [];
    const other = base.get(row.trial);
    return other === undefined ? [] : [row.elapsedMs - other];
  }).sort((a, b) => a - b);
  return { case: name, pairs: deltas.length, medianDeltaMs: rank(deltas, .5) };
}
