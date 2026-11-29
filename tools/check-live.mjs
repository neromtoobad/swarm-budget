// Prints PASS / FAIL for each README claim against a running app and the public Telegraph node.
// Usage: node tools/check-live.mjs [app-url]   (default http://localhost:4380)
const APP = (process.argv[2] || "http://localhost:4380").replace(/\/$/, "");
let failed = 0;
const check = async (name, fn) => {
  try {
    const detail = await fn();
    console.log(`PASS  ${name}${detail ? ` — ${detail}` : ""}`);
  } catch (e) {
    failed++;
    console.log(`FAIL  ${name} — ${e.message}`);
  }
};
const get = async (u) => {
  const r = await fetch(u);
  if (!r.ok) throw new Error(`${u} → HTTP ${r.status}`);
  return r.json();
};
const must = (cond, msg) => { if (!cond) throw new Error(msg); };

const state = await get(`${APP}/api/state?limit=200`);
const purchases = state.decisions.flatMap((d) => d.purchases);

await check("app is up and has made decisions", async () => {
  must(state.decisions.length > 0, "no decisions yet");
  return `${state.totals.decisions} decisions, ${state.totals.purchases} purchases`;
});

await check("every purchase carries a Telegraph signal hash and an escrow receipt", async () => {
  // A 200 with cost 0 is a free answer the node served from a fallback (miner "openai"): nothing was charged, so
  // there is no escrow receipt to check. It is counted and named here, never as a paid purchase.
  const answered = purchases.filter((p) => p.status === 200);
  const free = answered.filter((p) => !(p.cost_usd > 0) && !p.receipt_hash);
  const paid = answered.filter((p) => !free.includes(p));
  must(paid.length > 0, "no paid purchases");
  const missing = paid.filter((p) => !p.signal_hash || !p.receipt_hash);
  must(missing.length === 0, `${missing.length} paid purchases without signal or receipt`);
  const note = free.length ? `; ${free.length} free fallback answer(s) with no charge (purchase ${free.map((p) => p.id).join(", ")})` : "";
  return `${paid.length} paid purchases on rail ${[...new Set(paid.map((p) => p.rail))].join(", ")}${note}`;
});

await check("the node's public signal record names our wallet as the buyer", async () => {
  const p = purchases.find((x) => x.signal_hash);
  const sig = await get(`${state.node}/engine/v1/signal/${p.signal_hash}`);
  const buyer = sig.signal?.wallet_address?.toLowerCase();
  must(buyer === state.payer.toLowerCase(), `signal buyer ${buyer} ≠ payer ${state.payer}`);
  return `${p.signal_hash.slice(0, 18)}… bought by ${buyer.slice(0, 10)}…, intent ${sig.signal.intent_id ?? p.intent}`;
});

await check("escrow ledger on the node shows the payer's spend", async () => {
  const l = await get(`${state.node}/v1/ledger/account/${state.payer.toLowerCase()}`);
  const spent = Number(l.charged || 0) + Number(l.unbilled || 0);
  must(spent > 0, "nothing charged or unbilled");
  return `deposited ${Number(l.deposited) / 1e6} USDC, charged+unbilled ${spent / 1e6} USDC`;
});

await check("the guard has refused at least one answer, and a re-buy followed", async () => {
  const refused = purchases.filter((p) => p.verdict === "rejected");
  const rebuys = purchases.filter((p) => p.attempt > 1);
  must(refused.length > 0, "no refused answers yet");
  must(rebuys.length > 0, "no re-buys yet");
  const why = refused[0].checks.find((c) => !c.pass)?.why;
  return `${refused.length} refused, ${rebuys.length} re-buys; e.g. "${why}"`;
});

await check("no machine acted on a refused answer", async () => {
  for (const d of state.decisions.filter((x) => x.outcome !== "unverified")) {
    const byIntent = Object.groupBy(d.purchases, (p) => p.intent);
    for (const [intent, ps] of Object.entries(byIntent))
      must(ps.some((p) => p.verdict === "accepted"), `decision ${d.id} (${d.machine}) ${d.outcome} without an accepted ${intent}`);
  }
  return "every act/hold has an accepted answer for each intent it bought";
});

await check("daily budget is enforced", async () => {
  must(state.budget.spent_today_usd <= state.budget.daily_usd, "over budget");
  return `$${state.budget.spent_today_usd} of $${state.budget.daily_usd} today`;
});

