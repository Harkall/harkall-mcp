// The pages a person sees on this server: sign-in, the Connections page where
// they connect ad platforms, and the consent step when an AI assistant
// connects. Also loads a signed-in user's settings for each tool call.
//
// Who the user is comes from one of two places:
// - Self-hosted (default): one owner, who signs in with OWNER_PASSWORD.
// - External (IDENTITY_URL set): people sign in on another site, such as
//   harkall.com, which sends them back with a signed token. See README.
import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { createHash, timingSafeEqual } from "node:crypto";
import { platform, type Platform } from "./api.ts";
import {
  available,
  CallError,
  providers,
  type Account,
  type Ops,
  type Secret,
} from "./connect.ts";
import type { Settings } from "./context.ts";
import { randomId, readToken, seal, sign, unseal, verify } from "./seal.ts";

export type Env = Cloudflare.Env & { OAUTH_PROVIDER: OAuthHelpers };
const ops = (env: Env) => env as unknown as Ops;
const base = (env: Env) => env.PUBLIC_URL.replace(/\/$/, "");
const external = (env: Env) => !!ops(env).IDENTITY_URL;
// Where people manage connections: the identity site's page if it has one
// (CONNECTIONS_URL, such as https://harkall.com/connections), else this server's.
const manage = (env: Env) =>
  ops(env).CONNECTIONS_URL || base(env) + "/connections";

// ---------------------------------------------------------------- HTML

export const escape = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ]!,
  );
export function page(
  title: string,
  body: string,
  status = 200,
  headers: HeadersInit = {},
) {
  const h = new Headers(headers);
  h.set("Content-Type", "text/html; charset=utf-8");
  h.set(
    "Content-Security-Policy",
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
  );
  h.set("X-Frame-Options", "DENY");
  // same-origin, not no-referrer: with no-referrer Chrome sends "Origin: null"
  // on form posts, which fails sameOrigin. Other sites still get nothing.
  h.set("Referrer-Policy", "same-origin");
  h.set("Cache-Control", "no-store");
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)}</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:36rem;margin:3rem auto;padding:0 1rem;color:#1a1a1a}h1{font-size:1.4rem}h2{font-size:1.05rem;margin:0}input,button,select{font:inherit;padding:.55rem;box-sizing:border-box;margin:.3rem 0}input[type=password],input[type=number]{width:100%}button{background:#1a1a1a;color:#fff;border:0;border-radius:6px;cursor:pointer;padding:.55rem 1rem}button.quiet{background:#eee;color:#1a1a1a}.card{border:1px solid #ddd;border-radius:8px;padding:1rem;margin:.8rem 0}.row{display:flex;justify-content:space-between;align-items:center;gap:1rem}.muted{color:#666;font-size:.9rem}.error{color:#b00020}code{background:#f3f3f3;padding:.1rem .3rem;border-radius:4px}form.inline{display:inline}</style></head><body>${body}</body></html>`,
    { status, headers: h },
  );
}
const redirect = (to: string, headers: HeadersInit = {}) => {
  const h = new Headers(headers);
  h.set("Location", to);
  return new Response(null, { status: 302, headers: h });
};
const message = (title: string, text: string, status = 400) =>
  page(
    title,
    `<h1>${escape(title)}</h1><p>${text}</p><p><a href="/connections">Back to Connections</a></p>`,
    status,
  );

// ---------------------------------------------------------------- sessions

