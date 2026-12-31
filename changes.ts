import { z } from "zod";
import {
  account,
  currency,
  required,
  platform,
  id,
  active,
  find,
  groupsOf,
  groupStatus,
  type Row,
  type Platform,
  type RequestPlan,
} from "./api.ts";
import { setting } from "./context.ts";
import { readFileSync, lstatSync } from "node:fs";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
export const name = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[^\x00-\x1f\x7f]+$/);
export const daily = z
  .number()
  .positive()
  .max(1000000)
  .refine(
    (x) => Math.abs(x * 100 - Math.round(x * 100)) < 1e-7 && x >= 0.01,
    "Use at most two decimal places",
  );
export const filename = z
  .string()
  .regex(/^[a-zA-Z0-9_-]{1,80}\.(png|jpg|jpeg|mp4)$/);
export const change = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("reddit_image"),
      platform: z.literal("reddit"),
      name,
      url: z.string().url().startsWith("https://").max(1500),
    })
    .strict(),
  z
    .object({
      action: z.literal("create"),
      platform,
      name,
      daily: daily.optional(),
    })
    .strict(),
  z.object({ action: z.literal("rename"), platform, id, name }).strict(),
  z.object({ action: z.literal("pause"), platform, id }).strict(),
  z.object({ action: z.literal("enable"), platform, id }).strict(),
  z.object({ action: z.literal("budget"), platform, id, daily }).strict(),
  z.object({ action: z.literal("upload"), platform, filename }).strict(),
]);
export type Change = z.infer<typeof change>;
const post = (path: string, body: Row): RequestPlan => ({
  method: "POST",
  path,
  body,
});
function media(x: Extract<Change, { action: "upload" }>) {
  const p = x.platform;
  if (p === "linkedin")
    throw Error("Add LinkedIn ads and images in Campaign Manager.");
  if (p === "x") throw Error("Add X ads and media in X Ads Manager.");
  const a = account(p),
    file = x.filename;
  const path = resolve(required("MEDIA_DIR"), file);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 20 * 1024 * 1024 || !stat.size)
    throw Error("Use a regular file up to 20 MiB");
  const data = readFileSync(path),
    base = data.toString("base64");
  const sha256 = createHash("sha256").update(data).digest("hex");
  let plan: RequestPlan;
  if (p === "tiktok") {
    if (!file.endsWith(".mp4")) throw Error("TikTok needs MP4");
    const form = new FormData();
    form.set("advertiser_id", a);
    form.set("upload_type", "UPLOAD_BY_FILE");
    form.set("file_name", file);
    form.set("video_signature", createHash("md5").update(data).digest("hex"));
    form.set(
      "video_file",
      new Blob([new Uint8Array(data)], { type: "video/mp4" }),
      file,
    );
    plan = { method: "POST", path: "/file/video/ad/upload/", form };
  } else {
    if (file.endsWith(".mp4")) throw Error("Image required");
    if (p === "google")
      plan = post("/assets:mutate", {
        operations: [
          { create: { type: "IMAGE", name: file, imageAsset: { data: base } } },
        ],
      });
    else if (p === "meta") {
      const form = new FormData();
      form.set(
        "filename",
        new Blob([new Uint8Array(data)], {
          type: file.endsWith("png") ? "image/png" : "image/jpeg",
        }),
        file,
      );
      plan = { method: "POST", path: "/act_" + a + "/adimages", form };
    } else throw Error("Use Reddit profile URL upload");
  }
  return { plan, summary: { file, sha256, bytes: stat.size } };
}
const ON: Record<Platform, string> = {
  google: "ENABLED",
  meta: "ACTIVE",
  reddit: "ACTIVE",
  tiktok: "ENABLE",
  linkedin: "ACTIVE",
  x: "ACTIVE",
};
// The daily budget, in the account's currency, on a campaign or ad group as
// the platform returns it. Undefined if it has none, or a lifetime one.
function dailyAmount(p: Platform, b: Row): number | undefined {
  const n =
    p === "google"
      ? Number(b.amountMicros) / 1e6
      : p === "meta"
        ? Number(b.dailyMinor ?? b.daily_budget) / 100
        : p === "linkedin"
          ? Number(b.daily?.amount)
          : p === "x"
            ? Number(b.dailyMicros ?? b.daily_budget_amount_local_micro) / 1e6
            : p === "reddit"
              ? (b.goal ?? b.goal_type) === "DAILY_SPEND"
                ? Number(b.micros ?? b.goal_value) / 1e6
                : NaN
              : (b.mode ?? b.budget_mode) === "BUDGET_MODE_DAY"
                ? Number(b.amount ?? b.budget)
                : NaN;
  return n > 0 ? n : undefined;
}
// The most a campaign can spend a day once it's on: its own budget, or else
// the budgets of the ad groups that would start with it.
async function dailyTotal(p: Platform, c: Row): Promise<number> {
  const own = dailyAmount(p, c.budget ?? {});
  if (own) return own;
  const unknown =
    "Harkall can't tell this campaign's daily budget, so it won't turn it on. Turn it on in the platform's ads manager.";
  // A lifetime budget on the campaign, or no ad group budgets to read.
  if (
    p === "google" ||
    p === "linkedin" ||
    Number(c.budget?.lifetimeMinor) > 0 ||
    Number(c.budget?.totalMicros) > 0 ||
    (p === "tiktok" && Number(c.budget?.amount) > 0)
  )
    throw Error(unknown);
  const on = (await groupsOf(p, c.id)).filter((g) => active(groupStatus(g)));
  if (!on.length)
    throw Error(
      "This campaign has no ad groups turned on, so it wouldn't show ads. Turn one on in the platform's ads manager first.",
    );
  const amounts = on.map((g) => dailyAmount(p, g));
  if (amounts.some((n) => n === undefined)) throw Error(unknown);
  return Math.round(amounts.reduce((s: number, n) => s + n!, 0) * 100) / 100;
}
function checkPaused(p: Platform, status: unknown) {
  if (active(status)) throw Error("This campaign is already on.");
  if (p === "x" && status === "DRAFT")
    throw Error(
      "This X campaign is a draft. Add an audience and an ad, and launch it in X Ads Manager.",
    );
  if (status !== "PAUSED" && status !== "DISABLE")
    throw Error(
      "Only a paused campaign can be turned on. This one is " + status + ".",
    );
}
export function build(x: Change, c?: Row): RequestPlan {
  const p = x.platform,
    a = account(p);
  if (x.action === "reddit_image")
    return post(
      "/profiles/" +
        z
          .string()
          .regex(/^[a-zA-Z0-9_-]+$/)
          .parse(required("REDDIT_PROFILE")) +
        "/creative_assets/uploads",
      {
        data: [
          { type: "IMAGE", name: x.name, media: { type: "URL", url: x.url } },
        ],
      },
    );
  if (x.action === "upload") return media(x).plan;
  const create = x.action === "create",
    key = create ? "" : x.id;
  const enable = x.action === "enable";
  if (enable) {
    checkPaused(p, c?.status);
    if (!(c?.dailyTotal > 0)) throw Error("Daily budget unknown");
  }
  // Turning a campaign on spends its budget, so the same limit applies.
  const amount = enable ? c!.dailyTotal : "daily" in x ? x.daily : undefined;
  if (create && p === "linkedin")
    throw Error(
      "Create LinkedIn campaigns in Campaign Manager: they need a campaign group, targeting and bidding. Harkall can then rename, pause and change budgets.",
    );
  if (create && p === "reddit" && amount !== undefined)
    throw Error(
      "Omit daily for Reddit. Set the budget on the ad group in Ads Manager.",
    );
  if (create && p !== "reddit" && !amount) throw Error("Daily budget required");
  if (amount !== undefined) {
    if (
      currency(p) !== "USD" ||
      amount > daily.parse(Number(required("MAX_DAILY_USD")))
    )
      throw Error(
        enable && currency(p) === "USD"
          ? "This campaign's budget is $" +
              amount +
              " a day, over your daily budget limit of $" +
              required("MAX_DAILY_USD") +
              " (MAX_DAILY_USD). Lower its budget or raise the limit first."
          : "Only USD within MAX_DAILY_USD is supported",
      );
    if (c?.currency && c.currency !== "USD")
      throw Error("Account currency mismatch");
  }
  const cents = Math.round((amount ?? 0) * 100),
    micro = cents * 10000;
  const pause = x.action === "pause",
    // Pausing and turning on only differ in the status sent.
    status = enable ? ON[p] : pause ? (p === "tiktok" ? "DISABLE" : "PAUSED") : undefined,
    budget = x.action === "budget",
    label = "name" in x ? x.name : undefined;
  switch (p) {
    case "google": {
      const prefix = "customers/" + a + "/",
        resourceName = prefix + "campaigns/" + key;
      if (create) {
        const shared = prefix + "campaignBudgets/-1";
        return post("/googleAds:mutate", {
          mutateOperations: [
            {
              campaignBudgetOperation: {
                create: {
                  resourceName: shared,
                  name: label + " " + Date.now(),
                  amountMicros: String(micro),
                  explicitlyShared: false,
                  deliveryMethod: "STANDARD",
                },
              },
            },
            {
              campaignOperation: {
                create: {
                  name: label,
                  status: "PAUSED",
                  advertisingChannelType: "SEARCH",
                  manualCpc: {},
                  campaignBudget: shared,
                  containsEuPoliticalAdvertising:
                    "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING",
                  networkSettings: {
                    targetGoogleSearch: true,
                    targetSearchNetwork: false,
                    targetContentNetwork: false,
                    targetPartnerSearchNetwork: false,
                  },
                },
              },
            },
          ],
        });
      }
      if (budget) {
        if (
          c?.budget?.explicitlyShared !== false ||
          Number(c.budget.referenceCount) !== 1 ||
          !c.resource?.startsWith(prefix + "campaignBudgets/")
        )
          throw Error("Need a verified private Google campaign budget");
        return post("/campaignBudgets:mutate", {
          operations: [
            {
              update: { resourceName: c.resource, amountMicros: String(micro) },
              updateMask: "amountMicros",
            },
          ],
        });
      }
      return post("/campaigns:mutate", {
        operations: [
          {
            update: {
              resourceName,
              ...(status ? { status } : { name: label }),
            },
            updateMask: status ? "status" : "name",
          },
        ],
      });
    }
    case "meta":
      if (budget && !(Number(c?.budget?.dailyMinor) > 0))
        throw Error("Requires an existing campaign daily budget");
      return post(
        create ? "/act_" + a + "/campaigns" : "/" + key,
        create
          ? {
              name: label,
              objective: "OUTCOME_TRAFFIC",
              status: "PAUSED",
              special_ad_categories: [],
              daily_budget: cents,
              bid_strategy: "LOWEST_COST_WITHOUT_CAP",
            }
          : status
            ? { status }
            : budget
              ? { daily_budget: cents }
              : { name: label },
      );
    case "reddit":
      if (budget && c?.budget?.goal !== "DAILY_SPEND")
        throw Error("Requires Reddit campaign DAILY_SPEND");
      return {
        method: create ? "POST" : "PATCH",
        path: create ? "/ad_accounts/" + a + "/campaigns" : "/campaigns/" + key,
        body: {
          data: create
            ? { name: label, objective: "CLICKS", configured_status: "PAUSED" }
            : status
              ? { configured_status: status }
              : budget
                ? { goal_value: micro }
                : { name: label },
        },
      };
    case "linkedin":
      if (budget && !c?.budget?.daily)
        throw Error("Requires an existing LinkedIn campaign daily budget");
      return {
        method: "POST",
        path: "/adAccounts/" + a + "/adCampaigns/" + key,
        headers: { "X-RestLi-Method": "PARTIAL_UPDATE" },
        body: {
          patch: {
            $set: status
              ? { status }
              : budget
                ? {
                    dailyBudget: {
                      amount: (cents / 100).toFixed(2),
                      currencyCode: "USD",
                    },
                  }
                : { name: label },
          },
        },
      };
    case "tiktok":
      if (budget && c?.budget?.mode !== "BUDGET_MODE_DAY")
        throw Error("Requires TikTok daily budget");
      return post(
        status
          ? "/campaign/status/update/"
          : create
            ? "/campaign/create/"
            : "/campaign/update/",
        {
          advertiser_id: a,
          ...(status
            ? { campaign_ids: [key], operation_status: status }
            : create
              ? {
                  campaign_name: label,
                  objective_type: "TRAFFIC",
                  operation_status: "DISABLE",
                  budget_mode: "BUDGET_MODE_DAY",
                  budget: amount,
                }
              : {
                  campaign_id: key,
                  ...(budget ? { budget: amount } : { campaign_name: label }),
                }),
        },
      );
    case "x": {
      const adGroup = (campaign: unknown, name: unknown): RequestPlan => ({
        path: "",
        tool: "create_line_item",
        query: {
          account_id: a,
          campaign_id: id.parse(campaign),
          name,
          objective: "WEBSITE_CLICKS",
          product_type: "PROMOTED_TWEETS",
          placements: "ALL_ON_TWITTER",
          bid_strategy: "AUTO",
          daily_budget_amount_local_micro: micro,
          // X wants a start time even for a draft: tomorrow, in UTC.
          start_time:
            new Date(Date.now() + 86400000).toISOString().slice(0, 10) +
            "T00:00:00Z",
          // No status: this tool only makes drafts, and refuses the field.
        },
      });
      if (create) {
        const funding = setting("X_FUNDING_INSTRUMENT");
        if (!funding)
          throw Error(
            "No active X funding instrument configured. Add a payment method in X Ads Manager and reconnect, or set X_FUNDING_INSTRUMENT.",
          );
        return {
          path: "",
          tool: "create_campaign",
          // Always a draft. X takes budgets on the ad group, not here.
          query: {
            account_id: a,
            funding_instrument_id: id.parse(funding),
            name: label,
          },
          then: (first) => adGroup(first.data?.id, label),
        };
      }
      if (pause && c?.status === "DRAFT")
        throw Error("This X campaign is a draft, so it isn't running.");
      if (budget && c?.adGroups === 0) return adGroup(key, c.name);
      if (budget && !(Number(c?.budget?.dailyMicros) > 0))
        throw Error(
          "This X campaign has no daily budget of its own. Change the budget on its ad group in X Ads Manager.",
        );
      return {
        path: "",
        tool: "update_campaign",
        args: { account_id: a, campaign_id: key },
        query: status
          ? { entity_status: status }
          : budget
            ? { daily_budget_amount_local_micro: micro }
            : { name: label },
      };
    }
  }
}
export async function prepare(input: unknown) {
  const x = change.parse(input),
    p = x.platform;
  const before: Row | undefined = "id" in x ? await find(p, x.id) : undefined;
  // An X draft can be missing the ad group that holds its budget. Setting a
  // budget then adds one.
  if (
    p === "x" &&
    x.action === "budget" &&
    before?.status === "DRAFT" &&
    !before.budget?.dailyMicros
  )
    before.adGroups = (await groupsOf(p, x.id)).length;
  if (x.action === "enable" && before) {
    checkPaused(p, before.status);
    before.dailyTotal = await dailyTotal(p, before);
  }
  const { plan, summary } =
    x.action === "upload"
      ? media(x)
      : { plan: build(x, before), summary: undefined };
  return {
    plan,
    preview: {
      account: account(p),
      currency: currency(p),
      change: x,
      before,
      media: summary,
    },
  };
}
