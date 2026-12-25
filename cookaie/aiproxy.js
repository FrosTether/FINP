// Cookie AI through CookAIe's own Claude key, so stores need no key of their own.
// The key is the Worker secret ANTHROPIC_API_KEY (added in the Cloudflare dashboard, never in this repo).
// Each store has a monthly spend cap (AI_STORE_CAP_USD, default $5), and all stores together have one too
// (AI_MONTH_CAP_USD, default $100), both counted in D1 from the token usage Claude reports.
import { planInfo, deviceFor } from "./sync.js";
export const AI_SCHEMA = [
  "CREATE TABLE IF NOT EXISTS ai_usage (store TEXT NOT NULL, month TEXT NOT NULL, calls INTEGER NOT NULL DEFAULT 0, usd REAL NOT NULL DEFAULT 0, PRIMARY KEY (store, month))",
  "CREATE TABLE IF NOT EXISTS ai_hour (store TEXT NOT NULL, hour TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (store, hour))",
];
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const FAST = "claude-haiku-5-5", HEAVY = "claude-sonnet-5-6";
// list prices per million tokens; cache prices are estimates on the safe side
const PRICE = { [FAST]: { in: 0.10, out: 0.50, cr: 0.02, cw: 0.125, inBig: 0.50, outBig: 2.50 }, [HEAVY]: { in: 2, out: 10, cr: 0.10, cw: 2.5 } };
const AI_PLANS = ["trial", "crew", "kitchen", "group"], AGENT_PLANS = ["trial", "kitchen", "group"], PER_HOUR = 150;
export function aiCost(model, u) {
  const p = PRICE[model] || PRICE[HEAVY], i = u?.input_tokens || 0, o = u?.output_tokens || 0, cr = u?.cache_read_input_tokens || 0, cw = u?.cache_creation_input_tokens || 0;
  const big = p.inBig && i + cr + cw > 100000;
  return (i * (big ? p.inBig : p.in) + o * (big ? p.outBig : p.out) + cr * p.cr + cw * p.cw) / 1e6;
}
const monthKey = () => new Date().toISOString().slice(0, 7);
const storeCap = (env, info) => (Number(env.AI_STORE_CAP_USD) || 5) * (info.plan === "group" ? Math.max(1, info.quantity || 1) : 1);
async function who(env, b) {
  if (b.token) { const dv = await deviceFor(env, b.token); if (dv) return dv.row; }
  const id = typeof b.id === "string" ? b.id.slice(0, 40) : "";
  return id ? await env.DB.prepare("SELECT * FROM signups WHERE id = ?").bind(id).first() : null;
}
async function used(env, store) {
  const m = monthKey();
  const s = await env.DB.prepare("SELECT calls, usd FROM ai_usage WHERE store = ? AND month = ?").bind(store, m).first();
  const all = await env.DB.prepare("SELECT SUM(usd) AS usd FROM ai_usage WHERE month = ?").bind(m).first();
  return { calls: s?.calls || 0, usd: s?.usd || 0, all: all?.usd || 0 };
}
// Only these request fields go to Claude; the model, limits and headers are set here.
function cleanBody(req, model) {
  const out = { model, max_tokens: Math.min(Math.max(1, Number(req.max_tokens) || 4000), 16000) };
  if (typeof req.system === "string" || Array.isArray(req.system)) out.system = req.system;
  if (Array.isArray(req.messages)) out.messages = req.messages; else return null;
  if (Array.isArray(req.tools)) out.tools = req.tools.slice(0, 40);
  const oc = req.output_config && typeof req.output_config === "object" ? req.output_config : {};
  out.output_config = { effort: ["low", "medium", "high"].includes(oc.effort) ? oc.effort : "medium" };
  if (oc.format) out.output_config.format = oc.format;
  if (model === HEAVY) out.fallbacks = "default";
  return out;
}
export async function aiApi(env, op, b) {
  if (op === "status") {
    const on = !!env.ANTHROPIC_API_KEY, row = await who(env, b);
    if (!row) return json({ on, linked: false });
    const info = planInfo(row), u = await used(env, row.id);
    return json({ on, linked: true, ai: info.ok && AI_PLANS.includes(info.plan), agent: info.ok && AGENT_PLANS.includes(info.plan), cap: storeCap(env, info), used: Math.round(u.usd * 100) / 100, calls: u.calls, month: monthKey() });
  }
  if (op !== "messages") return json({ error: "Not found" }, 404);
  if (!env.ANTHROPIC_API_KEY) return json({ error: "Cookie AI isn't switched on for CookAIe yet.", code: "not_set" }, 503);
  const row = await who(env, b);
  if (!row) return json({ error: "Sign in to your store on this device to use Cookie AI.", code: "account" }, 401);
  const info = planInfo(row);
  const req = b.req && typeof b.req === "object" ? b.req : null, agent = Array.isArray(req?.tools) && req.tools.length > 0;
  if (!info.ok || !AI_PLANS.includes(info.plan)) return json({ error: "Cookie AI is on the Crew, Kitchen and Group plans. Your plan or trial has ended.", code: "plan" }, 402);
  if (agent && !AGENT_PLANS.includes(info.plan)) return json({ error: "Dinosaur is on the Kitchen and Group plans.", code: "plan" }, 402);
  const size = JSON.stringify(req || {}).length;
  if (size > 6e6) return json({ error: "That was too much to send at once. Try a smaller photo.", code: "size" }, 413);
  const u = await used(env, row.id), cap = storeCap(env, info), allCap = Number(env.AI_MONTH_CAP_USD) || 100;
  if (u.usd >= cap) return json({ error: `This store has used its $${cap} of Cookie AI for this month. It starts again on the 1st. To keep going now, add your own Claude key under Settings.`, code: "cap", cap, used: u.usd }, 429);
  if (u.all >= allCap) return json({ error: "Cookie AI is paused for the rest of the month. Everything else in CookAIe keeps working.", code: "paused" }, 429);
  const hour = new Date().toISOString().slice(0, 13);
  const h = await env.DB.prepare("INSERT INTO ai_hour (store, hour, n) VALUES (?, ?, 1) ON CONFLICT(store, hour) DO UPDATE SET n = n + 1 RETURNING n").bind(row.id, hour).first();
  if ((h?.n || 0) > PER_HOUR) return json({ error: "Cookie has had a lot of requests in the last hour. Try again in a little while.", code: "rate" }, 429);
  const model = agent ? HEAVY : FAST, body = cleanBody(req, model);
  if (!body) return json({ error: "Bad request", code: "request" }, 400);
  const headers = { "content-type": "application/json", "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2026-10-21" };
  if (model === HEAVY) headers["anthropic-beta"] = "server-side-fallback-2026-07-01";
  let r, j = null;
  try { r = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers, body: JSON.stringify(body) }); j = await r.json().catch(() => null); }
  catch { return json({ error: "Couldn't reach Claude. Try again.", code: "busy" }, 502); }
  if (j?.usage) {
    const cost = aiCost(model, j.usage);
    await env.DB.prepare("INSERT INTO ai_usage (store, month, calls, usd) VALUES (?, ?, 1, ?) ON CONFLICT(store, month) DO UPDATE SET calls = calls + 1, usd = usd + excluded.usd").bind(row.id, monthKey(), cost).run();
  }
  if (!r.ok) {
    const t = j?.error?.type || "", m = String(j?.error?.message || "").slice(0, 200);
    const busy = r.status === 429 || r.status === 529 || r.status >= 500;
    // problems with CookAIe's own key or account are not the store's to fix
    const ours = [401, 402, 403, 404].includes(r.status) || ["authentication_error", "billing_error", "permission_error", "not_found_error"].includes(t);
    return json({ error: busy ? "Claude is busy right now. Try again in a minute." : ours ? "Cookie AI is having trouble on our side. Try again later, or use your own Claude key under Settings." : "Claude could not take this request" + (m ? ": " + m : "."), code: busy ? "busy" : ours ? "ours" : r.status === 413 ? "size" : "request" }, busy ? (r.status === 529 ? 503 : r.status) : ours ? 502 : r.status);
  }
  return json({ ...j, cookaie: { model, used: Math.round((u.usd + aiCost(model, j.usage)) * 100) / 100, cap } });
}