const COOKIE = "__Host-harkall";
const SESSION_TTL = 30 * 24 * 3600;
type Session = { userId: string };
function cookie(request: Request, name: string) {
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
}
const setCookie = (name: string, value: string, maxAge: number) =>
  `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;

async function session(request: Request, env: Env) {
  const id = cookie(request, COOKIE);
  if (!id) return undefined;
  return (
    (await env.OAUTH_KV.get<Session>("session:" + id, "json")) ?? undefined
  );
}
async function startSession(
  env: Env,
  userId: string,
  email: string | undefined,
  next: string,
) {
  await env.DB.prepare(
    "INSERT INTO users (id, email, created_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET email = excluded.email",
  )
    .bind(userId, email ?? null, Date.now())
    .run();
  const id = randomId();
  await env.OAUTH_KV.put("session:" + id, JSON.stringify({ userId }), {
    expirationTtl: SESSION_TTL,
  });
  return redirect(safeNext(next), {
    "Set-Cookie": setCookie(COOKIE, id, SESSION_TTL),
  });
}
// Only same-site paths, so the login page can't be used to send people away.
const safeNext = (next: string | null) =>
  next && next.startsWith("/") && !next.startsWith("//") && !next.includes("\\")
    ? next
    : "/connections";
// Rejects form posts from other sites.
const sameOrigin = (request: Request, env: Env) => {
  const origin = request.headers.get("Origin");
  if (origin && origin !== "null") return origin === new URL(base(env)).origin;
  return request.headers.get("Sec-Fetch-Site") === "same-origin";
};

// ---------------------------------------------------------------- sign-in

const digest = (s: string) => createHash("sha256").update(s).digest();
async function limited(request: Request, env: Env) {
  const key = request.headers.get("CF-Connecting-IP") ?? "unknown";
  return !(await env.LOGIN_LIMITER.limit({ key })).success;
}

async function login(request: Request, env: Env, url: URL) {
  const next = safeNext(url.searchParams.get("next"));
  if (external(env)) {
    const state = randomId();
    await env.OAUTH_KV.put("login:" + state, JSON.stringify({ next }), {
      expirationTtl: 600,
    });
    const to = new URL(ops(env).IDENTITY_URL!);
    to.searchParams.set("return_to", base(env) + "/login/callback");
    to.searchParams.set("state", state);
    return redirect(to.toString(), {
      "Set-Cookie": setCookie(COOKIE + "-login", state, 600),
    });
  }
  const password = ops(env).OWNER_PASSWORD ?? "";
  if (password.length < 16)
    return message(
      "Not set up yet",
      "Set an OWNER_PASSWORD secret of at least 16 characters, then try again.",
      503,
    );
  let error = "";
  if (request.method === "POST") {
    if (!sameOrigin(request, env))
      return message("Not allowed", "Please try again.", 403);
    if (await limited(request, env))
      return message("Too many attempts", "Wait a minute and try again.", 429);
    const given = String((await request.formData()).get("password") ?? "");
    if (timingSafeEqual(digest(given), digest(password)))
      return startSession(env, "owner", undefined, next);
    error = '<p class="error">That password is not right.</p>';
  }
  return page(
    "Sign in to Harkall",
    `<h1>Sign in to Harkall</h1><p>Enter the owner password of this Harkall server.</p>${error}<form method="post"><input type="password" name="password" placeholder="Owner password" autocomplete="current-password" required autofocus><button type="submit">Sign in</button></form>`,
    error ? 401 : 200,
  );
}

// harkall.com (or another identity site) sends people back here with
// ?token=<signed {sub, email, state, active, exp}>.
type Identity = {
  sub: string;
  email?: string;
  state: string;
  active: boolean;
  exp: number;
};
async function loginCallback(request: Request, env: Env, url: URL) {
  if (!external(env)) return new Response("Not found", { status: 404 });
  const state = url.searchParams.get("state") ?? "";
  const pending = await env.OAUTH_KV.get<{ next: string }>(
    "login:" + state,
    "json",
  );
  if (!pending || cookie(request, COOKIE + "-login") !== state)
    return message(
      "Sign-in expired",
      'Please <a href="/login">sign in again</a>.',
    );
  await env.OAUTH_KV.delete("login:" + state);
  const id = await readToken<Identity>(
    ops(env).IDENTITY_SECRET ?? "",
    url.searchParams.get("token") ?? "",
  );
  const now = Date.now() / 1000;
  if (
    !id ||
    id.state !== state ||
    !(id.exp > now && id.exp < now + 600) ||
    !/^[\w-]{1,64}$/.test(id.sub)
  )
    return message(
      "Sign-in failed",
      'Please <a href="/login">sign in again</a>.',
    );
  if (!id.active) return inactive(env);
  return startSession(env, id.sub, id.email, pending.next);
}
function inactive(env: Env) {
  const home = new URL(ops(env).IDENTITY_URL!).origin;
  return message(
    "No active subscription",
    `Harkall needs an active subscription. <a href="${escape(home)}/pricing">See plans</a>.`,
    402,
  );
}

// Is this user's subscription active? Asks the identity site, at most every
// five minutes per user. Self-hosted servers have no subscriptions.
const statusCache = new Map<string, { active: boolean; at: number }>();
export async function subscribed(env: Env, userId: string) {
  if (!external(env)) return true;
  const hit = statusCache.get(userId);
  if (hit && Date.now() - hit.at < 300000) return hit.active;
  const ts = String(Math.floor(Date.now() / 1000));
  const url = new URL(ops(env).IDENTITY_STATUS_URL!);
  url.searchParams.set("sub", userId);
  url.searchParams.set("ts", ts);
  url.searchParams.set(
    "sig",
    await sign(ops(env).IDENTITY_SECRET!, "status." + userId + "." + ts),
  );
  const r = await fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(10000),
  });
  if (!r.ok)
    throw Error("Couldn't check your Harkall subscription. Try again shortly.");
  const active = ((await r.json()) as { active?: unknown }).active === true;
  statusCache.set(userId, { active, at: Date.now() });
  return active;
}

// ---------------------------------------------------------------- consent

async function authorize(request: Request, env: Env, url: URL) {
  const who = await session(request, env);
  if (!who)
    return redirect(
      "/login?next=" + encodeURIComponent(url.pathname + url.search),
    );
  if (!(await subscribed(env, who.userId))) return inactive(env);
  // Parsed from the URL, so the provider re-checks client and redirect URI.
  const auth = await env.OAUTH_PROVIDER.parseAuthRequest(request);
  const client = await env.OAUTH_PROVIDER.lookupClient(auth.clientId);
  if (request.method === "POST") {
    if (!sameOrigin(request, env))
      return message("Not allowed", "Please try again.", 403);
    const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
      request: auth,
      userId: who.userId,
      metadata: { client: client?.clientName },
      scope: auth.scope,
      props: { userId: who.userId },
    });
    return redirect(redirectTo);
  }
  return page(
    "Connect to Harkall",
    `<h1>Connect to Harkall</h1><p><strong>${escape(client?.clientName || "An AI assistant")}</strong> wants to use the ad accounts you connected to Harkall. It can read reports and, after you confirm each one, make changes.</p><p class="muted">You'll be sent back to ${escape(new URL(auth.redirectUri).host)}.</p><form method="post"><button type="submit">Allow</button></form><p class="muted"><a href="/connections">Manage connections</a></p>`,
  );
}

