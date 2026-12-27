// CookAIe server: serves the app (static files in ./public), records free-trial sign-ups,
// and runs plan billing through Stripe's own hosted pages. Card details never reach this code.
// Settings (all added as Secrets in the Cloudflare dashboard, never in this repo):
//   STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, STRIPE_PRICE_CREW, STRIPE_PRICE_KITCHEN, STRIPE_PRICE_GROUP
//   ANTHROPIC_API_KEY (Cookie AI for stores without their own key); optional AI_STORE_CAP_USD, AI_MONTH_CAP_USD
// Read sign-ups with:
//   npx wrangler d1 execute cookaie-db --remote --command "select * from signups order by created desc"
import { SQUARE_SCHEMA, squareApi, squareCallback, squareWebhook } from "./square.js";
import { SYNC_SCHEMA, syncApi, deviceFor } from "./sync.js";
import { SENSOR_SCHEMA, sensorReading, sensorApi } from "./sensor.js";
import { AI_SCHEMA, aiApi } from "./aiproxy.js";
import { PUSH_SCHEMA, pushApi, pushCron } from "./push.js";
import { ensureStripe, stripeEvent, stripeKey, stripeIsLive, planFromLookup, stripeSetupAt } from "./stripesetup.js";
const TRIAL_DAYS = 7;
const SCHEMA = `CREATE TABLE IF NOT EXISTS signups (
  id TEXT PRIMARY KEY, store TEXT NOT NULL, owner TEXT NOT NULL, email TEXT NOT NULL,
  trial_start TEXT NOT NULL, trial_end TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'trial',
  device TEXT, ip_hash TEXT, created TEXT NOT NULL)`;
const EXTRA = ["plan TEXT", "stripe_customer TEXT", "stripe_sub TEXT", "sub_status TEXT", "quantity INTEGER", "billing_updated TEXT", "bill_interval TEXT"];
const PLANS = ["free", "crew", "kitchen", "group"];
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const clean = (v, n) => String(v ?? "").trim().slice(0, n);

let schemaReady = false;
async function ensureSchema(db) {
  if (schemaReady) return;
  await db.exec(SCHEMA.replace(/\n/g, " "));
  const cols = (await db.prepare("PRAGMA table_info(signups)").all()).results.map(r => r.name);
  for (const c of EXTRA) if (!cols.includes(c.split(" ")[0])) await db.exec(`ALTER TABLE signups ADD COLUMN ${c}`);
  for (const q of SQUARE_SCHEMA) await db.exec(q.replace(/\n\s*/g, " "));
  for (const q of SYNC_SCHEMA) await db.exec(q.replace(/\n\s*/g, " "));
  for (const q of AI_SCHEMA) await db.exec(q);
  for (const q of PUSH_SCHEMA) await db.exec(q);
  for (const q of SENSOR_SCHEMA) await db.exec(q);
  await db.exec("CREATE TABLE IF NOT EXISTS owner_alerts (at TEXT NOT NULL, subject TEXT, error TEXT)");
  await db.exec("CREATE TABLE IF NOT EXISTS news (email TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, created TEXT NOT NULL, ip_hash TEXT, source TEXT, unsubscribed TEXT)");
  schemaReady = true;
}
const priceFor = (env, plan, interval = "month") => (interval === "year"
  ? { crew: env.STRIPE_PRICE_CREW_YEAR, kitchen: env.STRIPE_PRICE_KITCHEN_YEAR, group: env.STRIPE_PRICE_GROUP_YEAR }
  : { crew: env.STRIPE_PRICE_CREW, kitchen: env.STRIPE_PRICE_KITCHEN, group: env.STRIPE_PRICE_GROUP })[plan];
const launchOn = (env, now = Date.now()) => !!env.STRIPE_LAUNCH_COUPON && now < Date.parse(env.LAUNCH_UNTIL || "2027-04-01T04:00:00Z");
const legacy = (env, price) => String(env.STRIPE_PRICES_LEGACY || "").split(",").map(s => s.trim().split(":")).find(([id]) => id && id === price);
const planForPrice = (env, price) => ["crew", "kitchen", "group"].find(p => price && (priceFor(env, p) === price || priceFor(env, p, "year") === price)) || legacy(env, price)?.[1] || null;
const intervalForPrice = (env, price) => ["crew", "kitchen", "group"].some(p => price && priceFor(env, p, "year") === price) ? "year" : (legacy(env, price)?.[2] === "year" ? "year" : "month");

