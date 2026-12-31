// Read-only audit of a Reddit ads setup. Code checks the facts (pixel,
// locations, ad groups, headline length); judging tone and images is left to
// the assistant, with the guide in `review`.
import { find, request, rows, type Row } from "./api.ts";

// Where a rule comes from:
// reddit = Reddit's own help pages, study = Reddit's ad studies (US ads, so
// a starting point for tests), harkall = our own advice.
type Basis = "reddit" | "study" | "harkall";
type Status = "problem" | "warning" | "idea" | "ok" | "unknown";
export type Finding = {
  check: string;
  status: Status;
  found: string;
  advice?: string;
  basis: Basis;
};
export type Ad = {
  id: string;
  adGroup: string;
  name?: string;
  status?: string;
  rejection?: string;
  created?: string;
  headline?: string;
  type?: string;
  button?: string;
  destination?: string;
  media?: string;
};
export type Setup = {
  campaign: Row;
  groups: Row[];
  ads: Ad[];
  // Time of the pixel's latest event; null = never; undefined = couldn't tell.
  pixelFired?: number | null;
  countries?: { country: string; spend: number; clicks: number }[];
  now: number;
};

const DAY = 86400000;
const MAX_ADS = 50;
const live = (r: Row) =>
  !["ARCHIVED", "DELETED"].includes(String(r.configured_status));
const has = (v: unknown) => Array.isArray(v) && v.length > 0;
const count = (n: number, one: string, many = one + "s") =>
  n + " " + (n === 1 ? one : many);
const names = (list: Row[]) =>
  list.map((g) => JSON.stringify(g.name ?? g.id)).join(", ");
// Same headline apart from case and spacing counts once.
const same = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();

