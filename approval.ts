import { prepare, type Change } from "./changes.ts";
import { isDeepStrictEqual } from "node:util";
import { randomBytes } from "node:crypto";
import { request, type Row } from "./api.ts";
const TTL = 15 * 60 * 1000;
type Preview = Awaited<ReturnType<typeof prepare>>["preview"];
export type Pending = { preview: Preview; expires: number };
// Where previewed changes wait for approval: process memory when run
// locally, Durable Object storage on Cloudflare.
export interface PendingStore {
  get(id: string): Promise<Pending | undefined>;
  set(id: string, entry: Pending): Promise<void>;
  // Resolves true only for the caller that actually removed the entry.
  delete(id: string): Promise<boolean>;
}
export function memoryStore(): PendingStore {
  const map = new Map<string, Pending>();
  return {
    async get(id) {
      return map.get(id);
    },
    async set(id, entry) {
      const now = Date.now();
      for (const [k, v] of map) if (v.expires < now) map.delete(k);
      map.set(id, entry);
    },
    async delete(id) {
      return map.delete(id);
    },
  };
}
const names: Record<Change["platform"], string> = {
  google: "Google Ads",
  meta: "Meta",
  reddit: "Reddit",
  tiktok: "TikTok",
  linkedin: "LinkedIn",
  x: "X (Twitter)",
};
const usd = (x: number) =>
  "$" + x.toLocaleString("en-US", { minimumFractionDigits: 2 }) + " a day";
export function describe(preview: Preview) {
  const x = preview.change,
    where = names[x.platform] + " account " + preview.account;
  const campaign = (c: Row | undefined, key: string) =>
    c?.name ? 'campaign "' + c.name + '"' : "campaign " + key;
  switch (x.action) {
    case "create":
      if (x.platform === "x")
        return (
          'Create a draft campaign "' +
          x.name +
          '" in ' +
          where +
          ", with an ad group for website clicks and a budget of " +
          usd(x.daily ?? 0) +
          ". It won't spend until you add an audience and an ad and launch it in X Ads Manager."
        );
      return (
        'Create a new paused campaign "' +
        x.name +
        '" in ' +
        where +
        (x.daily ? " with a budget of " + usd(x.daily) : "") +
        ". It won't spend until you finish and turn it on in " +
        names[x.platform] +
        "."
      );
    case "rename":
      return (
        "Rename " +
        campaign(preview.before, x.id) +
        ' to "' +
        x.name +
        '" in ' +
        where +
        "."
      );
    case "pause":
      return (
        "Pause " +
        campaign(preview.before, x.id) +
        " in " +
        where +
        ". It will stop showing ads."
      );
    case "enable":
      return (
        "Turn on " +
        campaign(preview.before, x.id) +
        " in " +
        where +
        ". It can start spending right away, with a budget of " +
        usd(preview.before?.dailyTotal) +
        "."
      );
    case "budget":
      if (preview.before?.adGroups === 0)
        return (
          "Add an ad group for website clicks, with a budget of " +
          usd(x.daily) +
          ", to draft " +
          campaign(preview.before, x.id) +
          " in " +
          where +
          ". It won't spend until you add an audience and an ad and launch it in X Ads Manager."
        );
      return (
        "Change the daily budget of " +
        campaign(preview.before, x.id) +
        " in " +
        where +
        " to " +
        usd(x.daily) +
        ". This can change how much you spend."
      );
    case "upload":
      return (
        'Upload "' +
        x.filename +
        '" (' +
        Math.ceil((preview.media?.bytes ?? 0) / 1024) +
        " KB) to " +
        where +
        "."
      );
    case "reddit_image":
      return (
        'Add the image "' + x.name + '" from ' + x.url + " to " + where + "."
      );
  }
}
export async function propose(store: PendingStore, input: unknown) {
  const { preview } = await prepare(input);
  const now = Date.now();
  const changeId = "chg_" + randomBytes(6).toString("hex");
  await store.set(changeId, {
    preview: JSON.parse(JSON.stringify(preview)),
    expires: now + TTL,
  });
  return {
    applied: false,
    summary: describe(preview),
    changeId,
    expiresInMinutes: TTL / 60000,
    preview,
  };
}
export async function review(store: PendingStore, changeId: string) {
  const entry = await store.get(changeId);
  if (!entry) throw Error("No pending change with that ID. Preview again.");
  if (entry.expires < Date.now()) {
    await store.delete(changeId);
    throw Error("This preview expired. Preview again.");
  }
  const current = await prepare(entry.preview.change);
  if (
    !isDeepStrictEqual(
      entry.preview,
      JSON.parse(JSON.stringify(current.preview)),
    )
  )
    throw Error(
      "The account, campaign or file changed since the preview. Preview again.",
    );
  return { ...current, summary: describe(current.preview) };
}
// Re-checks live state, asks for confirmation, then submits exactly once.
export async function apply(
  store: PendingStore,
  changeId: string,
  confirm: (checked: Awaited<ReturnType<typeof review>>) => Promise<boolean>,
) {
  const checked = await review(store, changeId);
  if (!(await confirm(checked)))
    return {
      applied: false,
      summary: checked.summary,
      reason: "Not confirmed",
    };
  const fresh = await review(store, changeId);
  // Remove before sending so a second call can never resend it.
  if (!(await store.delete(changeId)))
    throw Error("This change was already applied.");
  const p = fresh.preview.change.platform,
    { then, ...first } = fresh.plan,
    result = await request(p, first);
  const done = { applied: true, summary: fresh.summary, result };
  if (!then) return done;
  // The first step is live by now, so a failure here isn't a failed change.
  try {
    return { ...done, adGroup: await request(p, then(result)) };
  } catch (e) {
    return {
      ...done,
      warning:
        "Only partly done: the campaign was created, but its ad group and budget were not. Don't create it again: set its budget to add them. Reason: " +
        (e as Error).message,
    };
  }
}
