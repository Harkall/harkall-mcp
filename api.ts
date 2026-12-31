import { callX, warnFallback } from "./x-mcp.ts";
import { z } from "zod";
import { setting, missing } from "./context.ts";
export const platform = z.enum([
  "google",
  "meta",
  "reddit",
  "tiktok",
  "linkedin",
  "x",
]);
export type Platform = z.infer<typeof platform>;
const numericId = z.string().regex(/^\d{1,30}$/);
export const id = z.string().regex(/^[a-zA-Z0-9]{1,30}$/);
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
  if (p === "reddit")
    return z
      .string()
      .regex(/^[a-zA-Z0-9_-]+$/)
      .parse(v);
  return (p === "x" ? id : numericId).parse(v);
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
    case "x":
      return (
        "https://ads-api.x.com/" +
        z
          .string()
          .regex(/^\d+$/)
          .parse(setting("X_VERSION") || "12")
      );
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
const addDays = (iso: string, n: number) =>
  new Date(Date.parse(iso) + n * 86400000).toISOString().slice(0, 10);
// X synchronous analytics caps each request at 7 days; split longer ranges.
function xWindows(d: Dates) {
  const end = addDays(d.end, 1);
  const windows: { start: string; end: string }[] = [];
  for (let start = d.start; start < end; ) {
    const next = addDays(start, 7);
    const stop = next < end ? next : end;
    windows.push({ start, end: stop });
    start = stop;
  }
  return windows;
}
const xEmpty = (v: unknown) =>
  v == null || (Array.isArray(v) && v.every((n) => n == null));
function xSum(v: unknown) {
  if (v === null || v === undefined) return 0;
  if (Array.isArray(v))
    return v.reduce<number>((s, n) => s + (n == null ? 0 : Number(n)), 0);
  return Number(v);
}
// Local stdio cache for X OAuth 2.0 tokens: X refresh tokens are single-use,
// so keep the 2-hour access token and latest rotated refresh token in memory.
const xTokens = new Map<
  string,
  { access: string; refresh: string; expiresAt: number }