// ---------------------------------------------------------------- connections

type Row = {
  platform: Platform;
  account_id: string;
  account_name: string | null;
  currency: string;
  secret: string;
  expires_at: number | null;
};
const bind = (userId: string, p: Platform) => userId + ":" + p;
async function connections(env: Env, userId: string) {
  const { results } = await env.DB.prepare(
    "SELECT platform, account_id, account_name, currency, secret, expires_at FROM connections WHERE user_id = ?",
  )
    .bind(userId)
    .all<Row>();
  return results;
}
const expired = (r: Row) => r.expires_at !== null && r.expires_at < Date.now();

async function save(
  env: Env,
  userId: string,
  p: Platform,
  secret: Secret,
  a: Account,
  expiresAt?: number,
  back = false,
) {
  const sealed = await seal(
    ops(env).TOKEN_ENCRYPTION_KEY ?? "",
    { secret, account: a },
    bind(userId, p),
  );
  await env.DB.prepare(
    "INSERT INTO connections (user_id, platform, account_id, account_name, currency, secret, expires_at, connected_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(user_id, platform) DO UPDATE SET account_id = excluded.account_id, account_name = excluded.account_name, currency = excluded.currency, secret = excluded.secret, expires_at = excluded.expires_at, connected_at = excluded.connected_at",
  )
    .bind(
      userId,
      p,
      a.id,
      a.name ?? null,
      a.currency,
      sealed,
      expiresAt ?? null,
      Date.now(),
    )
    .run();
  return redirect(
    (back ? manage(env) : "/connections") + "?connected=" + p,
  );
}