export function checkReddit(s: Setup): Finding[] {
  const out: Finding[] = [];
  const add = (
    check: string,
    basis: Basis,
    status: Status,
    found: string,
    advice?: string,
  ) => out.push({ check, status, found, ...(advice ? { advice } : {}), basis });
  const { campaign, groups, ads, now } = s;
  const t = (g: Row): Row => g.targeting ?? {};

  // Pixel
  const pixel =
    campaign.conversion_pixel_id ||
    groups.find((g) => g.conversion_pixel_id)?.conversion_pixel_id;
  if (!pixel)
    add(
      "pixel",
      "reddit",
      "problem",
      "No Reddit Pixel is linked to this campaign.",
      "Install the Reddit Pixel on the website and link it, so Reddit can measure what people do after the click.",
    );
  else if (s.pixelFired === null)
    add(
      "pixel",
      "reddit",
      "problem",
      "A pixel is linked, but Reddit has no record of any event from it.",
      "Install the Reddit Pixel on the website (or check why it isn't loading, such as a cookie banner), then track the action you care about, such as sign-ups. If you send events from your server instead, check them in Events Manager.",
    );
  else if (s.pixelFired === undefined)
    add(
      "pixel",
      "harkall",
      "unknown",
      "A pixel is linked, but its latest activity couldn't be read. Check Events Manager in Reddit Ads.",
    );
  else if (now - s.pixelFired > 7 * DAY)
    add(
      "pixel",
      "harkall",
      "warning",
      "The pixel's last event was " +
        count(Math.floor((now - s.pixelFired) / DAY), "day") +
        " ago.",
      "Check that the pixel is still on the website.",
    );
  else
    add(
      "pixel",
      "harkall",
      "ok",
      "The pixel sent an event in the last 7 days.",
    );

  if (!groups.length) {
    add(
      "ad_groups",
      "harkall",
      "problem",
      "The campaign has no ad groups, so it can't show ads.",
    );
    return out;
  }

  // Locations
  const worldwide = groups.filter((g) => !has(t(g).geolocations));
  if (worldwide.length) {
    const spent = (s.countries ?? []).filter((c) => c.spend > 0);
    const top = [...spent].sort((a, b) => b.spend - a.spend).slice(0, 5);
    add(
      "locations",
      "harkall",
      "warning",
      "No location is chosen in " +
        names(worldwide) +
        ", so ads can show worldwide." +
        (top.length
          ? " In the last 30 days this campaign spent money in " +
            count(spent.length, "country", "countries") +
            ", most in " +
            top
              .map((c) => c.country + " (" + c.spend.toFixed(2) + ")")
              .join(", ") +
            "."
          : ""),
      "Choose the countries you can sell to and whose language the ad uses. Keep worldwide only if it's deliberate.",
    );
  } else
    add("locations", "harkall", "ok", "Every ad group has chosen locations.");

  // Reddit Max picks the audience itself, so these don't apply there.
  if (!campaign.is_max) {
    const kinds = (g: Row) =>
      [
        has(t(g).communities) && "communities",
        has(t(g).keywords) && "keywords",
        has(t(g).interests) && "interests",
      ].filter(Boolean) as string[];
    const mixed = groups.filter((g) => kinds(g).length > 1);
    if (mixed.length)
      add(
        "ad_groups",
        "reddit",
        "warning",
        "Different kinds of targeting share an ad group: " +
          mixed
            .map(
              (g) =>
                JSON.stringify(g.name ?? g.id) +
                " (" +
                kinds(g).join(" + ") +
                ")",
            )
            .join(", ") +
          ".",
        "Give each kind of targeting its own ad group, so you can see which one works.",
      );
    else if (groups.length === 1)
      add(
        "ad_groups",
        "harkall",
        "warning",
        "There is one ad group, so there's no other audience to compare it with.",
        "Test a second audience in its own ad group, for example keywords next to communities. With a small budget, two is enough.",
      );
    else
      add(
        "ad_groups",
        "reddit",
        "ok",
        count(groups.length, "ad group") + ", each with one kind of targeting.",
      );

    const open = groups.filter(
      (g) => !kinds(g).length && !has(t(g).custom_audience_ids),
    );
    if (open.length)
      add(
        "audience",
        "harkall",
        "warning",
        "No communities, keywords, interests or custom audiences in " +
          names(open) +
          ".",
        "Choose an audience, unless you mean to reach everyone.",
      );
    const few = groups.filter(
      (g) => has(t(g).communities) && t(g).communities.length < 15,
    );
    if (few.length)
      add(
        "communities",
        "reddit",
        "warning",
        few
          .map(
            (g) =>
              JSON.stringify(g.name ?? g.id) +
              " targets " +
              count(t(g).communities.length, "community", "communities"),
          )
          .join("; ") + ".",
        "Reddit suggests at least 15 communities per ad group. Add related ones that fit the product.",
      );
    if (!groups.some((g) => has(t(g).keywords)))
      add(
        "keywords",
        "harkall",
        "idea",
        "No ad group uses keywords.",
        "Test an ad group with keywords people use when they have the problem you solve. Reddit doesn't require keywords.",
      );
    else add("keywords", "harkall", "ok", "Keywords are in use.");
    if (!groups.some((g) => has(t(g).interests)))
      add(
        "interests",
        "reddit",
        "idea",
        "No ad group uses interests.",
        "Reddit suggests starting with interests to reach more people. Test them in their own ad group.",
      );
    const closed = groups.filter((g) => t(g).expand_targeting === false);
    if (closed.length)
      add(
        "automated_targeting",
        "reddit",
        "idea",
        "Automated targeting is off in " + names(closed) + ".",
        "Reddit recommends turning it on to reach similar people. Set locations first, and leave it off where you want a clean audience test.",
      );
  }

  const onePlace = groups.filter(
    (g) =>
      has(t(g).locations) &&
      !(
        t(g).locations.includes("FEED") &&
        t(g).locations.includes("COMMENTS_PAGE")
      ),
  );
  if (onePlace.length)
    add(
      "placements",
      "reddit",
      "idea",
      "Ads show in only one placement in " + names(onePlace) + ".",
      "Reddit recommends automatic placements, and using feed and conversations together for keyword targeting.",
    );

  const ended = groups.filter((g) => Date.parse(g.end_time) < now);
  if (ended.length)
    add(
      "schedule",
      "harkall",
      "warning",
      "The end date has passed for " + names(ended) + ".",
      "They won't show ads again until you set a new end date in Reddit Ads Manager.",
    );

  // Ads
  if (!ads.length) {
    add("ads", "harkall", "problem", "The campaign has no ads.");
    return out;
  }
  const rejected = ads.filter((a) => a.rejection);
  if (rejected.length)
    add(
      "rejected_ads",
      "harkall",
      "problem",
      "Reddit rejected " +
        rejected
          .map((a) => JSON.stringify(a.name ?? a.id) + ": " + a.rejection)
          .join("; ") +
        ".",
      "Fix the ad or appeal in Reddit Ads Manager.",
    );
  const written = ads.filter((a) => a.headline);
  if (written.length < ads.length)
    add(
      "headlines_read",
      "harkall",
      "unknown",
      "Couldn't read the headline of " +
        count(ads.length - written.length, "ad") +
        ".",
    );
  if (written.length) {
    const long = written.filter((a) => [...a.headline!].length >= 150);
    if (long.length)
      add(
        "headline_length",
        "study",
        "warning",
        long
          .map(
            (a) =>
              JSON.stringify(a.name ?? a.id) +
              " has " +
              [...a.headline!].length +
              " characters",
          )
          .join("; ") + ".",
        "Keep headlines under 150 characters, and test one under 50.",
      );
    else
      add(
        "headline_length",
        "study",
        "ok",
        "All headlines are under 150 characters.",
      );
    const inComments = new Set(
      groups
        .filter((g) => t(g).locations?.includes("COMMENTS_PAGE"))
        .map((g) => g.id),
    );
    const cut = written.filter(
      (a) =>
        inComments.has(a.adGroup) &&
        [...a.headline!].length >= 100 &&
        !long.includes(a),
    );
    if (cut.length)
      add(
        "conversation_headlines",
        "study",
        "idea",
        count(cut.length, "headline") +
          " may be cut off in conversations (100 characters or more).",
        "Use a headline under 100 characters for conversation placements.",
      );
  }
  if (ads.length === 1)
    add(
      "ad_variety",
      "harkall",
      "warning",
      "There is only one ad, so there's nothing to compare.",
      "Add two or three ads to the ad group. Change one thing at a time, starting with the headline.",
    );
  else if (written.length === ads.length) {
    const unique = new Set(written.map((a) => same(a.headline!))).size,
      goal = Math.ceil(ads.length / 3);
    add(
      "ad_variety",
      "study",
      unique < goal ? "warning" : "ok",
      count(unique, "different headline") +
        " across " +
        count(ads.length, "ad") +
        ".",
      unique < goal
        ? "Write at least " + goal + " different headlines."
        : undefined,
    );
  }
  const types = new Set(ads.map((a) => a.type).filter(Boolean));
  if (types.size === 1)
    add(
      "formats",
      "study",
      "idea",
      "Every ad is the same format (" + [...types][0]!.toLowerCase() + ").",
      "Mix formats, for example an image and a video under 10 seconds.",
    );
  const old = ads.filter(
    (a) =>
      a.status === "ACTIVE" && now - Date.parse(a.created ?? "") > 28 * DAY,
  );
  if (old.length)
    add(
      "freshness",
      "study",
      "idea",
      count(old.length, "active ad") + " older than 4 weeks.",
      "Review ads for a refresh every 3–4 weeks.",
    );
  return out;
}

