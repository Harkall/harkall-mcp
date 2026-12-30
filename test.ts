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
});
const d = { start: "2026-01-01", end: "2026-01-02" };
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
    else assert.match(JSON.stringify(draft().body), /PAUSED|DISABLE/);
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
    t.mock.method(globalThis, "fetch", async () =>
      Response.json(
        {
          google: { results: [data.google] },
          meta: { data: [data.meta] },
          reddit: { data: { metrics: [data.reddit] } },
          tiktok: { code: 0, data: { list: [data.tiktok] } },
          linkedin: { elements: [data.linkedin] },
        }[p],
      ),
    );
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
    assert.equal((await client.listTools()).tools.length, 10);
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
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  const sealed = await seal(key, { refresh: "r1" }, "alice:google");
  assert.ok(!sealed.includes("r1"));
  assert.deepEqual(await unseal(key, sealed, "alice:google"), {
    refresh: "r1",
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