async function connectionsPage(env: Env, userId: string, url: URL) {
  const rows = await connections(env, userId);
  const user = await env.DB.prepare(
    "SELECT email, max_daily_usd FROM users WHERE id = ?",
  )
    .bind(userId)
    .first<{ email: string | null; max_daily_usd: number | null }>();
  const offered = available(ops(env));
  const cards = offered
    .map((p) => {
      const r = rows.find((x) => x.platform === p);
      const status = !r
        ? '<span class="muted">Not connected</span>'
        : expired(r)
          ? '<span class="error">Expired. Reconnect to keep using it.</span>'
          : `${escape(r.account_name || r.account_id)} <span class="muted">· ${escape(r.account_id)} · ${escape(r.currency)}</span>`;
      return `<div class="card"><div class="row"><div><h2>${escape(providers[p].label)}</h2>${status}</div><div><form class="inline" method="post" action="/connections/${p}/start"><button type="submit">${r ? "Reconnect" : "Connect"}</button></form>${r ? ` <form class="inline" method="post" action="/connections/${p}/disconnect"><button class="quiet" type="submit">Disconnect</button></form>` : ""}</div></div></div>`;
    })
    .join("");
  const done = platform.safeParse(url.searchParams.get("connected"));
  return page(
    "Harkall connections",
    `<h1>Your ad platforms</h1>${done.success ? `<p>${escape(providers[done.data].label)} is connected.</p>` : ""}${user?.email ? `<p class="muted">Signed in as ${escape(user.email)}</p>` : ""}${cards || '<p class="muted">This server has no ad platforms set up yet.</p>'}
<div class="card"><h2>Daily budget limit</h2><p class="muted">The highest daily budget, in US dollars, that your AI assistant may set or create through Harkall. Budget changes are refused until you set one.</p><form method="post" action="/connections/limit"><input type="number" name="max" min="1" max="1000000" step="0.01" value="${user?.max_daily_usd ?? ""}" placeholder="For example 50"><button type="submit">Save limit</button></form></div>
<div class="card"><h2>Use it in your AI assistant</h2><p>Add <code>${escape(base(env))}/mcp</code> as a custom connector.</p></div>
<form method="post" action="/logout"><button class="quiet" type="submit">Sign out</button></form>`,
  );
}

async function startConnect(
  env: Env,
  userId: string,
  p: Platform,
  back = false,
) {
  if (!available(ops(env)).includes(p))
    return message(
      "Not available",
      "This server isn't set up for that platform.",
    );
  const state = randomId();
  const verifier = randomId(32);
  await env.OAUTH_KV.put(
    "connect:" + state,
    JSON.stringify({ userId, p, back, verifier }),
    { expirationTtl: 600 },
  );
  return redirect(
    providers[p].authorizeUrl(
      ops(env),
      base(env) + "/connections/callback/" + p,
      state,
      verifier,
    ),
  );
}

