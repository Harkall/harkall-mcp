import test from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  normalize,
  readPlan,
  platform,
  rows,
  diagnose,
  report,
  request,
} from "./api.ts";
import { auditReddit, checkReddit, lastFired } from "./audit-reddit.ts";
import { build, change } from "./changes.ts";
import { propose, review, apply, memoryStore } from "./approval.ts";
const store = memoryStore();
for (const p of platform.options) {
  const k = p.toUpperCase();
  process.env[k + "_ACCOUNT"] = "123";
  process.env[k + "_CURRENCY"] = "USD";
  process.env[k + "_TOKEN"] = "test-only";
  delete process.env[k + "_REFRESH_TOKEN"];
}
Object.assign(process.env, {
  MAX_DAILY_USD: "100",
  GOOGLE_DEVELOPER_TOKEN: "dummy",
  REDDIT_USER_AGENT: "test",
  REDDIT_PROFILE: "profile",
  X_FUNDING_INSTRUMENT: "lygyi",
});
const d = { start: "2026-01-01", end: "2026-01-02" };
// Stands in for X's MCP server. `tool` answers tools/call.
type XToolCall = { name: string; arguments: Record<string, any> };
async function xMcp(
  init: RequestInit,
  tool: (c: XToolCall) => object | Promise<object>,
) {
  const headers = new Headers(init.headers);
  assert.match(headers.get("authorization") ?? "", /^Bearer ./);
  assert.equal(init.redirect, "error");
  const m = JSON.parse(String(init.body));
  if (m.id === undefined) return new Response(null, { status: 202 });
  const result =
    m.method === "initialize"
      ? {
          protocolVersion: m.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "x", version: "1" },
        }
      : m.method === "tools/list"
        ? {
            tools: [
              {
                name: "create_line_item",
                inputSchema: {
                  type: "object",
                  properties: { account_id: {}, budget: {} },
                  required: ["account_id"],
                },
              },
            ],
          }
        : await tool(m.params);
  return Response.json({ jsonrpc: "2.0", id: m.id, result });
}
const xText = (x: unknown, isError = false) => ({
  content: [{ type: "text", text: typeof x === "string" ? x : JSON.stringify(x) }],
  isError,
});
// Answers X's read tools with a REST-shaped handler, so tests can check what
// was asked for as a URL.
const xReads: Record<string, string> = {
  list_ads_accounts: "/accounts",
  list_funding_instruments: "/accounts/ID/funding_instruments",
  list_campaigns: "/accounts/ID/campaigns",
  list_line_items: "/accounts/ID/line_items",
  get_active_entities: "/stats/accounts/ID/active_entities",
  get_account_stats: "/stats/accounts/ID",
};
const viaMcp =
  (handler: (u: URL, init: RequestInit) => Promise<Response>) =>
  async (u: URL, init: RequestInit) => {
    if (!String(u).endsWith("/mcp")) return handler(u, init);
    return xMcp(init, async (c) => {
      const { account_id, ...query } = c.arguments;
      const path = xReads[c.name]?.replace("ID", account_id);
      if (!path) return xText("Unknown tool " + c.name, true);
      const url = new URL("https://ads-api.x.com/12" + path);
      for (const [k, v] of Object.entries(query)) url.searchParams.set(k, String(v));
      const r = await handler(url, init);
      return xText(await r.json(), !r.ok);
    });
  };
