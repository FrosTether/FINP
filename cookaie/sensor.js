// Temperature sensors (IoT): a probe or a Wi-Fi thermometer sends its reading to /api/sensor/reading
// with its own key. Readings wait here until a phone of the store pulls them into Checks, and an
// out-of-range reading alerts the owner's phones right away, even with every phone closed.
import { planInfo } from "./sync.js";
import { queue } from "./push.js";
export const SENSOR_SCHEMA = [
  "CREATE TABLE IF NOT EXISTS sensors (key_hash TEXT PRIMARY KEY, ref TEXT NOT NULL, signup_id TEXT NOT NULL, slot TEXT NOT NULL, equip TEXT NOT NULL, name TEXT, min REAL, max REAL, created TEXT, last_at TEXT, last_f REAL, last_alert TEXT, last_store TEXT)",
  "CREATE TABLE IF NOT EXISTS sensor_readings (id INTEGER PRIMARY KEY AUTOINCREMENT, signup_id TEXT NOT NULL, slot TEXT NOT NULL, ref TEXT NOT NULL, equip TEXT NOT NULL, f REAL NOT NULL, ok INTEGER NOT NULL, at TEXT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS sensor_readings_store ON sensor_readings (signup_id, slot, id)",
];
const MAX_SENSORS = 20, MIN_GAP_S = 30, ALERT_GAP_MIN = 30, KEEP_DAYS = 14, STORE_EVERY_MIN = 15;
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", "access-control-allow-origin": "*" } });
const clean = (v, n) => String(v ?? "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, n);
const hex = buf => [...new Uint8Array(buf)].map(x => x.toString(16).padStart(2, "0")).join("");
const sha = async s => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
const numOr = (v, d = null) => { const n = Number(v); return v === "" || v == null || !isFinite(n) ? d : n; };
const limitText = s => s.max != null ? `at or below ${s.max}°F` : s.min != null ? `at or above ${s.min}°F` : "";

// the device's own call: POST JSON {key, f} or {key, c}, a form post, or GET ?key=...&f=38.5
export async function sensorReading(env, request, url) {
  let b = {};
  const ct = request.headers.get("content-type") || "";
  if (request.method === "POST") {
    try { const t = await request.text(); b = ct.includes("json") || /^\s*\{/.test(t) ? JSON.parse(t || "{}") : Object.fromEntries(new URLSearchParams(t)); } catch { return json({ error: "Bad request" }, 400); }
    if (!b || typeof b !== "object") b = {};
  } else if (request.method !== "GET") return json({ error: "Use POST or GET" }, 405);
  const q = k => b[k] ?? url.searchParams.get(k);
  const auth = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const key = clean(q("key") || auth, 80);
  if (key.length < 40) return json({ error: "Missing or wrong sensor key" }, 401);
  const s = await env.DB.prepare("SELECT * FROM sensors WHERE key_hash = ?").bind(await sha(key)).first();
  if (!s) return json({ error: "Missing or wrong sensor key" }, 401);
  let f = numOr(q("f") ?? q("temp_f") ?? q("tempF"));
  const c = numOr(q("c") ?? q("temp_c") ?? q("tempC"));
  if (f == null && c != null) f = c * 9 / 5 + 32;
  if (f == null) { const t = numOr(q("temp") ?? q("temperature") ?? q("value")); if (t != null) f = /^c/i.test(String(q("unit") || "")) ? t * 9 / 5 + 32 : t; }
  if (f == null || f < -60 || f > 500) return json({ error: "Send the temperature as f (°F) or c (°C)" }, 400);
  f = Math.round(f * 10) / 10;
  const now = new Date(), nowIso = now.toISOString();
  if (s.last_at && (now - Date.parse(s.last_at)) / 1000 < MIN_GAP_S) return json({ error: `One reading every ${MIN_GAP_S} seconds is plenty`, retry: MIN_GAP_S }, 429);
  const row = await env.DB.prepare("SELECT * FROM signups WHERE id = ?").bind(s.signup_id).first();
  if (!row || !planInfo(row).ok) return json({ error: "This store's plan or trial has ended" }, 402);
  const ok = (s.max == null || f <= s.max) && (s.min == null || f >= s.min);
  // keep every out-of-range reading, and an in-range one every 15 minutes, so the log stays readable
  const keep = !ok || !s.last_store || (now - Date.parse(s.last_store)) / 60000 >= STORE_EVERY_MIN;
  if (keep) await env.DB.prepare("INSERT INTO sensor_readings (signup_id, slot, ref, equip, f, ok, at) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(s.signup_id, s.slot, s.ref, s.equip, f, ok ? 1 : 0, nowIso).run();
  await env.DB.prepare("UPDATE sensors SET last_at = ?, last_f = ?" + (keep ? ", last_store = ?" : "") + " WHERE key_hash = ?").bind(...(keep ? [nowIso, f, nowIso, s.key_hash] : [nowIso, f, s.key_hash])).run();
  if (Math.random() < 0.02) await env.DB.prepare("DELETE FROM sensor_readings WHERE at < ?").bind(new Date(Date.now() - KEEP_DAYS * 864e5).toISOString()).run();
  let alerted = 0;
  if (!ok && (!s.last_alert || (now - Date.parse(s.last_alert)) / 60000 >= ALERT_GAP_MIN)) {
    await env.DB.prepare("UPDATE sensors SET last_alert = ? WHERE key_hash = ?").bind(nowIso, s.key_hash).run();
    const subs = (await env.DB.prepare("SELECT endpoint, prefs FROM push_subs WHERE signup_id = ?").bind(s.signup_id).all()).results;
    for (const p of subs) {
      if (JSON.parse(p.prefs || "{}").temp === false) continue;
      const st = await queue(env, p.endpoint, `${row.store || "CookAIe"}: ${s.name || "Sensor"} at ${f}°F`, `Should be ${limitText(s)}. Sent by its sensor. Check it and write what you did in Checks.`, "temp-" + s.ref);
      if (st >= 200 && st < 300) alerted++;
    }
  }
  return json({ ok: true, inRange: ok, f, alerted });
}

// the app's calls (owner or any phone of the store), with the account id or a shared-phone token
export async function sensorApi(env, op, b, acc) {
  const sid = acc.row.id, slot = acc.slot;
  if (op === "pull") {
    const since = Math.max(0, parseInt(b.since) || 0);
    const rs = (await env.DB.prepare("SELECT id, ref, equip, f, ok, at FROM sensor_readings WHERE signup_id = ? AND slot = ? AND id > ? ORDER BY id LIMIT 500").bind(sid, slot, since).all()).results;
    return json({ readings: rs });
  }
  if (op === "list") {
    const rs = (await env.DB.prepare("SELECT ref, equip, name, min, max, created, last_at, last_f FROM sensors WHERE signup_id = ? AND slot = ? ORDER BY created").bind(sid, slot).all()).results;
    return json({ sensors: rs });
  }
  if (acc.member) return json({ error: "Only the manager's phone can add or remove sensors." }, 403);
  if (op === "add") {
    if (!planInfo(acc.row).ok) return json({ error: "Sensors are on the Crew, Kitchen and Group plans." }, 402);
    const n = (await env.DB.prepare("SELECT COUNT(*) n FROM sensors WHERE signup_id = ?").bind(sid).first()).n;
    if (n >= MAX_SENSORS) return json({ error: `Up to ${MAX_SENSORS} sensors per account. Remove one first.` }, 403);
    const equip = clean(b.equip, 40); if (!equip) return json({ error: "Pick the equipment first." }, 400);
    const key = "ck_" + hex(crypto.getRandomValues(new Uint8Array(24))), ref = hex(crypto.getRandomValues(new Uint8Array(4)));
    const min = numOr(b.min), max = numOr(b.max);
    await env.DB.prepare("INSERT INTO sensors (key_hash, ref, signup_id, slot, equip, name, min, max, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(await sha(key), ref, sid, slot, equip, clean(b.name, 60), min, max, new Date().toISOString()).run();
    return json({ ok: true, key, ref });
  }
  if (op === "limits") { // keep the server's limits in step with the equipment's
    await env.DB.prepare("UPDATE sensors SET name = ?, min = ?, max = ? WHERE signup_id = ? AND slot = ? AND equip = ?").bind(clean(b.name, 60), numOr(b.min), numOr(b.max), sid, slot, clean(b.equip, 40)).run();
    return json({ ok: true });
  }
  if (op === "remove") {
    await env.DB.prepare("DELETE FROM sensors WHERE signup_id = ? AND ref = ?").bind(sid, clean(b.ref, 12)).run();
    return json({ ok: true });
  }
  return json({ error: "Not found" }, 404);
}
