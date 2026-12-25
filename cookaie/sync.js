// Shared sync: every phone in a store works offline and sends small changes when it can.
// The Worker keeps one copy of each store, a history of every change (who, what, when),
// and flags a conflict when a change lands on a value someone else just changed.
import { applyChange, getPath, same } from "./syncpath.js";

export const SYNC_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS sync_docs (key TEXT PRIMARY KEY, signup_id TEXT NOT NULL, slot TEXT NOT NULL, name TEXT,
    seq INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL, updated TEXT)`,
  `CREATE TABLE IF NOT EXISTS sync_changes (store_key TEXT NOT NULL, seq INTEGER NOT NULL, path TEXT NOT NULL, val TEXT,
    old TEXT, del INTEGER DEFAULT 0, at_idx INTEGER, who TEXT, device TEXT, at TEXT NOT NULL, conflict INTEGER DEFAULT 0,
    PRIMARY KEY (store_key, seq))`,
  `CREATE INDEX IF NOT EXISTS sync_changes_path ON sync_changes (store_key, path)`,
  `CREATE TABLE IF NOT EXISTS sync_devices (token_hash TEXT PRIMARY KEY, signup_id TEXT NOT NULL, slot TEXT NOT NULL,
    role TEXT NOT NULL, name TEXT, created TEXT, last_seen TEXT)`,
  `CREATE TABLE IF NOT EXISTS sync_codes (code_hash TEXT PRIMARY KEY, signup_id TEXT NOT NULL, slot TEXT NOT NULL, expires TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS sync_fails (ip_hash TEXT NOT NULL, at TEXT NOT NULL)`,
];

const MAX_DOC = 1_900_000, MAX_BATCH = 400, PAID = ["crew", "kitchen", "group"];
const DEVICE_LIMIT = { crew: 5, kitchen: 50, group: 50, trial: 50 };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const clean = (s, n) => String(s ?? "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, n);
const hex = buf => [...new Uint8Array(buf)].map(x => x.toString(16).padStart(2, "0")).join("");
const sha = async s => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
const randHex = n => hex(crypto.getRandomValues(new Uint8Array(n)));
const CODE_ABC = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const newCode = () => [...crypto.getRandomValues(new Uint8Array(8))].map(x => CODE_ABC[x % CODE_ABC.length]).join("");
const docKey = (sid, slot) => `${sid}:${slot}`;

export function planInfo(row) {
  const live = ["active", "trialing", "past_due"].includes(row.sub_status);
  const trialOn = row.trial_end && new Date(row.trial_end) > new Date();
  const plan = row.plan || "crew";
  // the 7-day trial has every feature on, whatever plan was picked
  const trial = !live && !!trialOn;
  return { plan: trial ? "trial" : plan, picked: plan, trial, ok: trial || (PAID.includes(plan) && live), subStatus: row.sub_status || null, trialStart: row.trial_start, trialEnd: row.trial_end, store: row.store, quantity: trial ? 3 : (row.quantity || (plan === "group" ? 3 : 1)) };
}
const notPaid = () => json({ error: "Sharing between phones is on the Crew, Kitchen and Group plans. Your plan or trial has ended." }, 402);

export async function deviceFor(env, token) {
  if (!token || typeof token !== "string" || token.length < 40) return null;
  const d = await env.DB.prepare("SELECT * FROM sync_devices WHERE token_hash = ?").bind(await sha(token)).first();
  if (!d) return null;
  const row = await env.DB.prepare("SELECT * FROM signups WHERE id = ?").bind(d.signup_id).first();
  if (!row) return null;
  const now = new Date().toISOString();
  if (!d.last_seen || Date.now() - Date.parse(d.last_seen) > 60e3) await env.DB.prepare("UPDATE sync_devices SET last_seen = ? WHERE token_hash = ?").bind(now, d.token_hash).run();
  return { d, row };
}
async function addDevice(env, sid, slot, role, name) {
  const token = randHex(24), now = new Date().toISOString();
  await env.DB.prepare("INSERT INTO sync_devices (token_hash, signup_id, slot, role, name, created, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(await sha(token), sid, slot, role, name, now, now).run();
  return token;
}
const getDoc = (env, key) => env.DB.prepare("SELECT * FROM sync_docs WHERE key = ?").bind(key).first();
async function storesOf(env, sid) {
  return (await env.DB.prepare("SELECT slot, name, seq, updated FROM sync_docs WHERE signup_id = ? ORDER BY slot").bind(sid).all()).results;
}
const rowChange = r => ({ seq: r.seq, p: JSON.parse(r.path), ...(r.del ? { d: 1 } : { v: r.val == null ? null : JSON.parse(r.val) }), ...(r.at_idx != null ? { at: r.at_idx } : {}), who: r.who, device: r.device, when: r.at, conflict: !!r.conflict });

async function pullBody(env, d, row, since) {
  const doc = await getDoc(env, docKey(d.signup_id, d.slot));
  if (!doc) return { error: "This store is not shared yet." };
  const info = planInfo(row);
  const base = { seq: doc.seq, slot: d.slot, storeName: doc.name || row.store, role: d.role, account: { store: row.store, plan: info.picked, subStatus: info.subStatus, trialStart: info.trialStart, trialEnd: info.trialEnd, ok: info.ok } };
  since = Number.isInteger(since) ? since : -1;
  if (since === doc.seq) return base;
  if (since >= 0 && since < doc.seq && doc.seq - since <= MAX_BATCH) {
    const rs = (await env.DB.prepare("SELECT * FROM sync_changes WHERE store_key = ? AND seq > ? ORDER BY seq").bind(doc.key, since).all()).results;
    if (rs.length === doc.seq - since) return { ...base, changes: rs.map(rowChange) };
  }
  return { ...base, data: JSON.parse(doc.data) };
}

export async function syncApi(env, request, op, b) {
  const ip = request.headers.get("cf-connecting-ip") || "";
  if (op === "enable") {
    // the account owner's phone: possession of the account id proves it
    const row = await env.DB.prepare("SELECT * FROM signups WHERE id = ?").bind(clean(b.id, 40)).first();
    if (!row) return json({ error: "Account not found on this device" }, 404);
    if (!planInfo(row).ok) return notPaid();
    const key = docKey(row.id, "main");
    let doc = await getDoc(env, key);
    if (!doc) {
      const data = JSON.stringify(b.data && typeof b.data === "object" ? b.data : {});
      if (data.length > MAX_DOC) return json({ error: "This store's data is too big to share. Clear old days on the Import and export tab first." }, 413);
      await env.DB.prepare("INSERT INTO sync_docs (key, signup_id, slot, name, seq, data, updated) VALUES (?, ?, 'main', ?, 0, ?, ?)").bind(key, row.id, row.store, data, new Date().toISOString()).run();
      doc = await getDoc(env, key);
    }
    const token = await addDevice(env, row.id, "main", "owner", clean(b.name, 40) || "Owner's phone");
    const d = { signup_id: row.id, slot: "main", role: "owner" };
    return json({ token, fresh: doc.seq === 0, ...(await pullBody(env, d, row, -1)), stores: await storesOf(env, row.id) });
  }
  if (op === "join") {
    const ipHash = (await sha(ip + "|cookaie")).slice(0, 16), hourAgo = new Date(Date.now() - 3600e3).toISOString();
    const fails = await env.DB.prepare("SELECT COUNT(*) AS n FROM sync_fails WHERE ip_hash = ? AND at > ?").bind(ipHash, hourAgo).first();
    if (fails && fails.n >= 10) return json({ error: "Too many wrong codes. Try again in an hour." }, 429);
    const code = clean(b.code, 20).toUpperCase().replace(/[^A-Z0-9]/g, "");
    const c = code && await env.DB.prepare("SELECT * FROM sync_codes WHERE code_hash = ?").bind(await sha(code)).first();
    if (!c || c.expires < new Date().toISOString()) {
      await env.DB.prepare("INSERT INTO sync_fails (ip_hash, at) VALUES (?, ?)").bind(ipHash, new Date().toISOString()).run();
      return json({ error: "That code is wrong or has expired. Ask your manager for a new one." }, 404);
    }
    const row = await env.DB.prepare("SELECT * FROM signups WHERE id = ?").bind(c.signup_id).first();
    if (!row) return json({ error: "That store no longer exists." }, 404);
    const info = planInfo(row);
    if (!info.ok) return notPaid();
    const n = (await env.DB.prepare("SELECT COUNT(*) AS n FROM sync_devices WHERE signup_id = ?").bind(row.id).first()).n;
    if (n >= DEVICE_LIMIT[info.plan]) return json({ error: `The ${info.plan[0].toUpperCase() + info.plan.slice(1)} plan allows ${DEVICE_LIMIT[info.plan]} phones. Remove one under Shared phones, or move up to Kitchen for unlimited.` }, 403);
    const token = await addDevice(env, row.id, c.slot, "member", clean(b.name, 40) || "Crew phone");
    return json({ token, ...(await pullBody(env, { signup_id: row.id, slot: c.slot, role: "member" }, row, -1)) });
  }

  const got = await deviceFor(env, b.token);
  if (!got) return json({ error: "This phone is no longer connected to the store.", gone: true }, 401);
  const { d, row } = got, owner = d.role === "owner", key = docKey(d.signup_id, d.slot);

  if (op === "pull") return json(await pullBody(env, d, row, b.since));

  if (op === "push") {
    if (!planInfo(row).ok) return notPaid();
    const changes = Array.isArray(b.changes) ? b.changes.slice(0, MAX_BATCH) : [];
    const who = clean(b.who, 40) || d.name, now = new Date().toISOString();
    for (let tries = 0; tries < 4; tries++) {
      const doc = await getDoc(env, key);
      if (!doc) return json({ error: "This store is not shared yet." }, 404);
      let data = JSON.parse(doc.data);
      const conflicts = [], rows = [];
      let seq = doc.seq;
      for (const c of changes) {
        if (!Array.isArray(c.p) || c.p.some(s => typeof s !== "string") || c.p.length > 12) continue;
        const cur = getPath(data, c.p);
        const theirs = Number.isInteger(c.base) && c.base < doc.seq && !same(cur, c.o) && !same(cur, c.d ? undefined : c.v);
        if (theirs) {
          const last = await env.DB.prepare("SELECT who, at FROM sync_changes WHERE store_key = ? AND path = ? ORDER BY seq DESC LIMIT 1").bind(key, JSON.stringify(c.p)).first();
          conflicts.push({ p: c.p, theirs: cur === undefined ? null : cur, yours: c.d ? null : c.v, by: last?.who || "someone", when: last?.at || null });
        }
        data = applyChange(data, c);
        seq++;
        rows.push([key, seq, JSON.stringify(c.p), c.d ? null : JSON.stringify(c.v ?? null), cur === undefined ? null : JSON.stringify(cur), c.d ? 1 : 0, Number.isInteger(c.at) ? c.at : null, who, d.name, now, theirs ? 1 : 0]);
      }
      if (!rows.length) return json({ seq: doc.seq, conflicts: [] });
      const text = JSON.stringify(data);
      if (text.length > MAX_DOC) return json({ error: "This store's data is too big to share. Clear old days on the Import and export tab first." }, 413);
      const up = await env.DB.prepare("UPDATE sync_docs SET data = ?, seq = ?, updated = ? WHERE key = ? AND seq = ?").bind(text, seq, now, key, doc.seq).run();
      if (!up.meta?.changes) continue; // another phone saved first: read again and re-apply
      const INS = "INSERT OR IGNORE INTO sync_changes (store_key, seq, path, val, old, del, at_idx, who, device, at, conflict) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";
      for (let i = 0; i < rows.length; i += 50) await env.DB.batch(rows.slice(i, i + 50).map(r => env.DB.prepare(INS).bind(...r)));
      if (Math.random() < 0.02) await env.DB.prepare("DELETE FROM sync_changes WHERE store_key = ? AND at < ?").bind(key, new Date(Date.now() - 90 * 864e5).toISOString()).run();
      return json({ seq, first: doc.seq + 1, conflicts });
    }
    return json({ error: "Busy saving. Trying again shortly." }, 409);
  }

  if (op === "history") {
    const lim = Math.min(Math.max(parseInt(b.limit) || 60, 1), 200);
    const q = b.path ? env.DB.prepare("SELECT * FROM sync_changes WHERE store_key = ? AND path LIKE ? ORDER BY seq DESC LIMIT ?").bind(key, JSON.stringify(b.path).slice(0, -1) + "%", lim)
      : b.before ? env.DB.prepare("SELECT * FROM sync_changes WHERE store_key = ? AND seq < ? ORDER BY seq DESC LIMIT ?").bind(key, parseInt(b.before) || 0, lim)
      : env.DB.prepare("SELECT * FROM sync_changes WHERE store_key = ? ORDER BY seq DESC LIMIT ?").bind(key, lim);
    return json({ changes: (await q.all()).results.map(r => ({ ...rowChange(r), old: r.old == null ? null : JSON.parse(r.old) })) });
  }

  if (op === "devices") {
    const rs = (await env.DB.prepare("SELECT token_hash, slot, role, name, created, last_seen FROM sync_devices WHERE signup_id = ? ORDER BY created").bind(d.signup_id).all()).results;
    const info = planInfo(row);
    return json({ limit: DEVICE_LIMIT[info.plan] || 1, devices: rs.map(r => ({ ref: r.token_hash.slice(0, 12), slot: r.slot, role: r.role, name: r.name, created: r.created, lastSeen: r.last_seen, me: r.token_hash === d.token_hash })) });
  }
  if (op === "rename") {
    await env.DB.prepare("UPDATE sync_devices SET name = ? WHERE token_hash = ?").bind(clean(b.name, 40) || d.name, d.token_hash).run();
    return json({ ok: true });
  }
  if (op === "leave") {
    await env.DB.prepare("DELETE FROM sync_devices WHERE token_hash = ?").bind(d.token_hash).run();
    return json({ ok: true });
  }

  // the other stores on this account, for transfers (any phone of the account)
  if (op === "peers") return json({ stores: (await storesOf(env, d.signup_id)).filter(x => x.slot !== d.slot).map(x => ({ slot: x.slot, name: x.name })) });
  // send stock to another store of the same account: it lands in that store's inbox to accept
  if (op === "transfer") {
    if (!planInfo(row).ok) return notPaid();
    const to = clean(b.to, 20);
    if (!to || to === d.slot) return json({ error: "Pick the store to send to." }, 400);
    const lines = (Array.isArray(b.lines) ? b.lines : []).slice(0, 40).map(l => ({ name: clean(l.name, 80), unit: clean(l.unit, 20), qty: Math.max(0, Math.min(1e6, Number(l.qty) || 0)), cost: Math.max(0, Math.min(1e5, Number(l.cost) || 0)) })).filter(l => l.name && l.qty > 0);
    if (!lines.length) return json({ error: "Add at least one item with a quantity." }, 400);
    const tkey = docKey(d.signup_id, to), from = (await getDoc(env, key))?.name || "another store";
    const entry = { id: "tr" + Date.now().toString(36) + randHex(3), from, fromSlot: d.slot, who: clean(b.who, 40) || d.name, at: new Date().toISOString(), lines };
    for (let tries = 0; tries < 4; tries++) {
      const doc = await getDoc(env, tkey);
      if (!doc) return json({ error: "That store was not found." }, 404);
      let data = JSON.parse(doc.data);
      const c = Array.isArray(data.inbox) ? { p: ["inbox", "#id=" + entry.id], v: entry, at: 0 } : { p: ["inbox"], v: [entry] };
      data = applyChange(data, c);
      const seq = doc.seq + 1, text = JSON.stringify(data), now = entry.at;
      const up = await env.DB.prepare("UPDATE sync_docs SET data = ?, seq = ?, updated = ? WHERE key = ? AND seq = ?").bind(text, seq, now, tkey, doc.seq).run();
      if (!up.meta?.changes) continue;
      await env.DB.prepare("INSERT OR IGNORE INTO sync_changes (store_key, seq, path, val, old, del, at_idx, who, device, at, conflict) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").bind(tkey, seq, JSON.stringify(c.p), JSON.stringify(c.v), null, 0, c.at ?? null, entry.who + " (" + from + ")", d.name, now, 0).run();
      return json({ ok: true, id: entry.id });
    }
    return json({ error: "Busy saving. Try again shortly." }, 409);
  }

  // everything below is for the owner's phone only
  if (!owner) return json({ error: "Only the owner's phone can do that." }, 403);
  if (op === "code") {
    const slot = clean(b.slot, 20) || d.slot;
    if (!(await getDoc(env, docKey(d.signup_id, slot)))) return json({ error: "Store not found." }, 404);
    if (!planInfo(row).ok) return notPaid();
    const code = newCode(), expires = new Date(Date.now() + 864e5).toISOString();
    await env.DB.prepare("DELETE FROM sync_codes WHERE signup_id = ? AND expires < ?").bind(d.signup_id, new Date().toISOString()).run();
    await env.DB.prepare("INSERT INTO sync_codes (code_hash, signup_id, slot, expires) VALUES (?, ?, ?, ?)").bind(await sha(code), d.signup_id, slot, expires).run();
    return json({ code: code.slice(0, 4) + "-" + code.slice(4), expires });
  }
  if (op === "forget") {
    const ref = clean(b.ref, 12);
    const rs = (await env.DB.prepare("SELECT token_hash FROM sync_devices WHERE signup_id = ?").bind(d.signup_id).all()).results.filter(r => r.token_hash.startsWith(ref) && r.token_hash !== d.token_hash);
    for (const r of rs) await env.DB.prepare("DELETE FROM sync_devices WHERE token_hash = ?").bind(r.token_hash).run();
    return json({ removed: rs.length });
  }
  if (op === "stores") return json({ stores: await storesOf(env, d.signup_id), quantity: planInfo(row).quantity, plan: planInfo(row).plan });
  if (op === "addstore") {
    const info = planInfo(row);
    if (!["group", "trial"].includes(info.plan) || !info.ok) return json({ error: "More than one store is on the Group plan." }, 403);
    const stores = await storesOf(env, d.signup_id);
    if (stores.length >= info.quantity) return json({ error: `Your Group plan covers ${info.quantity} stores. Add locations under Manage billing first.` }, 403);
    const slot = "s" + (stores.length + 1) + randHex(2), name = clean(b.name, 80) || `Store ${stores.length + 1}`;
    const data = JSON.stringify(b.data && typeof b.data === "object" ? b.data : {});
    if (data.length > MAX_DOC) return json({ error: "Too big." }, 413);
    await env.DB.prepare("INSERT INTO sync_docs (key, signup_id, slot, name, seq, data, updated) VALUES (?, ?, ?, ?, 0, ?, ?)").bind(docKey(d.signup_id, slot), d.signup_id, slot, name, data, new Date().toISOString()).run();
    return json({ slot, name, stores: await storesOf(env, d.signup_id) });
  }
  if (op === "switch") {
    const slot = clean(b.slot, 20);
    if (!(await getDoc(env, docKey(d.signup_id, slot)))) return json({ error: "Store not found." }, 404);
    await env.DB.prepare("UPDATE sync_devices SET slot = ? WHERE token_hash = ?").bind(slot, d.token_hash).run();
    return json(await pullBody(env, { ...d, slot }, row, -1));
  }
  if (op === "rollup") {
    const rs = (await env.DB.prepare("SELECT slot, name, data, updated FROM sync_docs WHERE signup_id = ? ORDER BY slot").bind(d.signup_id).all()).results;
    const cut = new Date(Date.now() - 15 * 864e5).toISOString().slice(0, 10);
    return json({ stores: rs.map(r => {
      const x = JSON.parse(r.data);
      const days = {}; for (const [k, v] of Object.entries(x.days || {})) if (k >= cut) days[k] = v;
      return { slot: r.slot, name: r.name, updated: r.updated, data: { ...x, days, log: [] } };
    }) });
  }
  return json({ error: "Not found" }, 404);
}