const HELP = "https://business.reddithelp.com/articles/Knowledge/";
const sources: Record<Basis, string | string[]> = {
  reddit: [
    HELP + "Overview-Reddit-Ads-Audience-and-Targeting",
    HELP + "reddit-audiences",
    HELP + "Set-up-a-Reddit-Ads-Campaign",
  ],
  study:
    "Reddit's headline study (Q4 2024) and 2026 creative best practices. Mostly US ads in English: averages to test, not guarantees.",
  harkall: "Harkall's own advice, not a Reddit rule.",
};

// What code can't judge. The assistant applies this to each ad.
const review = [
  "Suggest at most three changes per headline: Reddit's study saw results drop when headlines used six or more of these at once.",
  "Does the headline make sense without the image, name the brand and speak to the reader (you, your)?",
  "Does it give one clear next step that matches the landing page? Opening with a question can help.",
  "Is every price, number or claim true? Never invent claims, urgency or testimonials.",
  "Does it sound natural, without all-caps, emoji, forced slang or a brand posing as a customer?",
  "Images: product in use, little or no added text, logo top left or bottom right. 4:5 for the mobile feed; 4:3 with no text or logo for conversations.",
  "Videos: under 10 seconds, clear when muted, logo in the first or last 3 seconds.",
  "When proposing tests, change one thing at a time and name the measure of success. If the pixel isn't working, say that only clicks can be measured.",
];