await check("no machine spent past its share of today's budget", async () => {
  const ms = state.budget.machines;
  must(ms?.length, "no per-machine shares in /api/state");
  const over = ms.filter((m) => m.spent_usd > m.cap_usd + 1e-6);
  must(!over.length, over.map((m) => `${m.machine} $${m.spent_usd} of $${m.cap_usd}`).join(", "));
  return ms.map((m) => `${m.machine} $${m.spent_usd}/$${m.cap_usd}`).join(", ");
});

await check("unplugged-sensor runs spent nothing and did not move", async () => {
  const runs = state.decisions.filter((d) => d.trigger === "unplug-sensor");
  must(runs.length > 0, "no unplug-sensor run yet (click Unplug sensor on Haul)");
  for (const d of runs) must(d.cost_usd === 0 && d.purchases.length === 0 && d.outcome !== "act", `decision ${d.id} bought or acted`);
  return `${runs.length} run(s), $0.00 each`;
});

await check("revoked-pay runs bought nothing after the withdrawal and did not act", async () => {
  const runs = state.decisions.filter((d) => d.trigger === "revoke-pay");
  must(runs.length > 0, "no revoke-pay run yet (click Revoke pay on Kite)");
  for (const d of runs) {
    must(d.outcome !== "act", `decision ${d.id} acted`);
    must(new Set(d.purchases.map((p) => p.intent)).size <= 1, `decision ${d.id} bought a second kind of answer after the withdrawal`);
  }
  return `${runs.length} run(s); e.g. "${runs[0].summary.slice(0, 70)}…"`;
});

await check("cost report matches the decisions", async () => {
  const c = state.costs;
  must(c, "no cost report in /api/state");
  must(state.totals.decisions <= 200, "more than 200 decisions; recheck with a larger limit");
  const spent = state.decisions.reduce((s, d) => s + d.cost_usd, 0);
  const hours = state.decisions.reduce((s, d) => s + (d.op_hours || 0), 0);
  const done = state.decisions.filter((d) => d.outcome === "act").length;
  must(Math.abs(spent - c.spent_usd) < 1e-3 && Math.abs(hours - c.operating_hours) < 1e-2 && done === c.completed_jobs, "cost report does not match the decisions");
  return `$${c.per_hour_usd} per hour of work over ${c.operating_hours} h, $${c.per_job_usd} per job (${done} jobs), mean recovery ${c.mean_recovery_s ?? "n/a"} s`;
});

await check("forecast scores match the answers they were built from", async () => {
  const f = state.forecasts;
  must(f, "no forecast report in /api/state");
  must(f.scored + f.waiting === f.forecasts, "scored + waiting does not add up");
  for (const p of f.rows) {
    must(p.forecast_signal && p.record_signal, `${p.date}: a scored pair without both signal hashes`);
    const rained = p.recorded.rain_mm >= 1;
    if (p.rain_call_right != null) must(p.rain_call_right === ((p.said.rain_pct >= 50) === rained), `${p.date}: rain call does not follow from the numbers`);
    if (p.brier != null) must(Math.abs(p.brier - (p.said.rain_pct / 100 - (rained ? 1 : 0)) ** 2) < 1e-3, `${p.date}: Brier score does not follow from the numbers`);
  }
  return f.scored ? `${f.scored} checked, rain right ${f.rain_calls_right}/${f.rain_calls}, Brier ${f.brier}, high miss ${f.high_mae_c ?? "n/a"} °C` : `${f.waiting} forecast(s) waiting for their day's record`;
});

await check("the fleet buys on its own schedule, with no visitor involved", async () => {
  const auto = state.decisions.filter((d) => d.trigger === "auto");
  must(auto.length, "no automatic decision yet");
  const paid = auto.flatMap((d) => d.purchases).find((p) => p.signal_hash && p.receipt_hash);
  must(paid, "no automatic decision made a paid purchase");
  const a = state.autopilot;
  if (a && state.tick_seconds) must(Date.now() - Date.parse(a.last_auto) < 2 * state.tick_seconds * 1000 + 3600e3, `last automatic run ${a.last_auto} is overdue`);
  return `${auto.length} automatic decision(s), e.g. ${paid.machine} ${paid.intent} ${paid.signal_hash.slice(0, 18)}…; next: ${a?.next_machine ?? "?"} at ${a?.next_at ?? "?"}`;
});

console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