async function finishConnect(env: Env, userId: string, p: Platform, url: URL) {
  const state = url.searchParams.get("state") ?? "";
  const pending = await env.OAUTH_KV.get<{
    userId: string;
    p: Platform;
    back?: boolean;
    verifier?: string;
  }>("connect:" + state, "json");
  if (!pending || pending.userId !== userId || pending.p !== p)
    return message("Connection expired", "Please start connecting again.");
  await env.OAUTH_KV.delete("connect:" + state);
  if (url.searchParams.get("error"))
    return message(
      "Not connected",
      escape(providers[p].label) +
        " didn't give access, so nothing was connected.",
    );
  const provider = providers[p];
  const { secret, expiresAt } = await provider.exchange(
    ops(env),
    url.searchParams,
    base(env) + "/connections/callback/" + p,
    pending.verifier,
  );
  const accounts = await provider.accounts(ops(env), secret);
  if (!accounts.length)
    return message(
      "No ad accounts found",
      "That sign-in has no ad accounts Harkall can use. Check you picked the right login, then try again.",
    );
  if (accounts.length === 1)
    return save(env, userId, p, secret, accounts[0], expiresAt, pending.back);
  const pick = randomId();
  await env.OAUTH_KV.put(
    "pick:" + pick,
    await seal(
      ops(env).TOKEN_ENCRYPTION_KEY ?? "",
      { p, secret, expiresAt, accounts, back: pending.back },
      "pick:" + userId,
    ),
    { expirationTtl: 600 },
  );
  const options = accounts
    .slice(0, 300)
    .map(
      (a, i) =>
        `<label class="card" style="display:block"><input type="radio" name="account" value="${i}" ${i ? "" : "checked"}> ${escape(a.name || a.id)} <span class="muted">· ${escape(a.id)} · ${escape(a.currency)}</span></label>`,
    )
    .join("");
  return page(
    "Pick an ad account",
    `<h1>Which ${escape(provider.label)} ad account?</h1><p>Harkall works with one ad account per platform. You can switch later by reconnecting.</p><form method="post" action="/connections/pick"><input type="hidden" name="pick" value="${pick}">${options}<button type="submit">Use this account</button></form>`,
  );
}

async function finishPick(request: Request, env: Env, userId: string) {
  const form = await request.formData();
  const key = "pick:" + String(form.get("pick") ?? "");
  const sealed = await env.OAUTH_KV.get(key);
  if (!sealed)
    return message("Choice expired", "Please start connecting again.");
  await env.OAUTH_KV.delete(key);
  const { p, secret, expiresAt, accounts, back } = await unseal<{
    p: Platform;
    secret: Secret;
    expiresAt?: number;
    accounts: Account[];
    back?: boolean;
  }>(ops(env).TOKEN_ENCRYPTION_KEY ?? "", sealed, "pick:" + userId);
  const a = accounts[Number(form.get("account"))];
  if (!a) return message("Pick an account", "Please start connecting again.");
  return save(env, userId, p, secret, a, expiresAt, back);
}

// ---------------------------------------------------------------- tool settings

type Saved = { secret: Secret; account: Account };
const open = (env: Env, userId: string, r: Row) =>
  unseal<Saved>(
    ops(env).TOKEN_ENCRYPTION_KEY ?? "",
    r.secret,
    bind(userId, r.platform),
  );
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

// Refreshes a connection's tokens if they're due and saves the new ones.
// Answers undefined when the person has to reconnect; throws when the platform
// can't be reached, so an outage isn't mistaken for a lost connection.
// X refresh tokens work once. Another Worker or Durable Object may have just
// spent this one, so if it's refused, look for the tokens the other one saved.
async function refreshed(
  env: Env,
  userId: string,
  r: Row,
): Promise<Saved | undefined> {
  const saved = await open(env, userId, r);
  const refresh = providers[r.platform].refresh;
  if (!refresh) return saved;
  let updated;
  try {
    updated = await refresh(ops(env), saved.secret);
  } catch (e) {
    if (!(e instanceof CallError && e.status === 400)) {
      // Refreshes start a few minutes early: the old token may still work.
      if (Number(saved.secret.tokenExpiresAt) > Date.now()) return saved;
      throw e;
    }
    for (let i = 0; i < 5; i++) {
      if (i) await wait(300);
      const now = (await connections(env, userId)).find(
        (x) => x.platform === r.platform,
      );
      if (!now) return undefined;
      if (now.secret !== r.secret)
        return expired(now) ? undefined : open(env, userId, now);
    }
    // Nobody replaced it: show it as expired, and don't try it again.
    await env.DB.prepare(
      "UPDATE connections SET expires_at = ? WHERE user_id = ? AND platform = ? AND secret = ?",
    )
      .bind(1, userId, r.platform, r.secret)
      .run();
    return undefined;
  }
  if (!updated) return saved;
  const next = { secret: updated.secret, account: saved.account };
  // Only replace the tokens that were refreshed, never a newer connection.
  await env.DB.prepare(
    "UPDATE connections SET secret = ?, expires_at = ? WHERE user_id = ? AND platform = ? AND secret = ?",
  )
    .bind(
      await seal(
        ops(env).TOKEN_ENCRYPTION_KEY ?? "",
        next,
        bind(userId, r.platform),
      ),
      updated.expiresAt ?? null,
      userId,
      r.platform,
      r.secret,
    )
    .run();
  return next;
}