>();
export type RequestPlan = {
  path: string;
  method?: "POST" | "PATCH" | "PUT";
  body?: Row;
  query?: Row;
  form?: FormData;
  headers?: Record<string, string>;
  // X only: call this tool on X's MCP server, with `query` and `args` as its
  // arguments. `path` is the REST version, used if reading that way fails.
  tool?: string;
  args?: Row;
  // A second request that needs the first one's reply, such as its new ID.
  then?: (first: Row) => RequestPlan;
};
async function token(p: Platform) {
  const prefix = p.toUpperCase();
  if (p === "meta" || p === "tiktok" || !setting(prefix + "_REFRESH_TOKEN"))
    return required(prefix + "_TOKEN");
  const client = required(prefix + "_CLIENT_ID");
  const initialRefresh = required(prefix + "_REFRESH_TOKEN");
  if (p === "x") {
    const cacheKey = client + ":" + (setting("X_ACCOUNT") ?? "") + ":" + initialRefresh;
    const hit = xTokens.get(cacheKey);
    if (hit && hit.expiresAt > Date.now() + 60000) return hit.access;
    const useRefresh = hit?.refresh ?? initialRefresh;
    const secret = setting("X_CLIENT_SECRET");
    const headers: Record<string, string> = {};
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: useRefresh,
    });
    if (secret)
      headers.Authorization =
        "Basic " + Buffer.from(client + ":" + secret).toString("base64");
    else body.set("client_id", client);
    const r = await fetch("https://api.x.com/2/oauth2/token", {
      method: "POST",
      headers,
      body,
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    const data = (await r.json().catch(() => null)) as Row | null;
    if (!r.ok || !data?.access_token) throw Error("x OAuth refresh failed");
    const access = String(data.access_token);
    xTokens.set(cacheKey, {
      access,
      refresh: data.refresh_token ? String(data.refresh_token) : useRefresh,
      expiresAt: Date.now() + (Number(data.expires_in) || 7200) * 1000,
    });
    return access;
  }
  const secret = required(prefix + "_CLIENT_SECRET");
  const headers: Record<string, string> = {};
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: initialRefresh,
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
// X says what it objected to: a code, the field and a message. Show those, but
// never the value sent or the access token, and keep it short.
const xText = (v: unknown, token: string, max: number) =>
  typeof v === "string"
    ? v
        .replaceAll(token, "[hidden]")
        .replace(/[\x00-\x1f\x7f]+/g, " ")
        .trim()
        .slice(0, max)
    : "";
function xErrors(errors: unknown, token: string) {
  const text = (v: unknown, max: number) => xText(v, token, max);
  return (Array.isArray(errors) ? errors : [])
    .slice(0, 3)
    .map((e: Row | null) => {
      const field = text(e?.parameter, 60),
        said = [text(e?.message, 300), text(e?.details, 200)].filter(Boolean);
      return (
        (text(e?.code, 60) || "unknown") +
        (field ? " (field: " + field + ")" : "") +
        (said.length ? ": " + JSON.stringify(said.join(" / ")) : "")
      );
    })
    .join("; ");
}
async function xTool(auth: string, tool: string, args: Row): Promise<Row> {
  const { ok, reply, text } = await callX(auth, tool, args);
  const obj = (Array.isArray(reply) ? { data: reply } : reply) as Row | undefined;
  if (ok && obj && typeof obj === "object" && !obj.errors?.length) return obj;
  throw Error(
    "x " +
      tool +
      " failed. X said: " +
      (xErrors(obj?.errors, auth) ||
        JSON.stringify(xText(text, auth, 900) || "nothing")) +
      ". Verify state before retrying writes.",
  );
}
export async function request(p: Platform, plan: RequestPlan): Promise<Row> {
  const auth = await token(p);
  if (plan.tool)
    try {
      return await xTool(auth, plan.tool, { ...plan.query, ...plan.args });
    } catch (e) {
      // Never send a change twice.
      if (!plan.path) throw e;
      warnFallback(auth, plan.tool, (e as Error).message);
    }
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
    if (manager) headers["login-customer-id"] = numericId.parse(manager);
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
    (Array.isArray(obj.errors) && obj.errors.length > 0) ||
    obj.partialFailureError ||
    (p === "tiktok" && obj.code !== 0)
  ) {
    const said = p === "x" ? xErrors(obj?.errors, auth) : "";
    if (said)
      throw Error(
        "x HTTP " +
          res.status +
          ". X said: " +
          said +
          ". Verify state before retrying writes.",
      );
    const code =
      obj?.error?.code ?? obj?.errors?.[0]?.code ?? obj?.code ?? "unknown";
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
// "ads" and "countries" (spend by campaign and country) are Reddit only.
type Kind = "campaigns" | "groups" | "report" | "ads" | "countries";
export function readPlan(
  p: Platform,
  kind: Kind,
  cursor?: string,
  d?: Dates,
  campaign?: string,
): RequestPlan {
  const a = account(p),
    groups = kind === "groups",
    report = kind === "report" || kind === "countries";
  if (p !== "reddit" && (kind === "ads" || kind === "countries"))
    throw Error("Only available for Reddit");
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
                numericId.parse(campaign) +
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
    case "x":
      if (report)
        return {
          path: "/stats/accounts/" + a,
          query: {
            entity: "CAMPAIGN",
            entity_ids: campaign ? id.parse(campaign) : undefined,
            start_time: d!.start,
            end_time: addDays(d!.end, 1),
            granularity: "TOTAL",
            metric_groups: "ENGAGEMENT,BILLING",
            placement: "ALL_ON_TWITTER",
          },
        };
      if (groups)
        return {
          path: "",
          tool: "list_line_items",
          args: { account_id: a },
          query: {
            ...(campaign ? { campaign_ids: id.parse(campaign) } : {}),
            count: 200,
            ...(cursor ? { cursor } : {}),
            with_draft: true,
          },
        };
      return {
        path: "/accounts/" + a + "/campaigns",
        tool: "list_campaigns",
        args: { account_id: a },
        query: {
          count: 200,
          ...(cursor ? { cursor } : {}),
          // Drafts, which Harkall creates, are left out by default.
          with_draft: true,
        },
      };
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
                  "id,name,status,effective_status,daily_budget,lifetime_budget" +
                  (groups ? ",campaign_id" : ""),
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
          (report
            ? "reports"
            : groups
              ? "ad_groups"
              : kind === "ads"
                ? "ads"
                : "campaigns"),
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
                  breakdowns:
                    kind === "countries"
                      ? ["CAMPAIGN_ID", "COUNTRY"]
                      : ["CAMPAIGN_ID"],
                  fields: ["IMPRESSIONS", "CLICKS", "SPEND"],
                },
              },
            }
          : {}),
      };
  }
}
async function xReportRows(d: Dates): Promise<Row[]> {
  checkDates(d);
  const a = account("x");
  type Metrics = {
    impressions: number;
    clicks: number;
    billed_charge_local_micro: number;
  };
  const totals = new Map<string, Metrics>();
  // Campaigns X calls active but returned no figures for. X has a known bug
  // that does this for ad-group budgets, so an empty reply isn't a zero.
  const missing = new Set<string>();
  let calls = 0;
  const get = async (tool: string, path: string, query: Row) => {
    if (++calls > 100)
      throw Error("Exceeded 100 pages. Refusing partial totals");
    const r = await request("x", { path, tool, args: { account_id: a }, query });
    if (!Array.isArray(r.data)) throw Error("x unexpected response");
    return r.data as Row[];
  };
  // Synchronous stats allow <=7 days and 20 IDs per call. Activity is checked
  // for each window, so a gap in one week can't hide behind another.
  for (const w of xWindows(d)) {
    const byPlacement = new Map<string, Set<string>>();
    for (const item of await get(
      "get_active_entities",
      "/stats/accounts/" + a + "/active_entities",
      {
        entity: "CAMPAIGN",
        start_time: w.start + "T00:00:00Z",
        end_time: w.end + "T00:00:00Z",
      },
    )) {
      const cid = item?.entity_id;
      if (typeof cid !== "string" || !cid) continue;
      const placements: string[] =
        Array.isArray(item.placements) && item.placements.length
          ? item.placements.filter((x: unknown) => typeof x === "string" && x)
          : ["ALL_ON_TWITTER"];
      for (const pl of placements) {
        const set = byPlacement.get(pl) ?? new Set<string>();
        byPlacement.set(pl, set.add(cid));
      }
    }
    for (const [placement, idsSet] of byPlacement) {
      const ids = [...idsSet];
      for (let i = 0; i < ids.length; i += 20) {
        const batch = ids.slice(i, i + 20);
        const data = await get("get_account_stats", "/stats/accounts/" + a, {
          entity: "CAMPAIGN",
          entity_ids: batch.join(","),
          start_time: w.start + "T00:00:00Z",
          end_time: w.end + "T00:00:00Z",
          granularity: "TOTAL",
          metric_groups: "ENGAGEMENT,BILLING",
          placement,
        });
        for (const cid of batch) {
          const m = data.find((r) => String(r.id) === cid)?.id_data?.[0]
            ?.metrics;
          const acc = totals.get(cid) ?? {
            impressions: 0,
            clicks: 0,
            billed_charge_local_micro: 0,
          };
          if (
            [m?.impressions, m?.clicks, m?.billed_charge_local_micro].every(
              xEmpty,
            )
          )
            missing.add(cid);
          acc.impressions += xSum(m?.impressions);
          acc.clicks += xSum(m?.clicks);
          acc.billed_charge_local_micro += xSum(m?.billed_charge_local_micro);
          totals.set(cid, acc);
        }
      }
    }
  }
  return [...totals].map(([cid, metrics]) => ({
    id: cid,
    missing: missing.has(cid),
    id_data: [{ metrics }],
  }));
}
export async function rows(
  p: Platform,
  kind: Kind,
  d?: Dates,
  campaign?: string,
) {
  if (p === "x" && kind === "report") {
    if (!d) throw Error("Dates required");
    return xReportRows(d);
  }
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
          : p === "reddit" && (kind === "report" || kind === "countries")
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
        : p === "x"
          ? r.next_cursor || undefined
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
  const m = p === "x" ? (r.id_data?.[0]?.metrics ?? r.metrics ?? r) : (r.metrics ?? r);
  const amount =
    p === "x"
      ? xSum(m.billed_charge_local_micro) / 1e6
      : Number(
          p === "linkedin"
            ? m.costInLocalCurrency
            : p === "google"
              ? m.costMicros
              : m.spend,
        ) / (p === "google" || p === "reddit" ? 1e6 : 1);
  const clicks = p === "x" ? xSum(m.clicks) : Number(m.clicks),
    impressions = p === "x" ? xSum(m.impressions) : Number(m.impressions);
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
      urnId(r.pivotValues?.[0]) ??
      (p === "x" ? r.id : undefined),
    currency: unit,
    spend: amount,
    clicks,
    impressions,
  };
}
export async function report(p: Platform, d: Dates) {
  const data = await rows(p, "report", d);
  const campaigns = data.map((r) => normalize(p, r));
  const missing = data.filter((r) => r.missing).length;
  if (missing)
    return {
      platform: p,
      currency: currency(p),
      ...d,
      spend: null,
      clicks: null,
      impressions: null,
      cpc: null,
      ctrPercent: null,
      warning:
        "Incomplete: X lists " +
        missing +
        " campaign(s) as active in these dates but returned no figures for some or all of that time. This is not zero spend, so no totals are given. Check X Ads Manager for the real numbers.",
      campaigns: campaigns.map((c, i) =>
        data[i].missing
          ? { ...c, spend: null, clicks: null, impressions: null }
          : c,
      ),
    };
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
      r.entity_status ??
      r.status,
    delivery:
      r.campaign?.servingStatus ??
      r.secondary_status ??
      r.effective_status ??
      r.servingStatuses?.join(", "),
    detail:
      r.delivery_status ??
      (Array.isArray(r.reasons_not_servable) && r.reasons_not_servable.length
        ? r.reasons_not_servable.join(", ")
        : undefined),
    budget:
      r.campaignBudget ??
      (p === "linkedin"
        ? { daily: r.dailyBudget, total: r.totalBudget }
        : p === "x"
          ? {
              dailyMicros: r.daily_budget_amount_local_micro,
              totalMicros: r.total_budget_amount_local_micro,
            }
          : p === "reddit"
            ? { goal: r.goal_type, micros: r.goal_value }
            : p === "meta"
              ? { dailyMinor: r.daily_budget, lifetimeMinor: r.lifetime_budget }
              : { mode: r.budget_mode, amount: r.budget }),
    resource: r.campaign?.campaignBudget,
    currency:
      r.customer?.currencyCode ??
      r.dailyBudget?.currencyCode ??
      r.totalBudget?.currencyCode ??
      r.currency,
  }));
}
export async function find(p: Platform, key: string) {
  const c = (await campaigns(p)).find((x) => x.id === key);
  if (!c) throw Error("Campaign missing from configured account");
  return c;
}
export const active = (x: unknown) =>
  ["ACTIVE", "ENABLE", "ENABLED"].includes(String(x));
