import { z } from "zod";
import { setting, missing } from "./context.ts";
export const platform = z.enum([
  "google",
  "meta",
  "reddit",
  "tiktok",
  "linkedin",
]);
export type Platform = z.infer<typeof platform>;
export const id = z.string().regex(/^\d{1,30}$/);
export type Row = Record<string, any>;
export const date = z.string().date();
export const range = { start: date, end: date };
export type Dates = { start: string; end: string };
export function checkDates(d: Dates) {
  const days = (Date.parse(d.end) - Date.parse(d.start)) / 86400000;
  if (days < 0 || days >= 30) throw Error("Use 1–30 inclusive days");
}
export function required(key: string) {
  const v = setting(key);
  if (!v) throw Error(missing(key));
  return v;
}
export function account(p: Platform) {
  const v = required(p.toUpperCase() + "_ACCOUNT");
  return p === "reddit"
    ? z
        .string()
        .regex(/^[a-zA-Z0-9_-]+$/)
        .parse(v)
    : id.parse(v);
}
export function currency(p: Platform) {
  return z
    .string()
    .regex(/^[A-Z]{3}$/)
    .parse(required(p.toUpperCase() + "_CURRENCY"));
}
export function root(p: Platform) {
  switch (p) {
    case "google":
      return (
        "https://googleads.googleapis.com/" +
        z
          .string()
          .regex(/^v\d+$/)
          .parse(setting("GOOGLE_VERSION") || "v24") +
        "/customers/" +
        account(p)
      );
    case "meta":
      return (
        "https://graph.facebook.com/" +
        z
          .string()
          .regex(/^v\d+\.0$/)
          .parse(setting("META_VERSION") || "v25.0")
      );
    case "reddit":
      return "https://ads-api.reddit.com/api/v3";
    case "tiktok":
      return "https://business-api.tiktok.com/open_api/v1.3";
    case "linkedin":
      return "https://api.linkedin.com/rest";
  }
}
// LinkedIn wants a dated version on every call; each is supported a year.
export const linkedinVersion = (v?: string) =>
  z
    .string()
    .regex(/^20\d{4}$/)
    .parse(v || "202611");
export const linkedinHeaders = (v?: string) => ({
  "Linkedin-Version": linkedinVersion(v),
  "X-Restli-Protocol-Version": "2.0.0",
});
// Rest.li dates: (year:2026,month:12,day:1). Its parentheses stay unencoded.
const restliDate = (s: string) => {
  const [year, month, day] = s.split("-").map(Number);
  return "(year:" + year + ",month:" + month + ",day:" + day + ")";
};
// The numeric ID at the end of a LinkedIn URN (urn:li:sponsoredCampaign:7).
export const urnId = (x: unknown) =>
  typeof x === "string" ? x.split(":").pop() : undefined;