// Calls in the same Worker or Durable Object share one refresh.
const refreshing = new Map<string, Promise<Saved | undefined>>();
function shared(env: Env, userId: string, r: Row) {
  const key = bind(userId, r.platform);
  let inflight = refreshing.get(key);
  if (!inflight) {
    inflight = refreshed(env, userId, r).finally(() => refreshing.delete(key));
    refreshing.set(key, inflight);
  }
  return inflight;
}

// Settings for one tool call: only this user's connections and limit, plus
// the operator's app credentials that those connections need.
export async function userSettings(
  env: Env,
  userId: string,
): Promise<Settings> {
  if (!(await subscribed(env, userId)))
    throw Error(
      "Your Harkall subscription isn't active, so ad accounts can't be used.",
    );
  const values: Record<string, string | undefined> = {};
  const stale = new Set<string>();
  const unreachable = new Set<string>();
  for (const r of await connections(env, userId)) {
    if (expired(r)) {
      stale.add(r.platform);
      continue;
    }
    let saved: Saved | undefined;
    if (providers[r.platform].refresh)
      try {
        saved = await shared(env, userId, r);
      } catch {
        unreachable.add(r.platform);
        continue;
      }
    else saved = await open(env, userId, r);
    if (!saved) {
      stale.add(r.platform);
      continue;
    }
    Object.assign(
      values,
      providers[r.platform].settings(ops(env), saved.secret, saved.account),
    );
  }
  const user = await env.DB.prepare(
    "SELECT max_daily_usd FROM users WHERE id = ?",
  )
    .bind(userId)
    .first<{ max_daily_usd: number | null }>();
  if (user?.max_daily_usd) values.MAX_DAILY_USD = String(user.max_daily_usd);
  const where = manage(env);
  return {
    values,
    missing(key) {
      if (key === "MAX_DAILY_USD")
        return (
          "Set a daily budget limit at " +
          where +
          " before creating campaigns or changing budgets."
        );
      const p = platform.safeParse(key.split("_")[0].toLowerCase());
      if (p.success && unreachable.has(p.data))
        return (
          "Couldn't renew " +
          providers[p.data].label +
          "'s access just now. The connection is still saved; try again shortly."
        );
      if (p.success)
        return stale.has(p.data)
          ? providers[p.data].label +
              "'s connection expired. Reconnect it at " +
              where +
              "."
          : providers[p.data].label +
              " isn't connected. Connect it at " +
              where +
              ".";
      return "This Harkall server is missing a setting (" + key + ").";
    },
  };
}
export async function describeConnections(env: Env, userId: string) {
  const rows = await connections(env, userId);
  return {
    manage: manage(env),
    connected: rows.map((r) => ({
      platform: r.platform,
      account: r.account_name || r.account_id,
      accountId: r.account_id,
      currency: r.currency,
      expired: expired(r),
    })),
    notConnected: available(ops(env)).filter(
      (p) => !rows.some((r) => r.platform === p),
    ),
  };
}