// A campaign's ad groups (LinkedIn: its ads), as the platform returns them.
export const groupsOf = async (p: Platform, key: string) =>
  (await rows(p, "groups", undefined, key)).filter(
    (r) => (r.campaign?.id ?? r.campaign_id ?? urnId(r.campaign)) === key,
  );
export const groupStatus = (r: Row) =>
  r.adGroup?.status ??
  r.operation_status ??
  r.configured_status ??
  r.entity_status ??
  r.status ??
  r.intendedStatus;
export async function diagnose(p: Platform, key: string) {
  const campaign = await find(p, key);
  // LinkedIn has no ad groups under a campaign: its ads (creatives) stand in.
  const groups = (await groupsOf(p, key)).map((r) => ({
      id: String(r.adGroup?.id ?? r.adgroup_id ?? urnId(r.id) ?? r.id),
      status: groupStatus(r),
      delivery:
        r.secondary_status ??
        r.effective_status ??
        r.delivery_status ??
        (r.isServing === true
          ? "SERVING"
          : r.servingHoldReasons?.join(", ")),
    }));
  const findings = [];
  if (!active(campaign.status)) findings.push("Campaign is not enabled");
  if (!groups.length)
    findings.push(
      p === "linkedin"
        ? "No ads returned for this campaign. Add one in Campaign Manager."
        : p === "x"
          ? "No line items returned for this campaign. Add an ad group in X Ads Manager."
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