const traffic = { impressions: "20", clicks: "3" };
const data = {
  google: {
    campaign: { id: "1" },
    metrics: { ...traffic, costMicros: "2500000" },
  },
  meta: { campaign_id: "1", ...traffic, spend: "2.5" },
  reddit: { campaign_id: "1", ...traffic, spend: 2500000 },
  tiktok: {
    dimensions: { campaign_id: "1" },
    metrics: { ...traffic, spend: "2.50" },
  },
  linkedin: {
    pivotValues: ["urn:li:sponsoredCampaign:1"],
    ...traffic,
    costInLocalCurrency: "2.5",
  },
  x: {
    id: "1",
    id_data: [
      {
        metrics: {
          impressions: [20],
          clicks: [3],
          billed_charge_local_micro: [2500000],
        },
      },
    ],
  },
};
for (const p of platform.options) {
  test(p + " paused drafts and guardrails", () => {
    const draft = () =>
      build({
        platform: p,
        action: "create",
        name: "Test",
        ...(p === "reddit" ? {} : { daily: 45 }),
      });
    if (p === "linkedin") assert.throws(draft, /Campaign Manager/);
    else {
      const plan = draft();
      assert.match(
        p === "x" ? plan.tool! : JSON.stringify(plan.body ?? plan.query),
        p === "x" ? /^create_campaign$/ : /PAUSED|DISABLE/,
      );
    }
    assert.match(
      JSON.stringify(build({ platform: p, action: "pause", id: "1" })),
      /PAUSED|DISABLE/,
    );
    assert.throws(() =>
      build({ platform: p, action: "budget", id: "1", daily: 101 }),
    );
    assert.throws(() =>
      build(
        { platform: p, action: "budget", id: "1", daily: 81 },
        { budget: { explicitlyShared: true } },
      ),
    );
    assert.throws(() =>
      readPlan(p, "report", undefined, { ...d, end: "2026-03-01" }),
    );
    assert.equal(normalize(p, data[p]).spend, 2.5);
  });
  test(p + " mock performance", async (t) => {
    t.mock.method(globalThis, "fetch", viaMcp(async (url: URL) =>
      Response.json(
        p === "x" && String(url).includes("/active_entities")
          ? { data: [{ entity_id: "1", placements: ["ALL_ON_TWITTER"] }] }
          : {
              google: { results: [data.google] },
              meta: { data: [data.meta] },
              reddit: { data: { metrics: [data.reddit] } },
              tiktok: { code: 0, data: { list: [data.tiktok] } },
              linkedin: { elements: [data.linkedin] },
              x: { data: [data.x] },
            }[p],
      )));
    const a = await report(p, d);
    assert.equal(a.ctrPercent, 15);
    assert.equal(a.campaigns[0].id, "1");
  });
}
test("provider budget units", () => {
  const opts = { action: "budget" as const, id: "1", daily: 23.45 };
  assert.equal(
    build(
      { ...opts, platform: "google" },
      {
        budget: { explicitlyShared: false, referenceCount: "1" },
        resource: "customers/123/campaignBudgets/2",
      },
    ).body?.operations[0].update.amountMicros,
    "23450000",
  );
  assert.equal(
    build({ ...opts, platform: "meta" }, { budget: { dailyMinor: 500 } }).body
      ?.daily_budget,
    2345,
  );
  assert.equal(
    build({ ...opts, platform: "reddit" }, { budget: { goal: "DAILY_SPEND" } })
      .body?.data.goal_value,
    23450000,
  );
  assert.equal(
    build(
      { ...opts, platform: "tiktok" },
      { budget: { mode: "BUDGET_MODE_DAY" } },
    ).body?.budget,
    23.45,
  );
  const li = build(
    { ...opts, platform: "linkedin" },
    { budget: { daily: { amount: "5", currencyCode: "USD" } } },
  );
  assert.deepEqual(li.body, {
    patch: {
      $set: { dailyBudget: { amount: "23.45", currencyCode: "USD" } },
    },
  });
  assert.equal(li.headers?.["X-RestLi-Method"], "PARTIAL_UPDATE");
  const xPlan = build(
    { ...opts, platform: "x", id: "8wku2" },
    { budget: { dailyMicros: 5000000 } },
  );
  assert.equal(xPlan.tool, "update_campaign");
  assert.equal(xPlan.path, "");
  assert.deepEqual(xPlan.args, { account_id: "123", campaign_id: "8wku2" });
  assert.equal(xPlan.query?.daily_budget_amount_local_micro, 23450000);
});
test("LinkedIn Rest.li URLs, pages and empty update replies", async (t) => {
  const urls: string[] = [];
  const replies = [
    { elements: [{ id: 1, name: "A", status: "ACTIVE" }], metadata: { nextPageToken: "x y" } },
    { elements: [{ id: 2, name: "B", status: "PAUSED", dailyBudget: { amount: "5", currencyCode: "USD" } }], metadata: {} },
  ];
  t.mock.method(globalThis, "fetch", async (u: URL, init: RequestInit) => {
    urls.push(String(u));
    assert.equal((init.headers as Record<string, string>)["Linkedin-Version"], "202611");
    return Response.json(replies.shift());
  });
  const { campaigns } = await import("./api.ts");
  const list = await campaigns("linkedin");
  assert.deepEqual(list.map((c) => c.id), ["1", "2"]);
  assert.equal(list[1].currency, "USD");
  assert.match(urls[0], /search=\(status:\(values:List\(ACTIVE,/);
  assert.match(urls[1], /pageToken=x%20y$/);
  const r = readPlan("linkedin", "report", undefined, { start: "2026-12-01", end: "2026-12-09" });
  assert.equal(
    new URL("https://api.linkedin.com/rest" + r.path).search,
    "?q=analytics&pivot=CAMPAIGN&timeGranularity=ALL&dateRange=(start:(year:2026,month:12,day:1),end:(year:2026,month:12,day:9))&accounts=List(urn%3Ali%3AsponsoredAccount%3A123)&fields=impressions,clicks,costInLocalCurrency,pivotValues",
  );
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 204 }));
  assert.deepEqual(
    await request("linkedin", build({ platform: "linkedin", action: "pause", id: "2" })),
    {},
  );
});
test("X Ads pagination, line items, chunked stats and error redaction", async (t) => {
  const prevAccount = process.env.X_ACCOUNT;
  const prevFunding = process.env.X_FUNDING_INSTRUMENT;
  process.env.X_ACCOUNT = "18ce54d4x5t";
  try {
    const urls: string[] = [];
    const pages: Record<string, unknown>[] = [
      {
        data: [
          {
            id: "8wku2",
            name: "Launch",
            entity_status: "ACTIVE",
            effective_status: "ACTIVE",
            daily_budget_amount_local_micro: 50000000,
            currency: "USD",
          },
        ],
        next_cursor: "c-next",
      },
      {
        data: [
          {
            id: "hwtbm",
            name: "Paused",
            entity_status: "PAUSED",
            reasons_not_servable: ["PAUSED_BY_ADVERTISER"],
            currency: "USD",
          },
        ],
        next_cursor: null,
      },
    ];
    t.mock.method(globalThis, "fetch", viaMcp(async (u: URL, init: RequestInit) => {
      urls.push(String(u));
      if (String(u).includes("/line_items")) {
        assert.equal(u.searchParams.get("campaign_ids"), "8wku2");
        assert.equal(u.searchParams.get("with_draft"), "true");
        return Response.json({
          data: [{ id: "itttx", campaign_id: "8wku2", entity_status: "PAUSED" }],
          next_cursor: null,
        });
      }
      return Response.json(pages.shift());
    }));
    const { campaigns } = await import("./api.ts");
    const list = await campaigns("x");
    assert.deepEqual(list.map((c) => c.id), ["8wku2", "hwtbm"]);
    assert.equal(list[1].detail, "PAUSED_BY_ADVERTISER");
    assert.match(urls[0], /\/12\/accounts\/18ce54d4x5t\/campaigns\?count=200&with_draft=true$/);
    assert.match(urls[1], /cursor=c-next/);

    // Diagnose with alphanumeric campaign ID checks line_items.
    pages.push({
      data: [{ id: "8wku2", name: "Launch", entity_status: "ACTIVE", currency: "USD" }],
      next_cursor: null,
    });
    const diag = await diagnose("x", "8wku2");
    assert.deepEqual(diag.findings, ["No enabled ad groups"]);
    assert.equal(diag.groups[0].id, "itttx");

    // 10-day report splits into two <=7-day windows and sums null-safe metrics.
    const statUrls: string[] = [];
    t.mock.method(globalThis, "fetch", viaMcp(async (u: URL) => {
      const s = String(u);
      statUrls.push(s);
      if (s.includes("/active_entities"))
        return Response.json({
          data: [
            {
              entity_id: "8wku2",
              placements: ["ALL_ON_TWITTER", "PUBLISHER_NETWORK"],
            },
          ],
        });
      return Response.json({
        data: [
          {
            id: "8wku2",
            id_data: [
              {
                metrics: s.includes("PUBLISHER_NETWORK")
                  ? { impressions: [10], clicks: null, billed_charge_local_micro: [500000] }
                  : { impressions: [20], clicks: [3], billed_charge_local_micro: [1000000] },
              },
            ],
          },
        ],
      });
    }));
    const perf = await report("x", { start: "2026-12-01", end: "2026-12-10" });
    assert.equal(statUrls.length, 6); // 2 windows * (1 active_entities + 2 placements)
    assert.ok(statUrls.some((s) => s.includes("start_time=2026-12-01") && s.includes("end_time=2026-12-08")));
    assert.ok(statUrls.some((s) => s.includes("start_time=2026-12-08") && s.includes("end_time=2026-12-11")));
    assert.equal(perf.campaigns.length, 1);
    assert.equal(perf.impressions, 60);
    assert.equal(perf.clicks, 6);
    assert.equal(perf.spend, 3);

    // X errors show the code, field and message, but not the value or token.
    t.mock.method(globalThis, "fetch", async () =>
      Response.json(
        {
          errors: [
            {
              code: "INVALID_PARAMETER",
              parameter: "start_time",
              message: "Expected time,\ngot " + process.env.X_TOKEN,
              details: "invalid date",
              value: "SECRET",
            },
          ],
          request: { params: { name: "SECRET" } },
        },
        { status: 400 },
      ),
    );
    await assert.rejects(
      request("x", { path: "/accounts/18ce54d4x5t/campaigns" }),
      (e) =>
        String(e).includes(
          'INVALID_PARAMETER (field: start_time): "Expected time, got [hidden] / invalid date"',
        ) &&
        !String(e).includes("SECRET") &&
        !String(e).includes(process.env.X_TOKEN!),
    );
    // Errors in any other shape still give the plain message.
    t.mock.method(globalThis, "fetch", async () =>
      Response.json({ title: "SECRET" }, { status: 403 }),
    );
    await assert.rejects(
      request("x", { path: "/accounts" }),
      (e) => /x HTTP 403 API unknown/.test(String(e)) && !String(e).includes("SECRET"),
    );

    // Create without funding instrument and upload_creative give clear errors.
    delete process.env.X_FUNDING_INSTRUMENT;
    assert.throws(
      () => build({ platform: "x", action: "create", name: "Test", daily: 10 }),
      /funding instrument/i,
    );
    assert.throws(
      () => build({ platform: "x", action: "upload", filename: "hero.png" }),
      /X Ads Manager/,
    );
  } finally {
    process.env.X_ACCOUNT = prevAccount;
    process.env.X_FUNDING_INSTRUMENT = prevFunding;
  }
});
test("X reports flag missing figures instead of showing zero", async (t) => {
  const full = { impressions: [20], clicks: [3], billed_charge_local_micro: [1000000] };
  const empty = { impressions: null, clicks: [null], billed_charge_local_micro: null };
  // b is active in both weeks; `second` is what X returns for its second one.
  const run = (second: object | undefined, bActive = true) => {
    t.mock.method(globalThis, "fetch", viaMcp(async (u: URL) => {
      const late = String(u).includes("start_time=2026-12-08");
      const b = !late || bActive;
      if (String(u).includes("/active_entities"))
        return Response.json({
          data: ["a", ...(b ? ["b"] : [])].map((entity_id) => ({
            entity_id,
            placements: ["ALL_ON_TWITTER"],
          })),
        });
      const m = late ? second : full;
      return Response.json({
        data: [
          { id: "a", id_data: [{ metrics: full }] },
          ...(b && m ? [{ id: "b", id_data: [{ metrics: m }] }] : []),
        ],
      });
    }));
    return report("x", { start: "2026-12-01", end: "2026-12-10" });
  };
  // Nulls, or no row at all, in just one week.
  for (const second of [empty, undefined]) {
    const r = await run(second);
    assert.equal(r.spend, null);
    assert.equal(r.clicks, null);
    assert.match("warning" in r ? r.warning : "", /1 campaign.*not zero spend/);
    assert.equal(r.campaigns.find((c) => c.id === "a")?.spend, 2);
    assert.equal(r.campaigns.find((c) => c.id === "b")?.spend, null);
  }
  // Real zeros, and weeks when a campaign wasn't active, are not missing.
  const zero = await run({ impressions: [0], clicks: [0], billed_charge_local_micro: [0] });
  assert.equal(zero.spend, 3);
  assert.ok(!("warning" in zero));
  assert.equal((await run(undefined, false)).spend, 3);
});
test("turns paused campaigns on, within the daily limit", async (t) => {
  const on = (platform: string, c: object) =>
    build(
      { platform, action: "enable", id: "7" } as Parameters<typeof build>[0],
      { status: "PAUSED", dailyTotal: 5, ...c },
    );
  const sent: Record<string, unknown> = {
    google: { status: "ENABLED" },
    meta: { status: "ACTIVE" },
    reddit: { configured_status: "ACTIVE" },
    linkedin: { status: "ACTIVE" },
    tiktok: { operation_status: "ENABLE" },
    x: { entity_status: "ACTIVE" },
  };
  for (const [p, status] of Object.entries(sent)) {
    const plan = on(p, {});
    assert.ok(JSON.stringify(plan.body ?? plan.query).includes(JSON.stringify(status).slice(1, -1)), p);
    assert.throws(() => on(p, { status: "ARCHIVED" }), /Only a paused campaign/);
    assert.throws(() => on(p, { status: "ACTIVE" }), /already on/);
    assert.throws(() => on(p, { dailyTotal: 101 }), /over your daily budget limit of \$100/);
    assert.throws(() => on(p, { dailyTotal: undefined }), /unknown/);
  }
  assert.throws(() => on("x", { status: "DRAFT" }), /draft/);

  // Where the budget is on the ad groups, those that are on are added up.
  const { prepare } = await import("./changes.ts");
  const { describe } = await import("./approval.ts");
  let campaign: object = {}, groups: object[] = [];
  t.mock.method(globalThis, "fetch", viaMcp(async (u: URL) => {
    const list = /adsets|adgroup|ad_groups|line_items/.test(String(u)) ? groups : [campaign];
    return Response.json(
      String(u).includes("tiktok") ? { code: 0, data: { list } } : { data: list },
    );
  }));
  const daily = async (platform: string, c: object, g: object[]) => {
    campaign = { id: "7", campaign_id: "7", name: "Test", ...c };
    groups = g.map((x) => ({ campaign_id: "7", ...x }));
    return (await prepare({ platform, action: "enable", id: "7" })).preview;
  };
  const cases: [string, object, object, object, object][] = [
    ["x", { entity_status: "PAUSED" }, { entity_status: "ACTIVE", daily_budget_amount_local_micro: 5_250_000 }, { entity_status: "PAUSED", daily_budget_amount_local_micro: 900_000_000 }, { entity_status: "ACTIVE", total_budget_amount_local_micro: 5_000_000 }],
    ["meta", { status: "PAUSED" }, { status: "ACTIVE", daily_budget: "525" }, { status: "PAUSED", daily_budget: "90000" }, { status: "ACTIVE", lifetime_budget: "500" }],
    ["reddit", { configured_status: "PAUSED" }, { configured_status: "ACTIVE", goal_type: "DAILY_SPEND", goal_value: 5_250_000 }, { configured_status: "PAUSED", goal_type: "DAILY_SPEND", goal_value: 900_000_000 }, { configured_status: "ACTIVE", goal_type: "LIFETIME_SPEND", goal_value: 5_000_000 }],
    ["tiktok", { operation_status: "DISABLE", budget_mode: "BUDGET_MODE_INFINITE", budget: 0 }, { operation_status: "ENABLE", budget_mode: "BUDGET_MODE_DAY", budget: 5.25 }, { operation_status: "DISABLE", budget_mode: "BUDGET_MODE_DAY", budget: 900 }, { operation_status: "ENABLE", budget_mode: "BUDGET_MODE_TOTAL", budget: 5 }],
  ];
  for (const [p, c, active, paused, lifetime] of cases) {
    const preview = await daily(p, c, [active, active, paused]);
    assert.equal(preview.before?.dailyTotal, 10.5, p);
    assert.match(describe(preview), /^Turn on campaign "Test" in .* It can start spending right away, with a budget of \$10\.50 a day\.$/);
    await assert.rejects(daily(p, c, [active, lifetime]), /can't tell/, p);
    await assert.rejects(daily(p, c, [paused]), /no ad groups turned on/, p);
  }
  // A budget on the campaign itself counts instead; a lifetime one is refused.
  assert.equal((await daily("meta", { status: "PAUSED", daily_budget: "700" }, [])).before?.dailyTotal, 7);
  await assert.rejects(daily("meta", { status: "PAUSED", lifetime_budget: "700" }, []), /can't tell/);
});
test("X reads fall back to REST, changes don't", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const rest: string[] = [];
  t.mock.method(globalThis, "fetch", async (u: URL, init: RequestInit) => {
    if (String(u).endsWith("/mcp"))
      return xMcp(init, () => xText("No such field for test-only", true));
    rest.push(u.pathname);
    return Response.json({ data: [{ id: "c1", name: "A", entity_status: "ACTIVE" }] });
  });
  const { campaigns } = await import("./api.ts");
  assert.equal((await campaigns("x"))[0].id, "c1");
  assert.deepEqual(rest, ["/12/accounts/123/campaigns"]);
  assert.match(String(warn.mock.calls[0].arguments[0]), /list_campaigns fell back.*\[hidden\]/);
  await assert.rejects(
    request("x", build({ platform: "x", action: "rename", id: "c1", name: "B" })),
    /update_campaign failed.*No such field/,
  );
  assert.equal(rest.length, 1);
});
test("X campaigns are created as drafts with an ad group", async (t) => {
  const create = { platform: "x", action: "create", name: "Test", daily: 5 } as const;
  assert.deepEqual(build(create).query, {
    account_id: "123",
    funding_instrument_id: "lygyi",
    name: "Test",
  });
  assert.throws(() => build({ ...create, daily: undefined }), /budget required/);
  assert.throws(() => build({ ...create, daily: 101 }), /MAX_DAILY_USD/);

  // Creates the campaign, then its ad group.
  const groups: Record<string, any>[] = [];
  let existing: object[] = [];
  let reply: (c: XToolCall) => object = () => xText({ data: { id: "li1" } });
  let posts = 0;
  t.mock.method(globalThis, "fetch", async (u: URL, init: RequestInit) => {
    if (String(u).endsWith("/mcp"))
      return xMcp(init, (c) => {
        if (c.name === "list_line_items") return xText({ data: existing });
        if (c.name === "list_campaigns")
          return xText({
            data: [{ id: "py1xj", name: "Test", entity_status: "DRAFT", currency: "USD" }],
          });
        if (c.name === "create_campaign") {
          posts++;
          return xText({ data: { id: "py1xj" } });
        }
        assert.equal(c.name, "create_line_item");
        groups.push(c.arguments);
        return reply(c);
      });
    throw Error("Changes must not use REST");
  });
  const store = memoryStore();
  const run = async (input: object, summary: RegExp) => {
    const preview = await propose(store, input);
    assert.match(preview.summary, summary);
    return apply(store, preview.changeId, async () => true);
  };
  const draft =
    /^Create a draft campaign "Test" in X \(Twitter\) account 123, with an ad group for website clicks and a budget of \$5\.00 a day\./;
  assert.ok("adGroup" in (await run(create, draft)));
  assert.equal(groups[0].campaign_id, "py1xj");
  assert.equal(groups[0].daily_budget_amount_local_micro, 5000000);
  assert.ok(!("entity_status" in groups[0]));
  assert.ok(Date.parse(groups[0].start_time) > Date.now());

  // The campaign exists even if its ad group is refused, so say so.
  reply = () => xText("Unknown argument daily for test-only", true);
  const partial = await run(create, draft);
  assert.equal(partial.applied, true);
  const warning = "warning" in partial ? partial.warning : "";
  assert.match(warning, /Don't create it again.*Unknown argument daily for \[hidden\]/);
  assert.match(warning, /Accepted fields: account_id, budget\. Required: account_id/);
  reply = () => xText({ errors: [{ code: "INVALID", message: "No" }] });
  const refused = await run(create, draft);
  assert.match("warning" in refused ? refused.warning : "", /INVALID: "No"/);

  // Setting its budget then adds the missing ad group, not a new campaign.
  reply = () => xText({ data: { id: "li2" } });
  posts = 0;
  const budget = { platform: "x", action: "budget", id: "py1xj", daily: 5 };
  const fixed = await run(budget, /^Add an ad group for website clicks, .*\$5\.00 a day, to draft campaign "Test"/);
  assert.deepEqual("result" in fixed && fixed.result, { data: { id: "li2" } });
  assert.equal(posts, 0);
  existing = [{ id: "li2", campaign_id: "py1xj" }];
  await assert.rejects(propose(store, budget), /on its ad group/);
  assert.throws(
    () => build({ platform: "x", action: "pause", id: "1" }, { status: "DRAFT" }),
    /isn't running/,
  );
  assert.throws(
    () => build({ platform: "x", action: "budget", id: "1", daily: 5 }, { budget: {} }),
    /on its ad group/,
  );
});
test("X OAuth 2.0 PKCE, funding instruments and rotating refresh", async (t) => {
  const { providers } = await import("./connect.ts");
  const ops = { X_CLIENT_ID: "cid", X_CLIENT_SECRET: "csec" };
  const verifier = "verifier-string-at-least-43-characters-long-12345";
  const auth = new URL(
    providers.x.authorizeUrl(ops, "https://mcp.harkall.com/connections/callback/x", "st1", verifier),
  );
  assert.equal(auth.origin + auth.pathname, "https://x.com/i/oauth2/authorize");
  assert.equal(auth.searchParams.get("code_challenge_method"), "S256");
  assert.equal(auth.searchParams.get("scope"), "ads.read ads.write offline.access");
  assert.ok(auth.searchParams.get("code_challenge"));

  t.mock.method(globalThis, "fetch", viaMcp(async (u: URL | string, init?: RequestInit) => {
    const s = String(u);
    if (s === "https://api.x.com/2/oauth2/token") {
      const h = init?.headers as Record<string, string>;
      assert.equal(h.Authorization, "Basic " + btoa("cid:csec"));
      const body = String(init?.body ?? "");
      if (body.includes("grant_type=authorization_code")) {
        assert.match(body, /code_verifier=verifier-string/);
        return Response.json({
          access_token: "at1",
          refresh_token: "rt1",
          expires_in: 7200,
        });
      }
      assert.match(body, /refresh_token=rt1/);
      return Response.json({
        access_token: "at2",
        refresh_token: "rt2",
        expires_in: 7200,
      });
    }
    if (s.endsWith("/12/accounts"))
      return Response.json({
        data: [
          { id: "18ce54d4x5t", name: "Main", deleted: false },
          { id: "del1", name: "Old", deleted: true },
        ],
      });
    if (s.includes("/funding_instruments"))
      return Response.json({
        data: [
          { id: "fi1", currency: "USD", able_to_fund: true, deleted: false },
        ],
      });
    throw Error("Unexpected URL: " + s);
  }));

  const ex = await providers.x.exchange(
    ops,
    new URLSearchParams({ code: "code1" }),
    "https://mcp.harkall.com/connections/callback/x",
    verifier,
  );
  assert.equal(ex.secret.token, "at1");
  assert.equal(ex.secret.refresh, "rt1");
  assert.equal(ex.expiresAt, undefined);

  const accts = await providers.x.accounts(ops, ex.secret);
  assert.deepEqual(accts, [
    { id: "18ce54d4x5t", name: "Main", currency: "USD", fundingInstrument: "fi1" },
  ]);

  // Fresh token skips refresh; expired token rotates refresh token.
  assert.equal(await providers.x.refresh!(ops, ex.secret), undefined);
  const rotated = await providers.x.refresh!(ops, {
    ...ex.secret,
    tokenExpiresAt: String(Date.now() - 1000),
  });
  assert.equal(rotated?.secret.token, "at2");
  assert.equal(rotated?.secret.refresh, "rt2");
});
test("reject unsafe IDs and file paths", () => {
  assert.throws(() =>
    change.parse({ platform: "google", action: "pause", id: "../x" }),
  );
  assert.throws(() =>
    change.parse({
      platform: "meta",
      action: "upload",
      filename: "../password.jpg",
    }),
  );
});
test("Reddit diagnosis and changed state", async (t) => {
  let name = "old";
  t.mock.method(globalThis, "fetch", async (url: URL) =>
    Response.json({
      data: url.pathname.endsWith("campaigns")
        ? [{ id: "1", configured_status: "ACTIVE", name }]
        : [{ campaign_id: "1", configured_status: "PAUSED" }],
    }),
  );
  assert.deepEqual((await diagnose("reddit", "1")).findings, [
    "No enabled ad groups",
  ]);
  const ticket = await propose(store, {
    platform: "reddit",
    action: "pause",
    id: "1",
  });
  await review(store, ticket.changeId);
  name = "new";
  await assert.rejects(review(store, ticket.changeId), /changed/);
  await assert.rejects(
    propose(store, { platform: "reddit", action: "pause", id: "2" }),
    /missing/,
  );
});
test("Reddit audit reads the setup and flags what's missing", async (t) => {
  const own = { campaign_id: "1", configured_status: "ACTIVE" };
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    const path = url.pathname.replace("/api/v3", "");
    calls.push(init.method + " " + path);
    const list = (data: object[]) => Response.json({ data });
    if (path.endsWith("/campaigns"))
      return list([{ id: "1", name: "C", conversion_pixel_id: "a2_p" }]);
    if (path.endsWith("/ad_groups"))
      return list([
        { ...own, id: "g1", name: "G", end_time: "2020-01-01T00:00:00Z", targeting: { communities: ["LongDistance"], geolocations: [], keywords: [], expand_targeting: false, locations: ["FEED", "COMMENTS_PAGE"] } },
        { ...own, id: "g2", configured_status: "ARCHIVED", targeting: {} },
        { ...own, campaign_id: "2", id: "g3", targeting: {} },
      ]);
    if (path.endsWith("/ads"))
      return list([
        { ...own, id: "a1", ad_group_id: "g1", post_id: "t3_x" },
        { ...own, campaign_id: "2", id: "a2", ad_group_id: "g3", post_id: "t3_y" },
      ]);
    if (path.endsWith("/reports")) {
      assert.deepEqual(JSON.parse(String(init.body)).data.breakdowns, ["CAMPAIGN_ID", "COUNTRY"]);
      return Response.json({
        data: { metrics: [
          { campaign_id: "1", country: "BD", spend: 2_500_000, clicks: 3 },
          { campaign_id: "1", country: "US", spend: 0, clicks: 0 },
          { campaign_id: "2", country: "FR", spend: 9_000_000, clicks: 1 },
        ] },
      });
    }
    if (path === "/pixels/a2_p/last_fired_at")
      return Response.json({ data: { page_visit: null, purchase: null } });
    assert.equal(path, "/posts/t3_x");
    return Response.json({ data: { headline: "Hi", type: "IMAGE", content: [{ call_to_action: "Learn More" }] } });
  });
  const r = await auditReddit("1");
  const by = Object.fromEntries(r.findings.map((f) => [f.check, f]));
  assert.equal(by.pixel.status, "problem");
  assert.match(by.pixel.found, /no record of any event/);
  assert.match(by.locations.found, /worldwide.* 1 country, most in BD \(2\.50\)/);
  assert.match(by.ad_groups.found, /one ad group/);
  assert.match(by.communities.found, /1 community/);
  assert.equal(by.keywords.status, "idea");
  assert.equal(by.interests.status, "idea");
  assert.equal(by.schedule.status, "warning");
  assert.equal(by.ad_variety.status, "warning");
  assert.equal(r.ads.length, 1);
  assert.equal(r.findings[0].status, "problem");
  // Reads only: the one POST is the report.
  assert.ok(calls.every((c) => c.startsWith("GET ") || c.endsWith("/reports")));
  await assert.rejects(auditReddit("9"), /missing/);
});
test("Reddit audit passes a good setup, and says what it couldn't read", () => {
  const now = Date.parse("2026-12-31T00:00:00Z"),
    created = "2026-12-20T00:00:00Z";
  const group = (id: string, targeting: object) => ({
    id,
    targeting: { geolocations: ["US"], expand_targeting: true, locations: ["FEED", "COMMENTS_PAGE"], ...targeting },
  });
  const good = {
    campaign: { conversion_pixel_id: "a2_p" },
    groups: [
      group("g1", { communities: Array(15).fill("x") }),
      group("g2", { keywords: ["ldr"] }),
      group("g3", { interests: ["dating"] }),
    ],
    ads: [
      { id: "1", adGroup: "g1", headline: "One", type: "IMAGE", created },
      { id: "2", adGroup: "g2", headline: "Two", type: "VIDEO", created },
    ],
    pixelFired: now - 3600000,
    now,
  };
  assert.deepEqual(checkReddit(good).filter((f) => f.status !== "ok"), []);
  const status = (s: object, check: string) =>
    checkReddit({ ...good, ...s }).find((f) => f.check === check)?.status;
  assert.equal(status({ pixelFired: undefined }, "pixel"), "unknown");
  assert.equal(status({ pixelFired: now - 9 * 86400000 }, "pixel"), "warning");
  assert.equal(status({ campaign: {} }, "pixel"), "problem");
  assert.equal(status({ groups: [group("g1", { keywords: ["a"], communities: Array(15).fill("x") })] }, "ad_groups"), "warning");
  const ads = Array.from({ length: 4 }, (_, i) => ({ id: String(i), adGroup: "g1", headline: i % 2 ? "Same line" : " same  LINE " }));
  assert.equal(status({ ads }, "ad_variety"), "warning");
  assert.equal(status({ ads: [{ id: "1", adGroup: "g1", headline: "x".repeat(150) }] }, "headline_length"), "warning");
  assert.equal(status({ ads: [{ id: "1", adGroup: "g1" }] }, "headlines_read"), "unknown");
  assert.equal(lastFired({ page_visit: null, custom_events: {} }), null);
  assert.equal(lastFired({ page_visit: created, lead: null }), Date.parse(created));
  assert.equal(lastFired({ page_visit: { odd: 1 } }), undefined);
});
test("paginates and never follows foreign links", async (t) => {
  let page = 0;
  t.mock.method(globalThis, "fetch", async () =>
    Response.json(
      ++page === 1
        ? { results: [{}], nextPageToken: "more" }
        : page === 2
          ? { results: [{}] }
          : { data: [], pagination: { next_url: "https://example.com/" } },
    ),
  );
  assert.equal((await rows("google", "groups")).length, 2);
  await assert.rejects(rows("reddit", "groups"), /pagination/);
});
test("fail on TikTok HTTP 200 API error, redact response", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ code: 40002, message: "SECRET" }),
  );
  await assert.rejects(
    request("tiktok", { path: "/abc" }),
    (e) => String(e).includes("40002") && !String(e).includes("SECRET"),
  );
});
test("real stdio client discovery and previews", async () => {
  const client = new Client({ name: "smoke", version: "1" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["server.ts"],
      env: { REDDIT_ACCOUNT: "123", REDDIT_CURRENCY: "USD" },
    }),
  );
  try {
    assert.equal((await client.listTools()).tools.length, 12);
    const r = await client.callTool({
      name: "create_campaign",
      arguments: { platform: "reddit", name: "Smoke" },
    });
    assert.match(JSON.stringify(r.content), /changeId/);
    const q = await propose(store, {
      platform: "meta",
      action: "create",
      name: "Smoke",
      daily: 2,
    });
    process.env.META_ACCOUNT = "999";
    try {
      await assert.rejects(review(store, q.changeId), /changed/);
    } finally {
      process.env.META_ACCOUNT = "123";
    }
  } finally {
    await client.close();
  }
});
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
test("upload previews omit file bytes and detect replacement", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ads-test-"));
  process.env.MEDIA_DIR = dir;
  try {
    writeFileSync(join(dir, "photo.png"), "secret test bytes");
    const ticket = await propose(store, {
      action: "upload",
      platform: "google",
      filename: "photo.png",
    });
    assert.ok(
      !JSON.stringify(ticket).includes(
        Buffer.from("secret test bytes").toString("base64"),
      ),
    );
    writeFileSync(join(dir, "photo.png"), "changed");
    await assert.rejects(review(store, ticket.changeId), /changed/);
  } finally {
    rmSync(dir, { recursive: true });
    Reflect.deleteProperty(process.env, "MEDIA_DIR");
  }
});
test("review expires", async (t) => {
  const r = await propose(store, {
    action: "create",
    platform: "reddit",
    name: "Test",
  });
  const later = Date.now() + 16 * 60 * 1000;
  t.mock.method(Date, "now", () => later);
  await assert.rejects(review(store, r.changeId), /expired/);
});
test("apply asks for confirmation, submits once and blocks replay", async (t) => {
  const writes: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL, init?: RequestInit) => {
    if (init?.method === "PATCH") writes.push(String(url));
    return Response.json({
      data: [{ id: "1", configured_status: "ACTIVE", name: "Summer sale" }],
    });
  });
  const { changeId, summary } = await propose(store, {
    platform: "reddit",
    action: "pause",
    id: "1",
  });
  assert.equal(
    summary,
    'Pause campaign "Summer sale" in Reddit account 123. It will stop showing ads.',
  );
  assert.ok(!/reviewCode|base64/.test(JSON.stringify(summary)));
  assert.equal(
    (await apply(store, changeId, async () => false)).applied,
    false,
  );
  assert.equal(writes.length, 0);
  const done = await apply(store, changeId, async () => true);
  assert.equal(done.applied, true);
  assert.equal(writes.length, 1);
  await assert.rejects(
    apply(store, changeId, async () => true),
    /No pending change/,
  );
  assert.equal(writes.length, 1);
});
import { seal, unseal, signToken, readToken } from "./seal.ts";
import { withSettings, setting } from "./context.ts";
import { account } from "./api.ts";
test("stored tokens only decrypt for the row they were sealed for", async () => {
  const key = Buffer.alloc(32, 7).toString("base64");
  const sealed = await seal(key, { refresh: "refresh-token-1" }, "alice:google");
  assert.ok(!sealed.includes("refresh-token-1"));
  assert.deepEqual(await unseal(key, sealed, "alice:google"), {
    refresh: "refresh-token-1",
  });
  await assert.rejects(unseal(key, sealed, "bob:google"));
  await assert.rejects(
    unseal(Buffer.alloc(32, 8).toString("base64"), sealed, "alice:google"),
  );
});
test("sign-in tokens reject tampering and the wrong secret", async () => {
  const secret = "s".repeat(40);
  const t = await signToken(secret, { sub: "u1", active: true });
  assert.deepEqual(await readToken(secret, t), { sub: "u1", active: true });
  const forged =
    Buffer.from(JSON.stringify({ sub: "admin", active: true })).toString(
      "base64url",
    ) +
    "." +
    t.split(".")[1];
  assert.equal(await readToken(secret, forged), undefined);
  assert.equal(await readToken("x".repeat(40), t), undefined);
});
test("per-user settings never fall back to server settings", () => {
  process.env.TIKTOK_ACCOUNT = "999";
  try {
    withSettings(
      {
        values: { GOOGLE_ACCOUNT: "111" },
        missing: (k) => "not connected: " + k,
      },
      () => {
        assert.equal(account("google"), "111");
        assert.equal(setting("TIKTOK_ACCOUNT"), undefined);
        assert.throws(() => account("tiktok"), /not connected: TIKTOK_ACCOUNT/);
      },
    );
  } finally {
    process.env.TIKTOK_ACCOUNT = "123";
  }
});
test("X refresh: shared across Workers, outages keep the connection", async (t) => {
  const { DatabaseSync } = await import("node:sqlite");

  // Two copies of the module stand in for two Workers with separate memory.
  const copies = ["./web.ts?a", "./web.ts?b"];
  const [a, b]: (typeof import("./web.ts"))[] = await Promise.all(
    copies.map((path) => import(path)),
  );
  const key = Buffer.alloc(32, 7).toString("base64");
  const unhandled: unknown[] = [];
  const note = (e: unknown) => unhandled.push(e);
  process.on("unhandledRejection", note);
  t.after(() => process.off("unhandledRejection", note));

  let valid = "rt0",
    count = 0,
    calls = 0,
    status = 200;
  t.mock.method(globalThis, "fetch", async (_: unknown, init?: RequestInit) => {
    calls++;
    const sent = new URLSearchParams(String(init?.body)).get("refresh_token");
    await new Promise((done) => setTimeout(done, 20));
    if (status !== 200) return Response.json({}, { status });
    if (sent !== valid) return Response.json({}, { status: 400 });
    valid = "rt" + ++count;
    return Response.json({
      access_token: "at" + count,
      refresh_token: valid,
      expires_in: 7200,
    });
  });
  async function setup(tokenExpiresAt = 1, saveDelay = 0) {
    [valid, count, calls, status] = ["rt0", 0, 0, 200];
    const db = new DatabaseSync(":memory:");
    for (const f of ["0001_connections", "0002_linkedin", "0003_x"])
      db.exec(readFileSync("migrations/" + f + ".sql", "utf8"));
    db.exec("INSERT INTO users (id, created_at) VALUES ('u1', 1)");
    const secret = { token: "at0", refresh: "rt0", tokenExpiresAt: String(tokenExpiresAt) };
    const account = { id: "acc1", name: "n", currency: "USD" };
    db.prepare("INSERT INTO connections VALUES ('u1', 'x', 'acc1', 'n', 'USD', ?, NULL, 1)")
      .run(await seal(key, { secret, account }, "u1:x"));
    const env = {
      TOKEN_ENCRYPTION_KEY: key,
      PUBLIC_URL: "https://h.test",
      X_CLIENT_ID: "c",
      X_CLIENT_SECRET: "s",
      DB: {
        prepare: (q: string) => ({
          bind: (...v: any[]) => ({
            all: async () => ({ results: db.prepare(q).all(...v) }),
            first: async () => db.prepare(q).get(...v) ?? null,
            run: async () => {
              await new Promise((done) => setTimeout(done, saveDelay));
              return db.prepare(q).run(...v);
            },
          }),
        }),
      },
    };
    const row = () => db.prepare("SELECT secret, expires_at FROM connections").get()!;
    return { env: env as any, db, row };
  }
  const token = (s: { values: Record<string, unknown> }) => s.values.X_TOKEN;

  // Same Worker: one refresh. Two Workers: the loser picks up the saved token,
  // even if the winner is slow to save it.
  let { env, row, db } = await setup();
  let got = await Promise.all([a.userSettings(env, "u1"), a.userSettings(env, "u1")]);
  assert.deepEqual([...got.map(token), calls], ["at1", "at1", 1]);
  ({ env, row } = await setup(1, 400));
  got = await Promise.all([a.userSettings(env, "u1"), b.userSettings(env, "u1")]);
  assert.deepEqual([...got.map(token), calls], ["at1", "at1", 2]);
  assert.equal(row().expires_at, null);

  // Outage: not reported as expired, and works again afterwards.
  ({ env, row } = await setup());
  status = 503;
  let s = await a.userSettings(env, "u1");
  assert.match(s.missing!("X_TOKEN"), /try again shortly/);
  assert.equal(row().expires_at, null);
  status = 200;
  assert.equal(token(await a.userSettings(env, "u1")), "at1");

  // Outage while the old token still has a few minutes left: keep using it.
  ({ env } = await setup(Date.now() + 120000));
  status = 503;
  assert.equal(token(await a.userSettings(env, "u1")), "at0");

  // Really refused: ask to reconnect, and don't ask X again.
  ({ env, row } = await setup());
  valid = "revoked";
  s = await a.userSettings(env, "u1");
  assert.match(s.missing!("X_TOKEN"), /expired. Reconnect/);
  assert.equal(row().expires_at, 1);
  await a.userSettings(env, "u1");
  assert.equal(calls, 1);

  // Reconnected during a refresh: the new connection isn't overwritten.
  ({ env, row, db } = await setup());
  const pending = a.userSettings(env, "u1");
  await new Promise((done) => setTimeout(done, 10));
  db.exec("UPDATE connections SET secret = 'reconnected'");
  await pending;
  assert.equal(row().secret, "reconnected");

  await new Promise((done) => setTimeout(done, 10));
  assert.deepEqual(unhandled, []);
});