// ---------------------------------------------------------------- identity site

// The identity site (harkall.com) shows the Connections page itself. It reads
// and changes a user's connections with signed calls, and starts a connection
// by sending the person to /connections/go with a signed link. See README.
const SIGNED_FOR = 300;
const fresh = (ts: unknown) =>
  typeof ts === "number" &&
  Number.isInteger(ts) &&
  Math.abs(Date.now() / 1000 - ts) <= SIGNED_FOR;
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });

async function connectionsState(env: Env, userId: string) {
  const rows = await connections(env, userId);
  const user = await env.DB.prepare(
    "SELECT max_daily_usd FROM users WHERE id = ?",
  )
    .bind(userId)
    .first<{ max_daily_usd: number | null }>();
  return {
    platforms: available(ops(env)).map((p) => {
      const r = rows.find((x) => x.platform === p);
      return {
        platform: p,
        label: providers[p].label,
        connected: !!r,
        expired: r ? expired(r) : false,
        account: r ? r.account_name || r.account_id : null,
        accountId: r?.account_id ?? null,
        currency: r?.currency ?? null,
      };
    }),
    maxDailyUsd: user?.max_daily_usd ?? null,
  };
}

// POST /api/connections, body {sub, ts, action: "list" | "disconnect" |
// "limit", platform?, max?}, header X-Harkall-Signature: base64url
// HMAC-SHA256 of the body with IDENTITY_SECRET. Answers the user's state.
async function connectionsApi(request: Request, env: Env) {
  if (!external(env) || request.method !== "POST")
    return new Response("Not found", { status: 404 });
  const body = await request.text();
  if (
    body.length > 4096 ||
    !(await verify(
      ops(env).IDENTITY_SECRET ?? "",
      body,
      request.headers.get("X-Harkall-Signature") ?? "",
    ))
  )
    return json({ error: "Bad signature" }, 401);
  let call: {
    sub?: unknown;
    ts?: unknown;
    action?: unknown;
    platform?: unknown;
    max?: unknown;
  };
  try {
    call = JSON.parse(body);
  } catch {
    return json({ error: "Bad request" }, 400);
  }
  const sub = typeof call.sub === "string" ? call.sub : "";
  if (!/^[\w-]{1,64}$/.test(sub) || !fresh(call.ts))
    return json({ error: "Bad request" }, 400);
  if (call.action === "disconnect") {
    const p = platform.safeParse(call.platform);
    if (!p.success) return json({ error: "Unknown platform" }, 400);
    await env.DB.prepare(
      "DELETE FROM connections WHERE user_id = ? AND platform = ?",
    )
      .bind(sub, p.data)
      .run();
  } else if (call.action === "limit") {
    const max =
      call.max === null ? null : Math.round(Number(call.max) * 100) / 100;
    if (max !== null && !(max >= 1 && max <= 1000000))
      return json({ error: "Use $1 to $1,000,000 a day, or none." }, 400);
    await env.DB.prepare(
      "INSERT INTO users (id, created_at, max_daily_usd) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET max_daily_usd = excluded.max_daily_usd",
    )
      .bind(sub, Date.now(), max)
      .run();
  } else if (call.action !== "list")
    return json({ error: "Unknown action" }, 400);
  return json(await connectionsState(env, sub));
}

// GET /connections/go?platform&sub&ts&sig, sig = HMAC of
// "connect.<sub>.<platform>.<ts>": start connecting for the signed-in user,
// then send them back to CONNECTIONS_URL.
async function connectGo(request: Request, env: Env, url: URL) {
  if (!external(env)) return new Response("Not found", { status: 404 });
  const q = url.searchParams;
  const sub = q.get("sub") ?? "";
  const p = platform.safeParse(q.get("platform"));
  const ts = Number(q.get("ts"));
  if (
    !p.success ||
    !fresh(ts) ||
    !(await verify(
      ops(env).IDENTITY_SECRET ?? "",
      "connect." + sub + "." + p.data + "." + ts,
      q.get("sig") ?? "",
    ))
  )
    return message(
      "Link expired",
      `Please start again from <a href="${escape(manage(env))}">your Connections page</a>.`,
    );
  const who = await session(request, env);
  if (!who || who.userId !== sub)
    // Signs in (again) through the identity site, then comes back here.
    return redirect(
      "/login?next=" + encodeURIComponent(url.pathname + url.search),
    );
  if (!(await subscribed(env, who.userId))) return inactive(env);
  return startConnect(env, who.userId, p.data, true);
}

