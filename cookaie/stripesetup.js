// Stripe self-setup (Dec 27): CookAIe makes or finds its own Stripe plans, offers, portal and webhook
// in whichever mode its key is in, so going live needs only the live key. Lookup keys make it idempotent.
export const stripeKey = (env) => env.STRIPE_MODE === "live" && (env.STRIPE_LIVE_KEY || env.STRIPE_LIVE_KET) ? env.STRIPE_LIVE_KEY || env.STRIPE_LIVE_KET : env.STRIPE_SECRET_KEY;
export const stripeIsLive = (env) => /^(sk|rk)_live_/.test(stripeKey(env) || "");
const PLAN_DEFS = {
  crew: { name: "CookAIe Crew", description: "Up to 5 users and phones with shared live data, crew scheduling, register, kitchen screen, Square connection and Cookie AI. Per location.", month: 5900, year: 59000 },
  kitchen: { name: "CookAIe Kitchen", description: "SuFiDo AI action model, unlimited users and phones, shared live data and crew scheduling. Per location.", month: 14900, year: 149000 },
  group: { name: "CookAIe Group", description: "Everything in Kitchen for 3 or more stores, with SuFiDo in every store and an all-stores roll-up. Per location.", month: 12900, year: 129000 }
};
const WEBHOOK_EVENTS = ["checkout.session.completed", "customer.subscription.created", "customer.subscription.updated", "customer.subscription.deleted"];
const WEBHOOK_HOSTS = ["cook.finux.tech", "cookaie.finux.tech", "cookaie.voluntaryistj.workers.dev"];
const stripeCfg = {};
export const stripeSetupAt = {};
const lookupFor = (plan, interval) => `cookaie_${plan}_${interval}`;
export const planFromLookup = (price) => {
  const m = /^cookaie_(crew|kitchen|group)_(month|year)$/.exec(price?.lookup_key || "");
  return m ? { plan: m[1], interval: m[2] } : null;
};
export async function ensureStripe(env, stripe, fresh = false) {
  const mode = stripeIsLive(env) ? "live" : "test";
  if (!fresh && stripeCfg[mode]?.ready) return stripeCfg[mode];
  await env.DB.exec("CREATE TABLE IF NOT EXISTS stripe_setup (mode TEXT PRIMARY KEY, data TEXT NOT NULL, at TEXT NOT NULL)");
  if (!fresh) {
    const row = await env.DB.prepare("SELECT data FROM stripe_setup WHERE mode = ?").bind(mode).first();
    if (row) {
      try {
        const c = JSON.parse(row.data);
        if (c.ready) return stripeCfg[mode] = c;
      } catch {
      }
    }
  }
  const cfg = { mode, prices: {}, portal: null, webhook: null, ready: false, steps: [] };
  const S = (m, p, q) => stripe(env, m, p, q);
  const products = (await S("GET", "products?active=true&limit=100")).data || [];
  const lk = {};
  Object.keys(PLAN_DEFS).forEach((p, i) => ["month", "year"].forEach((iv, j) => lk[`lookup_keys[${i * 2 + j}]`] = lookupFor(p, iv)));
  const byLookup = {};
  for (const pr of (await S("GET", "prices?active=true&limit=100&" + new URLSearchParams(lk))).data || []) byLookup[pr.lookup_key] = pr;
  for (const [plan, d] of Object.entries(PLAN_DEFS)) {
    cfg.prices[plan] = {};
    let prod = products.find((x) => x.metadata?.plan === plan && x.name === d.name);
    // keep the product's description in step with the plan (it shows on Stripe's checkout and portal)
    const pobj = prod || products.find((x) => x.id === byLookup[lookupFor(plan, "month")]?.product);
    if (pobj && pobj.description !== d.description) {
      await S("POST", "products/" + pobj.id, { description: d.description });
      cfg.steps.push("updated description " + plan);
    }
    for (const iv of ["month", "year"]) {
      const key = lookupFor(plan, iv);
      let price = byLookup[key];
      if (price && (price.unit_amount !== d[iv] || price.recurring?.interval !== iv)) price = null;
      if (!price) {
        if (!prod) {
          prod = await S("POST", "products", { name: d.name, description: d.description, "metadata[plan]": plan });
          cfg.steps.push("made product " + plan);
        }
        const existing = ((await S("GET", "prices?active=true&limit=100&product=" + encodeURIComponent(prod.id))).data || []).find((x) => x.currency === "usd" && x.unit_amount === d[iv] && x.recurring?.interval === iv && x.recurring?.interval_count === 1);
        try {
          price = existing ? await S("POST", "prices/" + existing.id, { lookup_key: key, transfer_lookup_key: "true" }) : await S("POST", "prices", { product: prod.id, currency: "usd", unit_amount: String(d[iv]), "recurring[interval]": iv, lookup_key: key, nickname: `${d.name.slice(8)} ${iv === "year" ? "yearly" : "monthly"} $${d[iv] / 100}` });
          cfg.steps.push((existing ? "tagged price " : "made price ") + key);
        } catch (e) {
          const again = ((await S("GET", "prices?active=true&lookup_keys[0]=" + key)).data || [])[0];
          if (!again) throw e;
          price = again;
        }
      }
      cfg.prices[plan][iv] = price.id;
    }
  }
  const coupons = [
    { id: env.STRIPE_LAUNCH_COUPON || "LAUNCH50", name: "Launch: 50% off first 3 months", percent_off: "50", duration: "repeating", duration_in_months: "3", redeem_by: String(Math.floor(Date.parse(env.LAUNCH_UNTIL || "2027-04-01T04:00:00Z") / 1e3) - 1) },
    { id: "FOUNDING50", name: "Founding store: 50% off 3 months", percent_off: "50", duration: "repeating", duration_in_months: "3", max_redemptions: "10" }
  ];
  for (const c of coupons) {
    const have = await S("GET", "coupons/" + encodeURIComponent(c.id)).catch(() => null);
    if (!have) {
      await S("POST", "coupons", c).catch(async (e) => {
        if (!await S("GET", "coupons/" + encodeURIComponent(c.id)).catch(() => null)) throw e;
      });
      cfg.steps.push("made coupon " + c.id);
    }
  }
  if (!((await S("GET", "promotion_codes?active=true&code=FOUNDING&limit=1")).data || []).length) {
    await S("POST", "promotion_codes", { code: "FOUNDING", "promotion[type]": "coupon", "promotion[coupon]": "FOUNDING50", max_redemptions: "10" }).catch(() => S("POST", "promotion_codes", { code: "FOUNDING", coupon: "FOUNDING50", max_redemptions: "10" }));
    cfg.steps.push("made promo code FOUNDING");
  }
  const portals = (await S("GET", "billing_portal/configurations?active=true&limit=100")).data || [];
  const mine = portals.find((x) => x.metadata?.cookaie === "1");
  if (mine) cfg.portal = mine.id;
  else if (!portals.some((x) => x.is_default)) {
    const pp = { "business_profile[headline]": "Manage your CookAIe plan", default_return_url: "https://cook.finux.tech/", "metadata[cookaie]": "1", "features[customer_update][enabled]": "true", "features[customer_update][allowed_updates][0]": "email", "features[customer_update][allowed_updates][1]": "name", "features[invoice_history][enabled]": "true", "features[payment_method_update][enabled]": "true", "features[subscription_cancel][enabled]": "true", "features[subscription_cancel][mode]": "at_period_end", "features[subscription_update][enabled]": "true", "features[subscription_update][default_allowed_updates][0]": "price", "features[subscription_update][default_allowed_updates][1]": "quantity", "features[subscription_update][proration_behavior]": "create_prorations" };
    const prodIds = {};
    for (const [plan, ids] of Object.entries(cfg.prices)) {
      const pr = await S("GET", "prices/" + ids.month);
      prodIds[plan] = typeof pr.product === "string" ? pr.product : pr.product.id;
    }
    Object.keys(PLAN_DEFS).forEach((plan, i) => {
      pp[`features[subscription_update][products][${i}][product]`] = prodIds[plan];
      pp[`features[subscription_update][products][${i}][prices][0]`] = cfg.prices[plan].month;
      pp[`features[subscription_update][products][${i}][prices][1]`] = cfg.prices[plan].year;
    });
    cfg.portal = (await S("POST", "billing_portal/configurations", pp)).id;
    cfg.steps.push("made billing portal");
  }
  const hooks = (await S("GET", "webhook_endpoints?limit=100")).data || [];
  const hook = hooks.find((h) => {
    try {
      const u = new URL(h.url);
      return WEBHOOK_HOSTS.includes(u.host) && u.pathname === "/api/stripe-webhook" && h.status === "enabled";
    } catch {
      return false;
    }
  });
  if (hook) {
    cfg.webhook = hook.id;
    if (!WEBHOOK_EVENTS.every((e) => hook.enabled_events.includes(e) || hook.enabled_events.includes("*"))) {
      const q = {};
      [...new Set([...hook.enabled_events, ...WEBHOOK_EVENTS])].forEach((e, i) => q[`enabled_events[${i}]`] = e);
      await S("POST", "webhook_endpoints/" + hook.id, q);
      cfg.steps.push("added webhook events");
    }
  } else {
    const q = { url: "https://cook.finux.tech/api/stripe-webhook", description: "CookAIe subscriptions (" + mode + ")" };
    WEBHOOK_EVENTS.forEach((e, i) => q[`enabled_events[${i}]`] = e);
    cfg.webhook = (await S("POST", "webhook_endpoints", q)).id;
    cfg.steps.push("made webhook");
  }
  cfg.ready = true;
  cfg.at = (new Date()).toISOString();
  await env.DB.prepare("INSERT INTO stripe_setup (mode, data, at) VALUES (?, ?, ?) ON CONFLICT(mode) DO UPDATE SET data = excluded.data, at = excluded.at").bind(mode, JSON.stringify(cfg), cfg.at).run();
  return stripeCfg[mode] = cfg;
}
// Webhooks: trust a valid signature; otherwise read the same event back from Stripe with our own key,
// so a live endpoint works without its signing secret being pasted anywhere.
export async function stripeEvent(env, stripe, verifyStripe, body, header) {
  let ev;
  try {
    ev = JSON.parse(body);
  } catch {
    return null;
  }
  if (await verifyStripe(env, body, header)) return ev;
  if (!/^evt_[A-Za-z0-9]+$/.test(ev?.id || "")) return null;
  return await stripe(env, "GET", "events/" + ev.id).catch(() => null);
}
