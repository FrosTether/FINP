// Owner alerts by Web Push, so they reach the phone with the app closed.
// The push carries no data: the phone's service worker asks /api/push/inbox for the waiting messages, so nothing needs encrypting.
// The VAPID key pair is made on first use and kept in D1 (it only lets this server send pushes to phones that signed up).
import { deviceFor } from "./sync.js";
export const PUSH_SCHEMA = [
  "CREATE TABLE IF NOT EXISTS push_keys (id INTEGER PRIMARY KEY, pub TEXT NOT NULL, priv TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, signup_id TEXT NOT NULL, slot TEXT, name TEXT, prefs TEXT, tz INTEGER, miss_hour INTEGER, last_miss TEXT, created TEXT)",
  "CREATE TABLE IF NOT EXISTS push_msgs (id INTEGER PRIMARY KEY AUTOINCREMENT, endpoint TEXT NOT NULL, title TEXT, body TEXT, tag TEXT, created TEXT, seen INTEGER NOT NULL DEFAULT 0)",
  "CREATE TABLE IF NOT EXISTS push_rate (signup_id TEXT NOT NULL, hour TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (signup_id, hour))",
];
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const KINDS = ["close", "spike", "waste", "price", "missed", "temp", "test"];
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const clean = (v, n) => String(v ?? "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, n);
export async function vapidKeys(env) {
  const row = await env.DB.prepare("SELECT pub, priv FROM push_keys WHERE id = 1").first();
  if (row) return { pub: row.pub, priv: JSON.parse(row.priv) };
  const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const pub = b64u(await crypto.subtle.exportKey("raw", kp.publicKey)), priv = await crypto.subtle.exportKey("jwk", kp.privateKey);
  await env.DB.prepare("INSERT OR IGNORE INTO push_keys (id, pub, priv) VALUES (1, ?, ?)").bind(pub, JSON.stringify(priv)).run();
  const again = await env.DB.prepare("SELECT pub, priv FROM push_keys WHERE id = 1").first();
  return { pub: again.pub, priv: JSON.parse(again.priv) };
}
async function vapidAuth(env, endpoint) {
  const k = await vapidKeys(env), aud = new URL(endpoint).origin;
  const enc = o => b64u(new TextEncoder().encode(JSON.stringify(o)));
  const unsigned = enc({ typ: "JWT", alg: "ES256" }) + "." + enc({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: "mailto:support@finux.tech" });
  const key = await crypto.subtle.importKey("jwk", k.priv, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(unsigned));
  return `vapid t=${unsigned}.${b64u(sig)}, k=${k.pub}`;
}
export async function pushTo(env, endpoint) {
  try {
    const r = await fetch(endpoint, { method: "POST", headers: { TTL: "86400", Urgency: "high", Authorization: await vapidAuth(env, endpoint), "Content-Length": "0" } });
    if (r.status === 404 || r.status === 410) await env.DB.prepare("DELETE FROM push_subs WHERE endpoint = ?").bind(endpoint).run();
    return r.status;
  } catch { return 0; }
}
export async function queue(env, endpoint, title, body, tag) {
  await env.DB.prepare("INSERT INTO push_msgs (endpoint, title, body, tag, created) VALUES (?, ?, ?, ?, ?)").bind(endpoint, title, body, tag, new Date().toISOString()).run();
  return pushTo(env, endpoint);
}
async function account(env, b) {
  if (b.token) { const dv = await deviceFor(env, b.token); if (dv) return { row: dv.row, slot: dv.d.slot }; }
  const id = typeof b.id === "string" ? b.id.slice(0, 40) : "";
  const row = id ? await env.DB.prepare("SELECT * FROM signups WHERE id = ?").bind(id).first() : null;
  return row ? { row, slot: "main" } : null;
}
const goodEndpoint = e => typeof e === "string" && e.length < 1000 && /^https:\/\//.test(e);
export async function pushApi(env, op, b) {
  if (op === "key") return json({ key: (await vapidKeys(env)).pub });
  if (op === "inbox") { // the service worker asks for what is waiting; the endpoint itself is the phone's secret
    if (!goodEndpoint(b.endpoint)) return json({ msgs: [] });
    const r = (await env.DB.prepare("SELECT id, title, body, tag FROM push_msgs WHERE endpoint = ? AND seen = 0 ORDER BY id LIMIT 5").bind(b.endpoint).all()).results;
    if (r.length) await env.DB.prepare(`UPDATE push_msgs SET seen = 1 WHERE endpoint = ? AND id <= ?`).bind(b.endpoint, r[r.length - 1].id).run();
    return json({ msgs: r });
  }
  const acc = await account(env, b);
  if (!acc) return json({ error: "Sign in to your store on this phone first." }, 401);
  const sid = acc.row.id;
  if (op === "subscribe") {
    const sub = b.sub || {};
    if (!goodEndpoint(sub.endpoint)) return json({ error: "This browser did not give a push address." }, 400);
    const prefs = {}; for (const k of KINDS) prefs[k] = b.prefs?.[k] !== false;
    const tz = Math.max(-840, Math.min(840, Math.round(Number(b.tz) || 0))), mh = Math.max(0, Math.min(23, Math.round(Number(b.missHour ?? 21))));
    await env.DB.prepare("INSERT INTO push_subs (endpoint, signup_id, slot, name, prefs, tz, miss_hour, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET signup_id = excluded.signup_id, slot = excluded.slot, name = excluded.name, prefs = excluded.prefs, tz = excluded.tz, miss_hour = excluded.miss_hour")
      .bind(sub.endpoint, sid, acc.slot, clean(b.name, 60), JSON.stringify(prefs), tz, mh, new Date().toISOString()).run();
    return json({ ok: true });
  }
  if (op === "unsubscribe") {
    if (goodEndpoint(b.endpoint)) await env.DB.prepare("DELETE FROM push_subs WHERE endpoint = ? AND signup_id = ?").bind(b.endpoint, sid).run();
    return json({ ok: true });
  }
  if (op === "send") {
    const kind = KINDS.includes(b.kind) ? b.kind : null;
    if (!kind) return json({ error: "Unknown alert" }, 400);
    const hour = new Date().toISOString().slice(0, 13);
    const h = await env.DB.prepare("INSERT INTO push_rate (signup_id, hour, n) VALUES (?, ?, 1) ON CONFLICT(signup_id, hour) DO UPDATE SET n = n + 1 RETURNING n").bind(sid, hour).first();
    if ((h?.n || 0) > 40) return json({ error: "Too many alerts this hour" }, 429);
    const subs = (await env.DB.prepare("SELECT endpoint, prefs FROM push_subs WHERE signup_id = ?").bind(sid).all()).results;
    const title = clean(b.title, 80) || "CookAIe", body = clean(b.body, 300), tag = kind + "-" + clean(b.tag, 40);
    let sent = 0;
    for (const s of subs) {
      if (kind !== "test" && s.endpoint === b.from) continue; // the phone that saw it already knows
      if (kind === "test" && s.endpoint !== b.from) continue;
      if (JSON.parse(s.prefs || "{}")[kind] === false) continue;
      const st = await queue(env, s.endpoint, title, body, tag); if (st >= 200 && st < 300) sent++;
    }
    return json({ ok: true, sent, phones: subs.length });
  }
  return json({ error: "Not found" }, 404);
}
// Hourly: a missed-count alert at the hour each phone picked, in its own time zone, for stores with Shared phones on.
export async function pushCron(env) {
  await env.DB.prepare("DELETE FROM push_msgs WHERE created < ?").bind(new Date(Date.now() - 7 * 864e5).toISOString()).run();
  const subs = (await env.DB.prepare("SELECT * FROM push_subs").all()).results, now = Date.now();
  for (const s of subs) {
    try {
      if (JSON.parse(s.prefs || "{}").missed === false) continue;
      const local = new Date(now + (s.tz || 0) * 60000), day = local.toISOString().slice(0, 10);
      if (local.getUTCHours() !== (s.miss_hour ?? 21) || s.last_miss === day) continue;
      const doc = await env.DB.prepare("SELECT data, name FROM sync_docs WHERE signup_id = ? AND slot = ?").bind(s.signup_id, s.slot || "main").first();
      if (!doc) continue;
      const data = JSON.parse(doc.data || "{}"), items = (data.items || []).length, counted = Object.keys(data.days?.[day]?.counts || {}).length;
      await env.DB.prepare("UPDATE push_subs SET last_miss = ? WHERE endpoint = ?").bind(day, s.endpoint).run();
      if (!items || counted >= items) continue;
      await queue(env, s.endpoint, `${doc.name || "Your store"}: count not finished`, counted ? `${items - counted} of ${items} items are not counted for ${day}.` : `Nobody has counted yet today (${day}).`, "missed-" + day);
    } catch {}
  }
}