// ---------------------------------------------------------------- routing

export async function site(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  try {
    if (path === "/")
      return page(
        "Harkall",
        `<h1>Harkall</h1><p>This is a Harkall MCP server. <a href="/connections">Connect your ad platforms</a>, then add <code>${escape(base(env))}/mcp</code> as a custom connector in your AI assistant.</p>`,
      );
    if (path === "/login") return await login(request, env, url);
    if (path === "/login/callback")
      return await loginCallback(request, env, url);
    if (path === "/authorize") return await authorize(request, env, url);
    if (path === "/api/connections")
      return await connectionsApi(request, env);
    if (path === "/connections/go" && request.method === "GET")
      return await connectGo(request, env, url);
    if (path === "/logout" && request.method === "POST") {
      const id = cookie(request, COOKIE);
      if (id) await env.OAUTH_KV.delete("session:" + id);
      return redirect("/", { "Set-Cookie": setCookie(COOKIE, "", 0) });
    }
    if (path !== "/connections" && !path.startsWith("/connections/"))
      return new Response("Not found", { status: 404 });
    // The identity site has its own Connections page: use that one.
    if (path === "/connections" && ops(env).CONNECTIONS_URL)
      return redirect(manage(env) + url.search);
    const who = await session(request, env);
    if (!who)
      return redirect(
        "/login?next=" +
          encodeURIComponent(path === "/connections" ? path : "/connections"),
      );
    if (request.method === "GET" && path === "/connections")
      return await connectionsPage(env, who.userId, url);
    const cb = path.match(/^\/connections\/callback\/(\w+)$/);
    if (request.method === "GET" && cb) {
      const p = platform.safeParse(cb[1]);
      if (!p.success) return new Response("Not found", { status: 404 });
      return await finishConnect(env, who.userId, p.data, url);
    }
    if (request.method !== "POST")
      return new Response("Not found", { status: 404 });
    if (!sameOrigin(request, env))
      return message("Not allowed", "Please try again.", 403);
    if (!(await subscribed(env, who.userId))) return inactive(env);
    if (path === "/connections/limit") {
      const raw = String((await request.formData()).get("max") ?? "").trim();
      const max = raw === "" ? null : Math.round(Number(raw) * 100) / 100;
      if (max !== null && !(max >= 1 && max <= 1000000))
        return message(
          "Check the limit",
          "Use an amount from $1 to $1,000,000 a day, or leave it empty.",
        );
      await env.DB.prepare("UPDATE users SET max_daily_usd = ? WHERE id = ?")
        .bind(max, who.userId)
        .run();
      return redirect("/connections");
    }
    if (path === "/connections/pick")
      return await finishPick(request, env, who.userId);
    const act = path.match(/^\/connections\/(\w+)\/(start|disconnect)$/);
    const p = platform.safeParse(act?.[1]);
    if (!act || !p.success) return new Response("Not found", { status: 404 });
    if (act[2] === "start") return await startConnect(env, who.userId, p.data);
    await env.DB.prepare(
      "DELETE FROM connections WHERE user_id = ? AND platform = ?",
    )
      .bind(who.userId, p.data)
      .run();
    return redirect("/connections");
  } catch (e) {
    console.error("page error", path, e instanceof Error ? e.message : e);
    return message(
      "Something went wrong",
      escape(e instanceof Error ? e.message : "Please try again."),
      500,
    );
  }
}
