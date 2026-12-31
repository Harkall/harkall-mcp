// How a user connects each ad platform: the platform's own sign-in page, the
// exchange of its reply for tokens, and the list of ad accounts to pick from.
// The operator's app credentials (one app per platform) come from settings;
// nothing here is specific to one user until a connection is saved.
import { createHash } from "node:crypto";
import { linkedinHeaders, type Platform } from "./api.ts";
import { callX, warnFallback } from "./x-mcp.ts";

export type Ops = Record<string, string | undefined>;
export type Account = {
  id: string;
  name?: string;
  currency: string;
  // Google only: the manager account the client account is reached through.
  manager?: string;
  // X only: an active funding instrument, used when creating campaigns.
  fundingInstrument?: string;
};
export type Secret = Record<string, string>;
export type Provider = {
  label: string;
  // Operator settings this provider needs before users can connect it.
  needs: string[];
  authorizeUrl(
    ops: Ops,
    redirect: string,
    state: string,
    verifier?: string,
  ): string;
  exchange(
    ops: Ops,
    query: URLSearchParams,
    redirect: string,
    verifier?: string,
  ): Promise<{ secret: Secret; expiresAt?: number }>;
  // Optional: refreshes and returns updated secret to persist (e.g. X rotating refresh tokens).
  refresh?(
    ops: Ops,
    secret: Secret,
  ): Promise<{ secret: Secret; expiresAt?: number } | undefined>;
  accounts(ops: Ops, secret: Secret): Promise<Account[]>;
  // Settings the tools read (see api.ts) for a saved connection.
  settings(ops: Ops, secret: Secret, account: Account): Ops;
};

type Json = Record<string, any>;
// The platform's HTTP status, so callers can tell a refused token (400) from
// an outage.
export class CallError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}
async function call(url: string, init: RequestInit = {}, what = "request") {
  const r = await fetch(url, {
    ...init,
    redirect: "error",
    signal: AbortSignal.timeout(20000),
  });
  const body = (await r.json().catch(() => null)) as Json | null;
  if (!r.ok || !body)
    throw new CallError(
      what + " failed (HTTP " + r.status + "). Try connecting again.",
      r.status,
    );
  return body;
}
const form = (values: Record<string, string>) => ({
  method: "POST",
  headers: { "Content-Type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(values),
});
const need = (ops: Ops, key: string) => {
  const v = ops[key];
  if (!v)
    throw Error("This server isn't set up for that platform (" + key + ")");
  return v;
};
const currency = (c: unknown) =>
  typeof c === "string" && /^[A-Z]{3}$/.test(c) ? c : undefined;
function keep(list: Partial<Account>[]): Account[] {
  return list.flatMap((a) =>
    a.id && currency(a.currency)
      ? [{ ...a, id: String(a.id), currency: a.currency! }]
      : [],
  );
}

const googleApi = (ops: Ops) =>
  "https://googleads.googleapis.com/" + (ops.GOOGLE_VERSION || "v24");
async function googleAccess(ops: Ops, refresh: string) {
  const t = await call(
    "https://oauth2.googleapis.com/token",
    form({
      grant_type: "refresh_token",
      refresh_token: refresh,
      client_id: need(ops, "GOOGLE_CLIENT_ID"),
      client_secret: need(ops, "GOOGLE_CLIENT_SECRET"),
    }),
    "Google sign-in",
  );
  return String(t.access_token);
}

const redditToken = (ops: Ops, values: Record<string, string>) =>
  call(
    "https://www.reddit.com/api/v1/access_token",
    {
      ...form(values),
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization:
          "Basic " +
          btoa(
            need(ops, "REDDIT_CLIENT_ID") +
              ":" +
              need(ops, "REDDIT_CLIENT_SECRET"),
          ),
        "User-Agent": need(ops, "REDDIT_USER_AGENT"),
      },
    },
    "Reddit sign-in",
  );

const tiktokApi = "https://business-api.tiktok.com/open_api/v1.3";

const xToken = (ops: Ops, values: Record<string, string>) =>
  call(
    "https://api.x.com/2/oauth2/token",
    {
      ...form(values),
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization:
          "Basic " +
          btoa(need(ops, "X_CLIENT_ID") + ":" + need(ops, "X_CLIENT_SECRET")),
      },
    },
    "X sign-in",
  );