export type RequestPlan = {
  path: string;
  method?: "POST" | "PATCH";
  body?: Row;
  query?: Row;
  form?: FormData;
  headers?: Record<string, string>;
};
async function token(p: Platform) {
  const prefix = p.toUpperCase();
  if (p === "meta" || p === "tiktok" || !setting(prefix + "_REFRESH_TOKEN"))
    return required(prefix + "_TOKEN");
  const client = required(prefix + "_CLIENT_ID"),
    secret = required(prefix + "_CLIENT_SECRET");
  const headers: Record<string, string> = {};
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: required(prefix + "_REFRESH_TOKEN"),
  });
  if (p !== "reddit") {
    body.set("client_id", client);
    body.set("client_secret", secret);
  } else {
    headers.Authorization =
      "Basic " + Buffer.from(client + ":" + secret).toString("base64");
    headers["User-Agent"] = required("REDDIT_USER_AGENT");
  }
  const r = await fetch(
    {
      google: "https://oauth2.googleapis.com/token",
      reddit: "https://www.reddit.com/api/v1/access_token",
      linkedin: "https://www.linkedin.com/oauth/v2/accessToken",
    }[p],
    {
      method: "POST",
      headers,
      body,
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    },
  );
  const data = (await r.json()) as Row;
  if (!r.ok || !data.access_token) throw Error(p + " OAuth refresh failed");
  return data.access_token as string;
}
export async function request(p: Platform, plan: RequestPlan): Promise<Row> {
  const auth = await token(p);
  const headers: Record<string, string> =
    p === "tiktok"
      ? { "Access-Token": auth }
      : { Authorization: "Bearer " + auth };
  if (p === "google") {
    // Google retired developer tokens in 2026: access now comes from the
    // OAuth client's Cloud project. Send one only if an old setup has it.
    const token = setting("GOOGLE_DEVELOPER_TOKEN");
    if (token) headers["developer-token"] = token;
    const manager = setting("GOOGLE_MANAGER");
    if (manager) headers["login-customer-id"] = id.parse(manager);
  }
  if (p === "reddit") headers["User-Agent"] = required("REDDIT_USER_AGENT");
  if (p === "linkedin")
    Object.assign(headers, linkedinHeaders(setting("LINKEDIN_VERSION")));
  Object.assign(headers, plan.headers);
  if (plan.body) headers["Content-Type"] = "application/json";
  const url = new URL(root(p) + plan.path);
  for (const [key, value] of Object.entries(plan.query || {}))
    if (value !== undefined)
      url.searchParams.set(
        key,
        typeof value === "string" ? value : JSON.stringify(value),
      );
  const res = await fetch(url, {
    method: plan.method || "GET",
    headers,
    body: plan.form ?? (plan.body ? JSON.stringify(plan.body) : undefined),
    redirect: "error",
    signal: AbortSignal.timeout(45000),
  });
  // LinkedIn answers a successful update with 204 and no body.
  const obj =
    res.status === 204
      ? {}
      : ((await res.json().catch(() => null)) as Row | null);
  if (
    !res.ok ||
    !obj ||
    obj.error ||
    obj.partialFailureError ||
    (p === "tiktok" && obj.code !== 0)
  ) {
    const code = obj?.error?.code ?? obj?.code ?? "unknown";
    throw Error(
      p +
        " HTTP " +
        res.status +
        " API " +
        String(code).slice(0, 15) +
        " " +
        String(obj?.error?.status ?? "") +
        " Check permissions, API version and request fields. Verify state before retrying writes.",
    );
  }
  return obj;
}
export const gsearch = (query: string, pageToken?: string): RequestPlan => ({
  path: "/googleAds:search",
  method: "POST",
  body: { query, pageToken },
});
export function readPlan(
  p: Platform,
  kind: "campaigns" | "groups" | "report",
  cursor?: string,
  d?: Dates,
  campaign?: string,
): RequestPlan {
  const a = account(p),
    groups = kind === "groups",
    report = kind === "report";
  if (report && !d) throw Error("Dates required");
  if (d) checkDates(d);
  switch (p) {
    case "linkedin": {
      // Rest.li queries go in the path as is: URLSearchParams would encode
      // the parentheses LinkedIn needs.
      const page = cursor ? "&pageToken=" + encodeURIComponent(cursor) : "";
      if (report)
        return {
          path:
            "/adAnalytics?q=analytics&pivot=CAMPAIGN&timeGranularity=ALL&dateRange=(start:" +
            restliDate(d!.start) +
            ",end:" +
            restliDate(d!.end) +
            ")&accounts=List(urn%3Ali%3AsponsoredAccount%3A" +
            a +
            ")&fields=impressions,clicks,costInLocalCurrency,pivotValues",
        };
      if (groups)
        return {
          path:
            "/adAccounts/" +
            a +
            "/creatives?q=criteria&pageSize=100" +
            (campaign
              ? "&campaigns=List(urn%3Ali%3AsponsoredCampaign%3A" +
                id.parse(campaign) +
                ")"
              : "") +
            page,
          headers: { "X-RestLi-Method": "FINDER" },
        };
      return {
        path:
          "/adAccounts/" +
          a +
          "/adCampaigns?q=search&search=(status:(values:List(ACTIVE,PAUSED,DRAFT,COMPLETED,CANCELED,ARCHIVED)))&pageSize=100" +
          page,
      };
    }
    case "google":
      return gsearch(
        report
          ? "SELECT campaign.id, customer.currency_code, metrics.impressions, metrics.clicks, metrics.cost_micros FROM campaign WHERE segments.date BETWEEN '" +
              d!.start +
              "' AND '" +
              d!.end +
              "'"
          : groups
            ? "SELECT campaign.id, ad_group.id, ad_group.status, ad_group.name FROM ad_group WHERE ad_group.status != 'REMOVED'"
            : "SELECT campaign.id, campaign.name, campaign.status, campaign.serving_status, campaign.campaign_budget, campaign_budget.amount_micros, campaign_budget.explicitly_shared, campaign_budget.reference_count, customer.currency_code FROM campaign WHERE campaign.status != 'REMOVED'",
        cursor,
      );
    case "meta":
      return {
        path:
          "/act_" +
          a +
          "/" +
          (report ? "insights" : groups ? "adsets" : "campaigns"),
        query: {
          limit: 100,
          after: cursor,
          ...(report
            ? {
                level: "campaign",
                time_range: { since: d!.start, until: d!.end },
                fields: "campaign_id,account_currency,spend,clicks,impressions",
              }
            : {
                fields:
                  "id,name,status,effective_status," +
                  (groups ? "campaign_id" : "daily_budget,lifetime_budget"),
              }),
        },
      };
    case "tiktok":
      return {
        path: report
          ? "/report/integrated/get/"
          : groups
            ? "/adgroup/get/"
            : "/campaign/get/",
        query: {
          advertiser_id: a,
          page: Number(cursor || 1),
          page_size: 100,
          ...(report
            ? {
                report_type: "BASIC",
                data_level: "AUCTION_CAMPAIGN",
                dimensions: ["campaign_id"],
                metrics: ["spend", "clicks", "impressions"],
                start_date: d!.start,
                end_date: d!.end,
              }
            : {}),
        },
      };
    case "reddit":
      return {
        path:
          "/ad_accounts/" +
          a +
          "/" +
          (report ? "reports" : groups ? "ad_groups" : "campaigns"),
        query: { page_size: 100, after: cursor },
        ...(report
          ? {
              method: "POST",
              body: {
                data: {
                  starts_at: d!.start + "T00:00:00Z",
                  ends_at:
                    new Date(Date.parse(d!.end) + 86400000)
                      .toISOString()
                      .split(".")[0] + "Z",
                  breakdowns: ["CAMPAIGN_ID"],
                  fields: ["IMPRESSIONS", "CLICKS", "SPEND"],
                },
              },
            }
          : {}),
      };
  }
}
export async function rows(
  p: Platform,
  kind: "campaigns" | "groups" | "report",
  d?: Dates,
  campaign?: string,
) {
  const all: Row[] = [];
  let cursor: string | undefined, redditQuery: Row | undefined;
  for (let i = 0; i < 100; i++) {
    const plan = readPlan(p, kind, cursor, d, campaign);
    if (redditQuery) plan.query = redditQuery;
    const r = await request(p, plan);
    const list =
      p === "linkedin"
        ? r.elements
        : p === "google"
        ? (r.results ?? [])
        : p === "tiktok"
          ? r.data?.list
          : p === "reddit" && kind === "report"
            ? r.data?.metrics
            : r.data;
    if (!Array.isArray(list)) throw Error(p + " unexpected response");
    all.push(...list);
    if (p === "reddit") {
      if (!r.pagination?.next_url) return all;
      const next = new URL(r.pagination.next_url, root(p));
      if (next.origin + next.pathname !== root(p) + plan.path)
        throw Error("Invalid pagination URL");
      redditQuery = Object.fromEntries(next.searchParams);
      continue;
    }
    cursor =
      p === "linkedin"
        ? r.metadata?.nextPageToken || undefined
        : p === "google"
        ? r.nextPageToken
        : p === "meta"
          ? r.paging?.next
            ? r.paging?.cursors?.after
            : undefined
          : r.data.page_info?.total_page > i + 1
            ? String(i + 2)
            : undefined;
    if (!cursor) return all;
  }
  throw Error("Exceeded 100 pages. Refusing partial totals");
}
export function normalize(p: Platform, r: Row) {
  const m = r.metrics ?? r;
  const amount =
    Number(
      p === "linkedin"
        ? m.costInLocalCurrency
        : p === "google"
          ? m.costMicros
          : m.spend,
    ) /
    (p === "google" || p === "reddit" ? 1e6 : 1);
  const clicks = Number(m.clicks),
    impressions = Number(m.impressions);
  if (![amount, clicks, impressions].every(Number.isFinite))
    throw Error("Unexpected metric format");
  const unit = currency(p);
  if ((r.customer?.currencyCode ?? r.account_currency ?? unit) !== unit)
    throw Error("Currency mismatch");
  return {
    id:
      r.campaign?.id ??
      r.dimensions?.campaign_id ??
      r.campaign_id ??
      urnId(r.pivotValues?.[0]),
    currency: unit,
    spend: amount,
    clicks,
    impressions,
  };
}
export async function report(p: Platform, d: Dates) {
  const campaigns = (await rows(p, "report", d)).map((r) => normalize(p, r));
  const total = campaigns.reduce(
    (s, r) => ({
      spend: s.spend + r.spend,
      clicks: s.clicks + r.clicks,
      impressions: s.impressions + r.impressions,
    }),
    { spend: 0, clicks: 0, impressions: 0 },
  );
  return {
    platform: p,
    currency: currency(p),
    ...d,
    ...total,
    cpc: total.clicks ? total.spend / total.clicks : null,
    ctrPercent: total.impressions
      ? (100 * total.clicks) / total.impressions
      : null,
    campaigns,
  };
}
export async function campaigns(p: Platform) {
  return (await rows(p, "campaigns")).map((r) => ({
    id: String(r.campaign?.id ?? r.campaign_id ?? r.id),
    name: r.campaign?.name ?? r.campaign_name ?? r.name,
    status:
      r.campaign?.status ??
      r.operation_status ??
      r.configured_status ??
      r.status,
    delivery:
      r.campaign?.servingStatus ??
      r.secondary_status ??
      r.effective_status ??
      r.servingStatuses?.join(", "),
    detail: r.delivery_status,
    budget:
      r.campaignBudget ??
      (p === "linkedin"
        ? { daily: r.dailyBudget, total: r.totalBudget }
        : p === "reddit"
        ? { goal: r.goal_type, micros: r.goal_value }
        : p === "meta"
          ? { dailyMinor: r.daily_budget, lifetimeMinor: r.lifetime_budget }
          : { mode: r.budget_mode, amount: r.budget }),
    resource: r.campaign?.campaignBudget,
    currency:
      r.customer?.currencyCode ??
      r.dailyBudget?.currencyCode ??
      r.totalBudget?.currencyCode,
  }));
}
export async function find(p: Platform, key: string) {
  const c = (await campaigns(p)).find((x) => x.id === key);
  if (!c) throw Error("Campaign missing from configured account");
  return c;
}
export async function diagnose(p: Platform, key: string) {
  const campaign = await find(p, key);
  // LinkedIn has no ad groups under a campaign: its ads (creatives) stand in.
  const groups = (await rows(p, "groups", undefined, key))
    .filter(
      (r) =>
        (r.campaign?.id ?? r.campaign_id ?? urnId(r.campaign)) === key,
    )
    .map((r) => ({
      id: String(r.adGroup?.id ?? r.adgroup_id ?? urnId(r.id) ?? r.id),
      status:
        r.adGroup?.status ??
        r.operation_status ??
        r.configured_status ??
        r.status ??
        r.intendedStatus,
      delivery:
        r.secondary_status ??
        r.effective_status ??
        r.delivery_status ??
        (r.isServing === true
          ? "SERVING"
          : r.servingHoldReasons?.join(", ")),
    }));
  const active = (x: string) => ["ACTIVE", "ENABLE", "ENABLED"].includes(x);
  const findings = [];
  if (!active(campaign.status)) findings.push("Campaign is not enabled");
  if (!groups.length)
    findings.push(
      p === "linkedin"
        ? "No ads returned for this campaign. Add one in Campaign Manager."
        : "No standard ad groups returned. Check campaign type and setup.",
    );
  else if (groups.every((g) => g.status && !active(g.status)))
    findings.push("No enabled ad groups");
  return {
    campaign,
    groups,
    findings,
    scope:
      "Campaign and group status only. Check ad review, payment, schedule and audience in Ads Manager.",
  };
}