// The newest event time in Reddit's last_fired_at reply.
export function lastFired(data: Row): number | null | undefined {
  const values = Object.values(data).filter(
    (v) => v !== null && !(typeof v === "object" && !Object.keys(v).length),
  );
  if (!values.length) return null;
  const times = values
    .filter((v) => typeof v === "string")
    .map((v) => Date.parse(v))
    .filter(Number.isFinite);
  return times.length ? Math.max(...times) : undefined;
}

const quiet = async <T>(run: () => Promise<T>) => {
  try {
    return await run();
  } catch {
    return undefined;
  }
};

export async function auditReddit(key: string) {
  await find("reddit", key);
  const now = Date.now(),
    day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const mine = (r: Row) => String(r.campaign_id ?? r.id) === key;
  const [campaigns, allGroups, allAds, spend] = await Promise.all([
    rows("reddit", "campaigns"),
    rows("reddit", "groups"),
    rows("reddit", "ads"),
    quiet(() =>
      rows("reddit", "countries", {
        start: day(now - 29 * DAY),
        end: day(now),
      }),
    ),
  ]);
  const campaign = campaigns.find(mine)!;
  const groups = allGroups.filter((g) => mine(g) && live(g));
  const groupIds = new Set(groups.map((g) => g.id));
  const found = allAds.filter(
    (a) => mine(a) && live(a) && groupIds.has(a.ad_group_id),
  );
  const pixel =
    campaign.conversion_pixel_id ||
    groups.find((g) => g.conversion_pixel_id)?.conversion_pixel_id;
  const pixelFired = pixel
    ? await quiet(async () =>
        lastFired(
          (
            await request("reddit", {
              path: "/pixels/" + encodeURIComponent(pixel) + "/last_fired_at",
            })
          ).data,
        ),
      )
    : undefined;
  // The headline, button and image are on the ad's post.
  const ads: Ad[] = [];
  for (let i = 0; i < Math.min(found.length, MAX_ADS); i += 10)
    ads.push(
      ...(await Promise.all(
        found.slice(i, Math.min(i + 10, MAX_ADS)).map(async (a) => {
          const post: Row | undefined = a.post_id
            ? await quiet(
                async () =>
                  (
                    await request("reddit", {
                      path: "/posts/" + encodeURIComponent(a.post_id),
                    })
                  ).data,
              )
            : undefined;
          const first = post?.content?.[0];
          return {
            id: String(a.id),
            adGroup: String(a.ad_group_id),
            name: a.name,
            status: a.configured_status,
            rejection: a.rejection_reason ?? undefined,
            created: a.created_at,
            headline: post?.headline || undefined,
            type: post?.type,
            button: first?.call_to_action ?? undefined,
            destination: a.click_url ?? first?.destination_url ?? undefined,
            media: first?.media_url ?? undefined,
          };
        }),
      )),
    );
  const countries = spend?.filter(mine).map((r) => ({
    country: String(r.country),
    spend: Number(r.spend) / 1e6,
    clicks: Number(r.clicks),
  }));
  const findings = checkReddit({
    campaign,
    groups,
    ads,
    pixelFired,
    countries,
    now,
  });
  const order: Status[] = ["problem", "warning", "idea", "unknown", "ok"];
  findings.sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status));
  return {
    platform: "reddit",
    campaign: {
      id: key,
      name: campaign.name,
      status: campaign.configured_status,
      objective: campaign.objective,
    },
    findings,
    sources,
    ads,
    ...(found.length > ads.length
      ? {
          note:
            "Only the first " +
            ads.length +
            " of " +
            found.length +
            " ads were checked.",
        }
      : {}),
    review,
    notChecked: [
      "Whether the pixel is on every page of the website",
      "Image shape, logo and text (open the media link)",
      "The landing page",
      "Bids and whether the budget is large enough for the test",
    ],
  };
}