export const providers: Record<Platform, Provider> = {
  google: {
    label: "Google Ads",
    needs: ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"],
    authorizeUrl: (ops, redirect, state) =>
      "https://accounts.google.com/o/oauth2/v2/auth?" +
      new URLSearchParams({
        client_id: need(ops, "GOOGLE_CLIENT_ID"),
        redirect_uri: redirect,
        response_type: "code",
        scope: "https://www.googleapis.com/auth/adwords",
        access_type: "offline",
        prompt: "consent",
        state,
      }),
    async exchange(ops, query, redirect) {
      const t = await call(
        "https://oauth2.googleapis.com/token",
        form({
          grant_type: "authorization_code",
          code: query.get("code") ?? "",
          redirect_uri: redirect,
          client_id: need(ops, "GOOGLE_CLIENT_ID"),
          client_secret: need(ops, "GOOGLE_CLIENT_SECRET"),
        }),
        "Google sign-in",
      );
      if (!t.refresh_token) throw Error("Google didn't allow offline access");
      return { secret: { refresh: String(t.refresh_token) } };
    },
    async accounts(ops, secret) {
      const access = await googleAccess(ops, secret.refresh);
      const headers = (manager?: string): Record<string, string> => ({
        Authorization: "Bearer " + access,
        ...(ops.GOOGLE_DEVELOPER_TOKEN
          ? { "developer-token": ops.GOOGLE_DEVELOPER_TOKEN }
          : {}),
        "Content-Type": "application/json",
        ...(manager ? { "login-customer-id": manager } : {}),
      });
      const search = (customer: string, query: string, manager?: string) =>
        call(
          googleApi(ops) + "/customers/" + customer + "/googleAds:search",
          {
            method: "POST",
            headers: headers(manager),
            body: JSON.stringify({ query }),
          },
          "Listing Google Ads accounts",
        );
      const list = await call(
        googleApi(ops) + "/customers:listAccessibleCustomers",
        { headers: headers() },
        "Listing Google Ads accounts",
      );
      const found: Partial<Account>[] = [];
      for (const name of (list.resourceNames ?? []).slice(0, 50)) {
        const cid = String(name).split("/")[1];
        if (!/^\d+$/.test(cid)) continue;
        const me = (
          await search(
            cid,
            "SELECT customer.id, customer.descriptive_name, customer.currency_code, customer.manager FROM customer",
          ).catch(() => ({ results: [] }))
        ).results?.[0]?.customer;
        if (!me) continue;
        if (!me.manager) {
          found.push({
            id: me.id,
            name: me.descriptiveName,
            currency: me.currencyCode,
          });
          continue;
        }
        // A manager account: offer the client accounts directly under it.
        const clients = await search(
          cid,
          "SELECT customer_client.id, customer_client.descriptive_name, customer_client.currency_code, customer_client.manager FROM customer_client WHERE customer_client.level = 1",
          cid,
        ).catch(() => ({ results: [] }));
        for (const r of clients.results ?? []) {
          const c = r.customerClient;
          if (c && !c.manager)
            found.push({
              id: c.id,
              name:
                (c.descriptiveName || c.id) +
                " (via " +
                (me.descriptiveName || cid) +
                ")",
              currency: c.currencyCode,
              manager: cid,
            });
        }
      }
      return keep(found);
    },
    settings: (ops, secret, a) => ({
      GOOGLE_ACCOUNT: a.id,
      GOOGLE_CURRENCY: a.currency,
      GOOGLE_MANAGER: a.manager,
      GOOGLE_REFRESH_TOKEN: secret.refresh,
      GOOGLE_CLIENT_ID: ops.GOOGLE_CLIENT_ID,
      GOOGLE_CLIENT_SECRET: ops.GOOGLE_CLIENT_SECRET,
      GOOGLE_DEVELOPER_TOKEN: ops.GOOGLE_DEVELOPER_TOKEN,
      GOOGLE_VERSION: ops.GOOGLE_VERSION,
    }),
  },

  meta: {
    label: "Meta (Facebook and Instagram)",
    needs: ["META_APP_ID", "META_APP_SECRET"],
    authorizeUrl: (ops, redirect, state) =>
      "https://www.facebook.com/" +
      (ops.META_VERSION || "v25.0") +
      "/dialog/oauth?" +
      new URLSearchParams({
        client_id: need(ops, "META_APP_ID"),
        redirect_uri: redirect,
        state,
        scope: "ads_read,ads_management",
        response_type: "code",
      }),
    async exchange(ops, query, redirect) {
      const graph =
        "https://graph.facebook.com/" + (ops.META_VERSION || "v25.0");
      const app = {
        client_id: need(ops, "META_APP_ID"),
        client_secret: need(ops, "META_APP_SECRET"),
      };
      const short = await call(
        graph +
          "/oauth/access_token?" +
          new URLSearchParams({
            ...app,
            redirect_uri: redirect,
            code: query.get("code") ?? "",
          }),
        {},
        "Meta sign-in",
      );
      // Swap for a long-lived token (about 60 days). Meta has no refresh
      // tokens, so the user reconnects when it runs out.
      const long = await call(
        graph +
          "/oauth/access_token?" +
          new URLSearchParams({
            ...app,
            grant_type: "fb_exchange_token",
            fb_exchange_token: String(short.access_token),
          }),
        {},
        "Meta sign-in",
      );
      return {
        secret: { token: String(long.access_token) },
        expiresAt: long.expires_in
          ? Date.now() + Number(long.expires_in) * 1000
          : undefined,
      };
    },
    async accounts(ops, secret) {
      const r = await call(
        "https://graph.facebook.com/" +
          (ops.META_VERSION || "v25.0") +
          "/me/adaccounts?" +
          new URLSearchParams({
            fields: "account_id,name,currency",
            limit: "200",
          }),
        { headers: { Authorization: "Bearer " + secret.token } },
        "Listing Meta ad accounts",
      );
      return keep(
        (r.data ?? []).map((a: Json) => ({
          id: a.account_id,
          name: a.name,
          currency: a.currency,
        })),
      );
    },
    settings: (ops, secret, a) => ({
      META_ACCOUNT: a.id,
      META_CURRENCY: a.currency,
      META_TOKEN: secret.token,
      META_VERSION: ops.META_VERSION,
    }),
  },

  tiktok: {
    label: "TikTok",
    needs: ["TIKTOK_APP_ID", "TIKTOK_APP_SECRET"],
    authorizeUrl: (ops, redirect, state) =>
      "https://business-api.tiktok.com/portal/auth?" +
      new URLSearchParams({
        app_id: need(ops, "TIKTOK_APP_ID"),
        redirect_uri: redirect,
        state,
      }),
    async exchange(ops, query) {
      const r = await call(
        tiktokApi + "/oauth2/access_token/",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            app_id: need(ops, "TIKTOK_APP_ID"),
            secret: need(ops, "TIKTOK_APP_SECRET"),
            auth_code: query.get("auth_code") ?? query.get("code") ?? "",
          }),
        },
        "TikTok sign-in",
      );
      if (r.code !== 0 || !r.data?.access_token)
        throw Error("TikTok sign-in failed. Try connecting again.");
      return {
        secret: {
          token: String(r.data.access_token),
          advertisers: JSON.stringify(r.data.advertiser_ids ?? []),
        },
      };
    },
    async accounts(_ops, secret) {
      const ids = (JSON.parse(secret.advertisers || "[]") as unknown[])
        .map(String)
        .slice(0, 100);
      if (!ids.length) return [];
      const r = await call(
        tiktokApi +
          "/advertiser/info/?" +
          new URLSearchParams({
            advertiser_ids: JSON.stringify(ids),
            fields: JSON.stringify(["advertiser_id", "name", "currency"]),
          }),
        { headers: { "Access-Token": secret.token } },
        "Listing TikTok advertisers",
      );
      return keep(
        (r.data?.list ?? []).map((a: Json) => ({
          id: a.advertiser_id,
          name: a.name,
          currency: a.currency,
        })),
      );
    },
    settings: (_ops, secret, a) => ({
      TIKTOK_ACCOUNT: a.id,
      TIKTOK_CURRENCY: a.currency,
      TIKTOK_TOKEN: secret.token,
    }),
  },

  linkedin: {
    label: "LinkedIn",
    needs: ["LINKEDIN_CLIENT_ID", "LINKEDIN_CLIENT_SECRET"],
    authorizeUrl: (ops, redirect, state) =>
      "https://www.linkedin.com/oauth/v2/authorization?" +
      new URLSearchParams({
        response_type: "code",
        client_id: need(ops, "LINKEDIN_CLIENT_ID"),
        redirect_uri: redirect,
        state,
        scope: "r_ads rw_ads r_ads_reporting",
      })
        .toString()
        .replace(/\+/g, "%20"),
    async exchange(ops, query, redirect) {
      const t = await call(
        "https://www.linkedin.com/oauth/v2/accessToken",
        form({
          grant_type: "authorization_code",
          code: query.get("code") ?? "",
          redirect_uri: redirect,
          client_id: need(ops, "LINKEDIN_CLIENT_ID"),
          client_secret: need(ops, "LINKEDIN_CLIENT_SECRET"),
        }),
        "LinkedIn sign-in",
      );
      if (!t.access_token) throw Error("LinkedIn sign-in failed");
      // Access lasts 60 days. Only approved Marketing partners also get a
      // refresh token (a year); without one the user reconnects.
      const refresh = t.refresh_token ? String(t.refresh_token) : undefined;
      const lasts = Number(
        refresh ? t.refresh_token_expires_in : t.expires_in,
      );
      return {
        secret: {
          token: String(t.access_token),
          ...(refresh ? { refresh } : {}),
        },
        expiresAt: lasts > 0 ? Date.now() + lasts * 1000 : undefined,
      };
    },
    async accounts(ops, secret) {
      const r = await call(
        "https://api.linkedin.com/rest/adAccounts?q=search&pageSize=100",
        {
          headers: {
            Authorization: "Bearer " + secret.token,
            ...linkedinHeaders(ops.LINKEDIN_VERSION),
          },
        },
        "Listing LinkedIn ad accounts",
      );
      return keep(
        (r.elements ?? [])
          .filter(
            (a: Json) => !["REMOVED", "PENDING_DELETION"].includes(a.status),
          )
          .map((a: Json) => ({
            id: a.id,
            name: a.name,
            currency: a.currency,
          })),
      );
    },
    settings: (ops, secret, a) => ({
      LINKEDIN_ACCOUNT: a.id,
      LINKEDIN_CURRENCY: a.currency,
      LINKEDIN_TOKEN: secret.token,
      LINKEDIN_REFRESH_TOKEN: secret.refresh,
      LINKEDIN_CLIENT_ID: ops.LINKEDIN_CLIENT_ID,
      LINKEDIN_CLIENT_SECRET: ops.LINKEDIN_CLIENT_SECRET,
      LINKEDIN_VERSION: ops.LINKEDIN_VERSION,
    }),
  },

  reddit: {
    label: "Reddit",
    needs: ["REDDIT_CLIENT_ID", "REDDIT_CLIENT_SECRET", "REDDIT_USER_AGENT"],
    authorizeUrl: (ops, redirect, state) =>
      "https://www.reddit.com/api/v1/authorize?" +
      new URLSearchParams({
        client_id: need(ops, "REDDIT_CLIENT_ID"),
        response_type: "code",
        state,
        redirect_uri: redirect,
        duration: "permanent",
        scope: "adsread adsedit",
      }),
    async exchange(ops, query, redirect) {
      const t = await redditToken(ops, {
        grant_type: "authorization_code",
        code: query.get("code") ?? "",
        redirect_uri: redirect,
      });
      if (!t.refresh_token) throw Error("Reddit didn't allow lasting access");
      return { secret: { refresh: String(t.refresh_token) } };
    },
    async accounts(ops, secret) {
      const t = await redditToken(ops, {
        grant_type: "refresh_token",
        refresh_token: secret.refresh,
      });
      const api = (path: string) =>
        call(
          "https://ads-api.reddit.com/api/v3" + path,
          {
            headers: {
              Authorization: "Bearer " + t.access_token,
              "User-Agent": need(ops, "REDDIT_USER_AGENT"),
            },
          },
          "Listing Reddit ad accounts",
        );
      const found: Partial<Account>[] = [];
      for (const b of ((await api("/me/businesses")).data ?? []).slice(0, 20))
        if (/^[a-zA-Z0-9_-]+$/.test(String(b.id)))
          found.push(
            ...((await api("/businesses/" + b.id + "/ad_accounts")).data ?? []),
          );
      return keep(found.filter((a) => /^[a-zA-Z0-9_-]+$/.test(String(a.id))));
    },
    settings: (ops, secret, a) => ({
      REDDIT_ACCOUNT: a.id,
      REDDIT_CURRENCY: a.currency,
      REDDIT_REFRESH_TOKEN: secret.refresh,
      REDDIT_CLIENT_ID: ops.REDDIT_CLIENT_ID,
      REDDIT_CLIENT_SECRET: ops.REDDIT_CLIENT_SECRET,
      REDDIT_USER_AGENT: ops.REDDIT_USER_AGENT,
    }),
  },

  x: {
    label: "X (Twitter)",
    needs: ["X_CLIENT_ID", "X_CLIENT_SECRET"],
    authorizeUrl: (ops, redirect, state, verifier) => {
      if (!verifier) throw Error("Missing PKCE verifier for X sign-in");
      const challenge = createHash("sha256")
        .update(verifier)
        .digest("base64url");
      return (
        "https://x.com/i/oauth2/authorize?" +
        new URLSearchParams({
          response_type: "code",
          client_id: need(ops, "X_CLIENT_ID"),
          redirect_uri: redirect,
          scope: "ads.read ads.write offline.access",
          state,
          code_challenge: challenge,
          code_challenge_method: "S256",
        })
          .toString()
          .replace(/\+/g, "%20")
      );
    },
    async exchange(ops, query, redirect, verifier) {
      const t = await xToken(ops, {
        grant_type: "authorization_code",
        code: query.get("code") ?? "",
        redirect_uri: redirect,
        code_verifier: verifier ?? "",
      });
      if (!t.access_token) throw Error("X sign-in failed");
      const expiresIn = Number(t.expires_in) || 7200;
      const tokenExpiresAt = Date.now() + expiresIn * 1000;
      const refresh = t.refresh_token ? String(t.refresh_token) : undefined;
      return {
        secret: {
          token: String(t.access_token),
          ...(refresh ? { refresh } : {}),
          tokenExpiresAt: String(tokenExpiresAt),
        },
        expiresAt: refresh ? undefined : tokenExpiresAt,
      };
    },
    async refresh(ops, secret) {
      if (!secret.refresh) return undefined;
      const exp = Number(secret.tokenExpiresAt);
      if (secret.token && exp > Date.now() + 5 * 60 * 1000) return undefined;
      const t = await xToken(ops, {
        grant_type: "refresh_token",
        refresh_token: secret.refresh,
      });
      if (!t.access_token) throw Error("X token refresh failed");
      const expiresIn = Number(t.expires_in) || 7200;
      const tokenExpiresAt = Date.now() + expiresIn * 1000;
      const refresh = t.refresh_token
        ? String(t.refresh_token)
        : secret.refresh;
      return {
        secret: {
          token: String(t.access_token),
          refresh,
          tokenExpiresAt: String(tokenExpiresAt),
        },
      };
    },
    async accounts(ops, secret) {
      const apiBase = "https://ads-api.x.com/" + (ops.X_VERSION || "12");
      const headers = { Authorization: "Bearer " + secret.token };
      // X's MCP server first, then REST (see x-mcp.ts).
      const list = async (
        tool: string,
        args: Json,
        path: string,
        doing: string,
      ): Promise<Json[]> => {
        const r = await callX(secret.token, tool, args);
        const data = (r.reply as Json | undefined)?.data;
        if (r.ok && Array.isArray(data)) return data;
        warnFallback(secret.token, tool, r.text);
        return (
          (await call(apiBase + path + "?count=200", { headers }, doing)).data ??
          []
        );
      };
      const found: Partial<Account>[] = [];
      for (const a of (
        await list("list_ads_accounts", {}, "/accounts", "Listing X ad accounts")
      ).slice(0, 50)) {
        const aid = String(a.id ?? "");
        if (a.deleted || !/^[a-zA-Z0-9]{1,30}$/.test(aid)) continue;
        // X stores currency on funding instruments rather than the account object.
        const fis = await list(
          "list_funding_instruments",
          { account_id: aid },
          "/accounts/" + aid + "/funding_instruments",
          "Listing X funding instruments",
        ).catch((): Json[] => []);
        const usable =
          fis.find(
            (f: Json) => !f.deleted && f.able_to_fund && currency(f.currency),
          ) ??
          fis.find((f: Json) => !f.deleted && currency(f.currency)) ??
          fis.find((f: Json) => currency(f.currency));
        if (!usable) continue;
        const fid =
          usable.able_to_fund &&
          !usable.deleted &&
          /^[a-zA-Z0-9]{1,30}$/.test(String(usable.id ?? ""))
            ? String(usable.id)
            : undefined;
        found.push({
          id: aid,
          name: a.name,
          currency: usable.currency,
          ...(fid ? { fundingInstrument: fid } : {}),
        });
      }
      return keep(found);
    },
    settings: (ops, secret, a) => ({
      X_ACCOUNT: a.id,
      X_CURRENCY: a.currency,
      X_FUNDING_INSTRUMENT: a.fundingInstrument,
      X_TOKEN: secret.token,
      X_VERSION: ops.X_VERSION,
    }),
  },
};

export const available = (ops: Ops) =>
  (Object.keys(providers) as Platform[]).filter((p) =>
    providers[p].needs.every((k) => ops[k]),
  );
