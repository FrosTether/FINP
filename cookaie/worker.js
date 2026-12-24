// CookAIe server: serves the app (static files in ./public) and records free-trial sign-ups.
// No payments here. Sign-ups go to a D1 database you can read with:
//   npx wrangler d1 execute cookaie-db --remote --command "select * from signups order by created desc"
const TRIAL_DAYS = 7;
const SCHEMA = `CREATE TABLE IF NOT EXISTS signups (
  id TEXT PRIMARY KEY, store TEXT NOT NULL, owner TEXT NOT NULL, email TEXT NOT NULL,
  trial_start TEXT NOT NULL, trial_end TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'trial',
  device TEXT, ip_hash TEXT, created TEXT NOT NULL)`;
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/signup") {
      if (request.method !== "POST") return json({ error: "Use POST" }, 405);
      // same-site only: the app posts from its own page
      const origin = request.headers.get("origin");
      if (origin && new URL(origin).host !== url.host) return json({ error: "Not allowed" }, 403);
      let b; try { b = await request.json(); } catch { return json({ error: "Bad request" }, 400); }
      const clean = (v, n) => String(v ?? "").trim().slice(0, n);
      const store = clean(b.store, 80), owner = clean(b.owner, 80), email = clean(b.email, 120).toLowerCase(), device = clean(b.device, 40);
      if (!store || !owner || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: "Restaurant, name and a valid email are needed" }, 400);
      await env.DB.exec(SCHEMA.replace(/\n/g, " "));
      const ip = request.headers.get("cf-connecting-ip") || "";
      const ipHash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ip + "|cookaie")))].slice(0, 8).map(x => x.toString(16).padStart(2, "0")).join("");
      const hourAgo = new Date(Date.now() - 3600e3).toISOString();
      const recent = await env.DB.prepare("SELECT COUNT(*) AS n FROM signups WHERE ip_hash = ? AND created > ?").bind(ipHash, hourAgo).first();
      if (recent && recent.n >= 5) return json({ error: "Too many sign-ups from this connection. Try again later." }, 429);
      // one trial per email: a repeat sign-up gets the original trial back, not a fresh 7 days
      const prior = await env.DB.prepare("SELECT id, trial_start, trial_end, status FROM signups WHERE email = ?").bind(email).first();
      if (prior) return json({ id: prior.id, trialStart: prior.trial_start, trialEnd: prior.trial_end, status: prior.status, existing: true });
      const now = new Date(), id = crypto.randomUUID(), end = new Date(now.getTime() + TRIAL_DAYS * 864e5);
      await env.DB.prepare("INSERT INTO signups (id, store, owner, email, trial_start, trial_end, status, device, ip_hash, created) VALUES (?, ?, ?, ?, ?, ?, 'trial', ?, ?, ?)")
        .bind(id, store, owner, email, now.toISOString(), end.toISOString(), device, ipHash, now.toISOString()).run();
      return json({ id, trialStart: now.toISOString(), trialEnd: end.toISOString(), status: "trial" });
    }
    if (url.pathname.startsWith("/api/")) return json({ error: "Not found" }, 404);
    return env.ASSETS.fetch(request);
  },
};