async function stripe(env, method, path, params) {
  const body = params ? new URLSearchParams(params).toString() : undefined;
  const r = await fetch("https://api.stripe.com/v1/" + path, {
    method, body,
    headers: { authorization: "Bearer " + stripeKey(env), ...(body ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j?.error?.message || "Stripe error " + r.status);
  return j;
}

// Stripe signs each webhook: header "t=...,v1=..." is HMAC-SHA256 of `${t}.${body}` with the endpoint secret.
async function verifyStripe(env, body, header) {
  if (!env.STRIPE_WEBHOOK_SECRET || !header) return false;
  let t = null; const sigs = [];
  for (const kv of header.split(",")) { const [k, v] = kv.split("="); if (k === "t") t = v; else if (k === "v1") sigs.push(v); }
  if (!t || !sigs.length || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.STRIPE_WEBHOOK_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${body}`)))].map(x => x.toString(16).padStart(2, "0")).join("");
  return sigs.some(s => s.length === mac.length && [...s].reduce((d, c, i) => d | (c.charCodeAt(0) ^ mac.charCodeAt(i)), 0) === 0);
}

// Owner alert: one plain email to the owner's verified address (secret OWNER_EMAIL) through the send_email binding.
// It never holds up the customer: failures are logged in D1 (owner_alerts) and nothing else happens.
async function ownerAlert(env, subject, lines) {
  let err = null;
  try {
    if (!env.ALERT || !env.OWNER_EMAIL) err = "not set up";
    else await env.ALERT.send({ from: { email: env.ALERT_FROM || "cookaie@finux.tech", name: "CookAIe" }, to: env.OWNER_EMAIL, subject, text: lines.join("\n") + "\n\nhttps://cook.finux.tech" });
  } catch (e) { err = String(e.code || "") + " " + String(e.message || e).slice(0, 200); }
  try { await env.DB.prepare("INSERT INTO owner_alerts (at, subject, error) VALUES (?, ?, ?)").bind(new Date().toISOString(), subject, err).run(); } catch {}
}
const PLAN_NAME = p => ({ crew: "Crew", kitchen: "Kitchen", group: "Group", free: "Free" })[p] || p || "no plan";

async function applySubscription(env, sub, ctx) {
  const id = sub.metadata?.signup_id;
  if (!id) return;
  const before = await env.DB.prepare("SELECT store, owner, email, stripe_sub, sub_status FROM signups WHERE id = ?").bind(id).first();
  const item = sub.items?.data?.[0];
  const plan = planFromLookup(item?.price)?.plan || planForPrice(env, item?.price?.id);
  const live = ["active", "trialing", "past_due"].includes(sub.status);
  await env.DB.prepare("UPDATE signups SET stripe_customer = ?, stripe_sub = ?, sub_status = ?, plan = COALESCE(?, plan), quantity = ?, status = ?, billing_updated = ?, bill_interval = ? WHERE id = ?")
    .bind(typeof sub.customer === "string" ? sub.customer : sub.customer?.id, sub.id, sub.status, live ? plan : "free", item?.quantity || 1, live ? "subscribed" : "ended", new Date().toISOString(), planFromLookup(item?.price)?.interval || item?.price?.recurring?.interval || intervalForPrice(env, item?.price?.id), id).run();
  if (before && before.sub_status !== sub.status) {
    const what = !before.stripe_sub || before.stripe_sub !== sub.id ? "added a card for" : sub.status === "active" ? "is now paying for" : ["canceled", "unpaid", "incomplete_expired"].includes(sub.status) ? "ended" : sub.status === "past_due" ? "missed a payment on" : null;
    if (what) {
      const per = (planFromLookup(item?.price)?.interval || item?.price?.recurring?.interval || intervalForPrice(env, item?.price?.id)) === "year" ? "yearly" : "monthly";
      const p = ownerAlert(env, `CookAIe: ${before.store} ${what} ${PLAN_NAME(plan)} (${per})`, [`${before.store} ${what} the ${PLAN_NAME(plan)} plan, billed ${per}.`, `Owner: ${before.owner} <${before.email}>`, `Stripe status: ${sub.status}${(item?.quantity || 1) > 1 ? ", " + item.quantity + " stores" : ""}`]);
      if (ctx) ctx.waitUntil(p); else await p;
    }
  }
}

async function billingStatus(env, row) {
  return { id: row.id, plan: row.plan || null, subStatus: row.sub_status || null, quantity: row.quantity || null, interval: row.bill_interval || null, trialStart: row.trial_start, trialEnd: row.trial_end, billing: !!row.stripe_customer, billingReady: !!stripeKey(env) };
}

export default {
  async scheduled(event, env, ctx) {
    await ensureSchema(env.DB);
    ctx.waitUntil(pushCron(env));
  },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/api/stripe-webhook") {
      if (request.method !== "POST") return json({ error: "Use POST" }, 405);
      const body = await request.text();
      // a valid signature, or the same event read back from Stripe with our own key (so a live endpoint needs no pasted signing secret)
      const ev = await stripeEvent(env, stripe, verifyStripe, body, request.headers.get("stripe-signature"));
      if (!ev) return json({ error: "Bad signature" }, 400);
      await ensureSchema(env.DB);
      const o = ev.data?.object || {};
      if (ev.type === "checkout.session.completed" && o.mode === "subscription" && o.subscription) {
        await applySubscription(env, await stripe(env, "GET", "subscriptions/" + encodeURIComponent(o.subscription)), ctx);
      } else if (ev.type?.startsWith("customer.subscription.")) {
        await applySubscription(env, o, ctx);
      }
      return json({ received: true });
    }
    if (url.pathname === "/api/square-webhook") {
      if (request.method !== "POST") return json({ error: "Use POST" }, 405);
      await ensureSchema(env.DB);
      return squareWebhook(request, env, url);
    }
    if (url.pathname === "/api/square/callback" && request.method === "GET") {
      await ensureSchema(env.DB);
      return squareCallback(env, url);
    }
    // news and deals: one-tap unsubscribe from the link in every email
    if (url.pathname === "/api/news/unsubscribe" && request.method === "GET") {
      await ensureSchema(env.DB);
      const t = clean(url.searchParams.get("t"), 64);
      const r = t ? await env.DB.prepare("UPDATE news SET unsubscribed = ? WHERE token = ? AND unsubscribed IS NULL").bind(new Date().toISOString(), t).run() : null;
      const msg = t ? "You're unsubscribed from CookAIe news and deals. You won't get more of these emails." : "That unsubscribe link is missing its code.";
      return new Response(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Unsubscribed · CookAIe</title><body style="font-family:system-ui,sans-serif;max-width:520px;margin:60px auto;padding:0 20px;line-height:1.5"><h1 style="font-size:24px">CookAIe</h1><p>${msg}</p><p><a href="/">Back to CookAIe</a></p></body>`, { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    // Stripe self-setup status: finds or makes the plans, offers, portal and webhook for the key's mode
    if (url.pathname === "/api/stripe-setup" && request.method === "GET") {
      if (!stripeKey(env)) return json({ ready: false, error: "No Stripe key" });
      await ensureSchema(env.DB);
      const mode = stripeIsLive(env) ? "live" : "test";
      const fresh = url.searchParams.get("fresh") === "1" && Date.now() - (stripeSetupAt[mode] || 0) > 60000;
      if (fresh) stripeSetupAt[mode] = Date.now();
      try {
        const c = await ensureStripe(env, stripe, fresh);
        return json({ mode: c.mode, ready: c.ready, plans: Object.values(c.prices).reduce((n, x) => n + Object.keys(x).length, 0), portal: c.portal ? "own" : "default", webhook: !!c.webhook, at: c.at, steps: c.steps });
      } catch (e) {
        return json({ mode, ready: false, error: String(e.message || e).slice(0, 200) }, 502);
      }
    }
    // temperature sensors post here from anywhere, with their own key
    if (url.pathname === "/api/sensor/reading") {
      await ensureSchema(env.DB);
      return sensorReading(env, request, url);
    }
    if (url.pathname.startsWith("/api/")) {
      if (request.method !== "POST") return json({ error: "Use POST" }, 405);
      // same-site only: the app posts from its own page
      const origin = request.headers.get("origin");
      if (origin && new URL(origin).host !== url.host) return json({ error: "Not allowed" }, 403);
      let b; try { b = await request.json(); } catch { return json({ error: "Bad request" }, 400); }
      await ensureSchema(env.DB);

      if (url.pathname.startsWith("/api/sync/")) return syncApi(env, request, url.pathname.slice(10), b);
      if (url.pathname.startsWith("/api/ai/")) return aiApi(env, url.pathname.slice(8), b);
      if (url.pathname.startsWith("/api/push/")) return pushApi(env, url.pathname.slice(10), b);
      if (url.pathname.startsWith("/api/sensor/")) {
        let acc = null;
        if (b.token) { const dv = await deviceFor(env, b.token); if (dv) acc = { row: dv.row, slot: dv.d.slot, member: dv.d.role !== "owner" }; }
        if (!acc && b.id) { const r = await env.DB.prepare("SELECT * FROM signups WHERE id = ?").bind(clean(b.id, 40)).first(); if (r) acc = { row: r, slot: "main", member: false }; }
        if (!acc) return json({ error: "Sign in to your store on this phone first." }, 401);
        return sensorApi(env, url.pathname.slice(12), b, acc);
      }
      if (url.pathname === "/api/news") {
        const email = clean(b.email, 120).toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: "Type a full email address." }, 400);
        const ipH = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode((request.headers.get("cf-connecting-ip") || "") + "|news")))].slice(0, 8).map(x => x.toString(16).padStart(2, "0")).join("");
        const recent = await env.DB.prepare("SELECT COUNT(*) n FROM news WHERE ip_hash = ? AND created > ?").bind(ipH, new Date(Date.now() - 3600e3).toISOString()).first();
        if ((recent?.n || 0) >= 5) return json({ error: "Too many sign-ups from here. Try again later." }, 429);
        const token = [...crypto.getRandomValues(new Uint8Array(16))].map(x => x.toString(16).padStart(2, "0")).join("");
        await env.DB.prepare("INSERT INTO news (email, token, created, ip_hash, source) VALUES (?, ?, ?, ?, 'sales page') ON CONFLICT(email) DO UPDATE SET unsubscribed = NULL").bind(email, token, new Date().toISOString(), ipH).run();
        return json({ ok: true });
      }

      if (url.pathname === "/api/signup") {
        const store = clean(b.store, 80), owner = clean(b.owner, 80), email = clean(b.email, 120).toLowerCase(), device = clean(b.device, 40);
        const plan = PLANS.includes(b.plan) ? b.plan : "crew";
        if (!store || !owner || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: "Restaurant, name and a valid email are needed" }, 400);
        const ip = request.headers.get("cf-connecting-ip") || "";
        const ipHash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ip + "|cookaie")))].slice(0, 8).map(x => x.toString(16).padStart(2, "0")).join("");
        const hourAgo = new Date(Date.now() - 3600e3).toISOString();
        const recent = await env.DB.prepare("SELECT COUNT(*) AS n FROM signups WHERE ip_hash = ? AND created > ?").bind(ipHash, hourAgo).first();
        if (recent && recent.n >= 5) return json({ error: "Too many sign-ups from this connection. Try again later." }, 429);
        // one trial per email: a repeat sign-up gets the original trial back, not a fresh 7 days.
        // The account id (which opens billing) goes back only to the device that made the account.
        const prior = await env.DB.prepare("SELECT * FROM signups WHERE email = ?").bind(email).first();
        if (prior) return json({ ...(prior.device && prior.device === device ? { id: prior.id } : { otherDevice: true }), trialStart: prior.trial_start, trialEnd: prior.trial_end, status: prior.status, plan: prior.plan, existing: true });
        const now = new Date(), id = crypto.randomUUID(), end = new Date(now.getTime() + TRIAL_DAYS * 864e5);
        await env.DB.prepare("INSERT INTO signups (id, store, owner, email, trial_start, trial_end, status, device, ip_hash, created, plan) VALUES (?, ?, ?, ?, ?, ?, 'trial', ?, ?, ?, ?)")
          .bind(id, store, owner, email, now.toISOString(), end.toISOString(), device, ipHash, now.toISOString(), plan).run();
        const al = ownerAlert(env, `CookAIe: new sign-up, ${store}`, [`${store} started a 7-day free trial.`, `Owner: ${owner} <${email}>`, `Plan picked: ${PLAN_NAME(plan)}`, `Trial ends ${end.toISOString().slice(0, 10)}`]);
        if (ctx) ctx.waitUntil(al); else await al;
        return json({ id, trialStart: now.toISOString(), trialEnd: end.toISOString(), status: "trial", plan });
      }

      // billing calls carry the account id that only the signing-up device holds
      const id = clean(b.id, 40);
      const row = id && await env.DB.prepare("SELECT * FROM signups WHERE id = ?").bind(id).first();
      if (!row) return json({ error: "Account not found on this device" }, 404);

      if (url.pathname === "/api/billing") return json(await billingStatus(env, row));
      if (url.pathname.startsWith("/api/square/")) return squareApi(env, url, url.pathname.slice(12), b, row);

      if (url.pathname === "/api/plan") { // switching between plans before paying, or to Free
        const plan = PLANS.includes(b.plan) ? b.plan : null;
        if (!plan) return json({ error: "Unknown plan" }, 400);
        if (row.stripe_sub && ["active", "trialing", "past_due"].includes(row.sub_status)) return json({ error: "Change a paid plan under Manage billing" }, 409);
        await env.DB.prepare("UPDATE signups SET plan = ? WHERE id = ?").bind(plan, id).run();
        return json({ ...(await billingStatus(env, { ...row, plan })) });
      }

      if (!stripeKey(env)) return json({ error: "Billing is not set up yet" }, 503);

      if (url.pathname === "/api/checkout") {
        const interval = b.interval === "year" ? "year" : "month";
        const cfg = await ensureStripe(env, stripe).catch(e => ({ err: e.message }));
        if (cfg.err) return json({ error: "Billing setup: " + cfg.err }, 502);
        const plan = ["crew", "kitchen", "group"].includes(b.plan) ? b.plan : null, price = plan && (cfg.prices?.[plan]?.[interval] || (cfg.mode === "test" ? priceFor(env, plan, interval) : null));
        if (!price) return json({ error: "This plan is not set up for billing yet" }, 400);
        if (row.stripe_sub && ["active", "trialing", "past_due"].includes(row.sub_status)) return json({ error: "You already have a plan. Use Manage billing to change it." }, 409);
        const min = plan === "group" ? 3 : 1, qty = Math.max(min, Math.min(200, parseInt(b.locations, 10) || min));
        const base = url.origin + "/";
        const p = {
          mode: "subscription", client_reference_id: id, "line_items[0][price]": price, "line_items[0][quantity]": String(qty),
          "line_items[0][adjustable_quantity][enabled]": "true", "line_items[0][adjustable_quantity][minimum]": String(min), "line_items[0][adjustable_quantity][maximum]": "200",
          "subscription_data[metadata][signup_id]": id, "subscription_data[metadata][plan]": plan, "subscription_data[metadata][interval]": interval, "metadata[signup_id]": id,
          success_url: base + "?billing=done", cancel_url: base + "?billing=cancel",
        };
        // Launch offer: 50% off the first 3 months on monthly plans, applied for them. Stripe won't take a typed code too.
        if (launchOn(env) && interval === "month") p["discounts[0][coupon]"] = env.STRIPE_LAUNCH_COUPON || "LAUNCH50"; else p.allow_promotion_codes = "true";
        if (row.stripe_customer) p.customer = row.stripe_customer; else p.customer_email = row.email;
        // the first charge waits for the end of the free trial; Stripe needs at least 2 days left to set one
        const trialEnd = Math.floor(Date.parse(row.trial_end) / 1000);
        if (trialEnd - Date.now() / 1000 > 2 * 86400 + 600) p["subscription_data[trial_end]"] = String(trialEnd);
        let s = await stripe(env, "POST", "checkout/sessions", p).catch(e => ({ err: e.message }));
        // a customer saved in test mode doesn't exist in live mode: start fresh with their email
        if (s.err && p.customer && /No such customer/i.test(s.err)) {
          delete p.customer; p.customer_email = row.email;
          s = await stripe(env, "POST", "checkout/sessions", p).catch(e => ({ err: e.message }));
        }
        if (s.err) return json({ error: "Stripe said: " + s.err }, 502);
        return json({ url: s.url });
      }

      if (url.pathname === "/api/portal") {
        if (!row.stripe_customer) return json({ error: "No billing on this account yet" }, 400);
        const cfg = await ensureStripe(env, stripe).catch(() => ({}));
        const s = await stripe(env, "POST", "billing_portal/sessions", { customer: row.stripe_customer, return_url: url.origin + "/?billing=back", ...(cfg.portal ? { configuration: cfg.portal } : {}) }).catch(e => ({ err: e.message }));
        if (s.err) return json({ error: "Stripe said: " + s.err }, 502);
        return json({ url: s.url });
      }
      return json({ error: "Not found" }, 404);
    }
    return env.ASSETS.fetch(request);
  },
};
