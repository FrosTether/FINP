// CookAIe <-> Square: read-only connection so a store can keep Square (even Square Free) for its register
// and use CookAIe for inventory and food cost. Scopes are read-only: merchant profile, items, orders.
// Settings (Secrets in the Cloudflare dashboard): SQUARE_APP_ID, SQUARE_APP_SECRET, optional SQUARE_WEBHOOK_KEY.
// SQUARE_ENV is "sandbox" (default) or "production" (wrangler.toml [vars]).
const VERSION = "2025-12-17";
const SCOPES = ["MERCHANT_PROFILE_READ", "ITEMS_READ", "ORDERS_READ"];
const base = env => (env.SQUARE_ENV === "production" ? "https://connect.squareup.com" : "https://connect.squareupsandbox.com");
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const enc = new TextEncoder(), dec = new TextDecoder();
const b64 = u8 => btoa(String.fromCharCode(...u8));
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));

export const SQUARE_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS square_links (account_id TEXT PRIMARY KEY, merchant_id TEXT, merchant_name TEXT, locations TEXT, location_id TEXT,
    access_enc TEXT, refresh_enc TEXT, expires_at TEXT, env TEXT, status TEXT, connected_at TEXT, last_sync TEXT)`,
  `CREATE TABLE IF NOT EXISTS square_states (state TEXT PRIMARY KEY, account_id TEXT NOT NULL, created TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS square_log (at TEXT NOT NULL, account_id TEXT, step TEXT, message TEXT)`,
];

// tokens are stored encrypted with a key derived from the app secret
async function tokenKey(env) {
  const raw = await crypto.subtle.digest("SHA-256", enc.encode((env.SQUARE_APP_SECRET || "") + "|cookaie-square-tokens"));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}
async function seal(env, text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await tokenKey(env), enc.encode(text)));
  return b64(iv) + "." + b64(ct);
}
async function unseal(env, s) {
  if (!s) return null;
  const [iv, ct] = s.split(".");
  return dec.decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv) }, await tokenKey(env), unb64(ct)));
}

async function sq(env, token, method, path, body) {
  const r = await fetch(base(env) + path, {
    method, body: body ? JSON.stringify(body) : undefined,
    headers: { authorization: "Bearer " + token, "square-version": VERSION, "content-type": "application/json" },
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j?.errors?.[0]?.detail || "Square error " + r.status); e.status = r.status; throw e; }
  return j;
}
async function oauth(env, path, body, auth) {
  const r = await fetch(base(env) + path, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", "square-version": VERSION, ...(auth ? { authorization: auth } : {}) } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j?.errors?.[0]?.detail || j?.message || "Square sign-in error " + r.status);
  return j;
}

async function saveTokens(env, accountId, t) {
  await env.DB.prepare("UPDATE square_links SET access_enc = ?, refresh_enc = COALESCE(?, refresh_enc), expires_at = ? WHERE account_id = ?")
    .bind(await seal(env, t.access_token), t.refresh_token ? await seal(env, t.refresh_token) : null, t.expires_at || null, accountId).run();
}
// a usable access token, refreshed when it has 8 days or less left (Square tokens last 30 days)
async function accessToken(env, link) {
  const left = link.expires_at ? Date.parse(link.expires_at) - Date.now() : Infinity;
  if (left > 8 * 864e5) return unseal(env, link.access_enc);
  const refresh = await unseal(env, link.refresh_enc);
  if (!refresh) return unseal(env, link.access_enc);
  const t = await oauth(env, "/oauth2/token", { client_id: env.SQUARE_APP_ID, client_secret: env.SQUARE_APP_SECRET, grant_type: "refresh_token", refresh_token: refresh });
  await saveTokens(env, link.account_id, t);
  return t.access_token;
}

function localDay(iso, tz) {
  try { return new Intl.DateTimeFormat("en-CA", { timeZone: tz || "UTC", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso)); }
  catch { return iso.slice(0, 10); }
}

// Square webhook: header x-square-hmacsha256-signature = base64(HMAC-SHA256(signature key, notification URL + raw body))
export async function verifySquare(env, url, body, header) {
  if (!env.SQUARE_WEBHOOK_KEY || !header) return false;
  const key = await crypto.subtle.importKey("raw", enc.encode(env.SQUARE_WEBHOOK_KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = b64(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(url + body))));
  return mac.length === header.length && [...mac].reduce((d, c, i) => d | (c.charCodeAt(0) ^ header.charCodeAt(i)), 0) === 0;
}

export async function squareWebhook(request, env, url) {
  const body = await request.text();
  const notifyUrl = env.SQUARE_WEBHOOK_URL || url.origin + url.pathname;
  if (!(await verifySquare(env, notifyUrl, body, request.headers.get("x-square-hmacsha256-signature")))) return json({ error: "Bad signature" }, 403);
  let ev; try { ev = JSON.parse(body); } catch { return json({ error: "Bad request" }, 400); }
  if (ev.type === "oauth.authorization.revoked" && ev.merchant_id) {
    await env.DB.prepare("UPDATE square_links SET status = 'revoked', access_enc = NULL, refresh_enc = NULL WHERE merchant_id = ?").bind(ev.merchant_id).run();
  }
  return json({ received: true });
}

// GET /api/square/callback?code=...&state=... (Square sends the owner back here)
export async function squareCallback(env, url) {
  const back = (q) => Response.redirect(url.origin + "/?square=" + q, 302);
  const state = url.searchParams.get("state") || "", code = url.searchParams.get("code");
  if (url.searchParams.get("error")) return back("cancel");
  const st = state && await env.DB.prepare("SELECT * FROM square_states WHERE state = ?").bind(state).first();
  if (!st || Date.now() - Date.parse(st.created) > 15 * 60e3 || !code) return back("expired");
  await env.DB.prepare("DELETE FROM square_states WHERE state = ?").bind(state).run();
  let step = "token";
  try {
    const t = await oauth(env, "/oauth2/token", { client_id: env.SQUARE_APP_ID, client_secret: env.SQUARE_APP_SECRET, code, grant_type: "authorization_code" });
    step = "save";
    const m = await sq(env, t.access_token, "GET", "/v2/merchants/me").catch(() => ({}));
    const L = await sq(env, t.access_token, "GET", "/v2/locations").catch(() => ({ locations: [] }));
    const locs = (L.locations || []).filter(l => l.status !== "INACTIVE").map(l => ({ id: l.id, name: l.name || l.id, tz: l.timezone || "UTC" }));
    await env.DB.prepare(`INSERT INTO square_links (account_id, merchant_id, merchant_name, locations, location_id, env, status, connected_at)
      VALUES (?, ?, ?, ?, ?, ?, 'connected', ?) ON CONFLICT(account_id) DO UPDATE SET merchant_id = excluded.merchant_id, merchant_name = excluded.merchant_name,
      locations = excluded.locations, location_id = COALESCE(square_links.location_id, excluded.location_id), env = excluded.env, status = 'connected', connected_at = excluded.connected_at`)
      .bind(st.account_id, t.merchant_id || m.merchant?.id || null, m.merchant?.business_name || null, JSON.stringify(locs), locs.length === 1 ? locs[0].id : null, env.SQUARE_ENV || "sandbox", new Date().toISOString()).run();
    await saveTokens(env, st.account_id, t);
    return back("connected");
  } catch (e) {
    // keep the reason (never tokens) so a failed connection can be diagnosed
    console.error("square callback failed", step, e && e.message);
    await env.DB.prepare("INSERT INTO square_log (at, account_id, step, message) VALUES (?, ?, ?, ?)").bind(new Date().toISOString(), st.account_id, step, String(e && e.message || e).slice(0, 300)).run().catch(() => {});
    return back("error");
  }
}

// POST /api/square/* with the store's account row already looked up
export async function squareApi(env, url, path, b, row) {
  const configured = !!(env.SQUARE_APP_ID && env.SQUARE_APP_SECRET);
  const link = await env.DB.prepare("SELECT * FROM square_links WHERE account_id = ?").bind(row.id).first();
  const live = link && link.status === "connected" && link.access_enc;
  const status = () => ({ configured, connected: !!live, revoked: link?.status === "revoked", env: env.SQUARE_ENV || "sandbox", merchantName: link?.merchant_name || null,
    locations: link?.locations ? JSON.parse(link.locations).map(l => ({ id: l.id, name: l.name })) : [], locationId: link?.location_id || null, lastSync: link?.last_sync || null });

  if (path === "status") return json(status());
  if (!configured) return json({ error: "The Square connection is not set up yet" }, 503);
  if ((row.plan || "crew") === "free") return json({ error: "The Square connection comes with the Crew, Kitchen and Group plans" }, 403);

  if (path === "connect") {
    const state = crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "");
    await env.DB.prepare("DELETE FROM square_states WHERE created < ?").bind(new Date(Date.now() - 3600e3).toISOString()).run();
    await env.DB.prepare("INSERT INTO square_states (state, account_id, created) VALUES (?, ?, ?)").bind(state, row.id, new Date().toISOString()).run();
    const q = new URLSearchParams({ client_id: env.SQUARE_APP_ID, scope: SCOPES.join(" "), state });
    return json({ url: base(env) + "/oauth2/authorize?" + q.toString() });
  }
  if (path === "disconnect") {
    if (link) {
      const tok = await unseal(env, link.access_enc).catch(() => null);
      if (tok) await oauth(env, "/oauth2/revoke", { client_id: env.SQUARE_APP_ID, access_token: tok }, "Client " + env.SQUARE_APP_SECRET).catch(() => {});
      await env.DB.prepare("DELETE FROM square_links WHERE account_id = ?").bind(row.id).run();
    }
    return json({ ...status(), connected: false, merchantName: null, locations: [], locationId: null });
  }
  if (!live) return json({ error: "Square is not connected" }, 409);
  const locs = JSON.parse(link.locations || "[]");

  if (path === "location") {
    const loc = locs.find(l => l.id === b.locationId);
    if (!loc) return json({ error: "Unknown location" }, 400);
    await env.DB.prepare("UPDATE square_links SET location_id = ? WHERE account_id = ?").bind(loc.id, row.id).run();
    return json({ ...status(), locationId: loc.id });
  }

  let token;
  try { token = await accessToken(env, link); }
  catch { await env.DB.prepare("UPDATE square_links SET status = 'revoked' WHERE account_id = ?").bind(row.id).run(); return json({ error: "Square sign-in ran out. Connect Square again." }, 401); }

  if (path === "menu") {
    const objs = []; let cursor = null, pages = 0;
    do { const j = await sq(env, token, "GET", "/v2/catalog/list?types=ITEM,CATEGORY,MODIFIER_LIST" + (cursor ? "&cursor=" + encodeURIComponent(cursor) : "")); objs.push(...(j.objects || [])); cursor = j.cursor; } while (cursor && ++pages < 20);
    const cats = Object.fromEntries(objs.filter(o => o.type === "CATEGORY").map(o => [o.id, o.category_data?.name || ""]));
    const mlists = Object.fromEntries(objs.filter(o => o.type === "MODIFIER_LIST" && !o.is_deleted).map(o => [o.id, o.modifier_list_data || {}]));
    // a dish's choice groups (Square modifier lists): min picks, max picks (0 = no limit), options with prices in cents
    const modsOf = d => (d.modifier_list_info || []).filter(i => i.enabled !== false && mlists[i.modifier_list_id]).slice(0, 12).map(i => {
      const L = mlists[i.modifier_list_id], single = L.selection_type === "SINGLE";
      const min = Number(i.min_selected_modifiers) > 0 ? Number(i.min_selected_modifiers) : 0;
      const max = Number(i.max_selected_modifiers) > 0 ? Number(i.max_selected_modifiers) : (single ? 1 : 0);
      const opts = (L.modifiers || []).filter(m => !m.is_deleted && m.modifier_data?.name).slice(0, 40).map(m => ({ n: String(m.modifier_data.name).slice(0, 40), priceC: Number(m.modifier_data.price_money?.amount) || 0 }));
      return { name: String(L.name || "Choices").slice(0, 30), min: Math.min(min, 20), max: Math.min(Math.max(max, max ? min : 0), 20), opts };
    }).filter(g => g.opts.length);
    const dishes = [];
    for (const o of objs) {
      if (o.type !== "ITEM" || o.is_deleted || o.item_data?.is_archived) continue;
      const d = o.item_data || {}, catId = d.reporting_category?.id || d.categories?.[0]?.id || d.category_id, vars = d.variations || [];
      const list = vars.length ? vars : [{ id: o.id, item_variation_data: {} }];
      for (const v of list) {
        const vd = v.item_variation_data || {}, many = list.length > 1 && vd.name && !/^regular$/i.test(vd.name);
        dishes.push({ name: (d.name || "") + (many ? " (" + vd.name + ")" : ""), priceC: vd.price_money?.amount ?? null, category: cats[catId] || "", squareId: v.id, mods: modsOf(d) });
      }
    }
    return json({ dishes: dishes.filter(x => x.name).slice(0, 1000) });
  }

  if (path === "sales") {
    const loc = locs.find(l => l.id === (b.locationId || link.location_id)) || (locs.length === 1 ? locs[0] : null);
    if (!loc) return json({ error: "Pick a Square location first" }, 400);
    const end = new Date(), start = new Date(Math.max(Date.parse(b.since || 0) || 0, end.getTime() - 31 * 864e5));
    const orders = []; let cursor = null, pages = 0;
    do {
      const j = await sq(env, token, "POST", "/v2/orders/search", { location_ids: [loc.id], limit: 500, ...(cursor ? { cursor } : {}),
        query: { filter: { state_filter: { states: ["COMPLETED"] }, date_time_filter: { closed_at: { start_at: start.toISOString(), end_at: end.toISOString() } } }, sort: { sort_field: "CLOSED_AT", sort_order: "ASC" } } });
      for (const o of j.orders || []) {
        const lines = (o.line_items || []).map(li => ({ name: (li.name || "Item") + (li.variation_name && !/^regular$/i.test(li.variation_name) ? " (" + li.variation_name + ")" : ""), qty: Number(li.quantity) || 0 })).filter(l => l.qty > 0);
        if (lines.length) orders.push({ id: o.id, day: localDay(o.closed_at || o.created_at, loc.tz), lines });
      }
      cursor = j.cursor;
    } while (cursor && ++pages < 40);
    await env.DB.prepare("UPDATE square_links SET last_sync = ? WHERE account_id = ?").bind(end.toISOString(), row.id).run();
    return json({ location: loc.name, start: start.toISOString(), end: end.toISOString(), orders });
  }
  return json({ error: "Not found" }, 404);
}
