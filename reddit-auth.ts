// One-time Reddit Ads sign-in for the local setup (node server.ts with .env).
// On Cloudflare, people connect Reddit on the Connections page instead.
//
//   node reddit-auth.ts            read-only access (adsread)
//   node reddit-auth.ts --edit     also lets Harkall change campaigns (adsedit)
//
// Needs REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET in .env (from your Reddit Ads
// developer app, whose redirect URI must be http://localhost:8765/callback).
// Opens Reddit's approval page, catches the reply on this machine, and writes
// REDDIT_REFRESH_TOKEN (plus REDDIT_USER_AGENT, and REDDIT_ACCOUNT / REDDIT_CURRENCY
// when it can tell them) into .env. It never prints a secret.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";

const ENV = new URL("./.env", import.meta.url);
const PORT = 8765;
const REDIRECT = `http://localhost:${PORT}/callback`;
const scope = process.argv.includes("--edit") ? "adsread adsedit" : "adsread";

function readEnv(): Map<string, string> {
  const vars = new Map<string, string>();
  for (const line of readFileSync(ENV, "utf8").split("\n")) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m) vars.set(m[1], m[2].trim().replace(/^["']|["']$/g, ""));
  }
  return vars;
}

/** Set KEY=value in .env, replacing its line or adding one; other lines stay as they are. */
function setEnv(key: string, value: string) {
  const text = readFileSync(ENV, "utf8");
  const line = `${key}=${value}`;
  const re = new RegExp(`^${key}=.*$`, "m");
  writeFileSync(ENV, re.test(text) ? text.replace(re, line) : text.replace(/\n?$/, `\n${line}\n`), { mode: 0o600 });
}

const env = readEnv();
const clientId = env.get("REDDIT_CLIENT_ID");
const secret = env.get("REDDIT_CLIENT_SECRET");
if (!clientId || !secret) {
  console.error(
    `Fill REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET in ${ENV.pathname} first, then run this again.`,
  );
  process.exit(1);
}
const userAgent = env.get("REDDIT_USER_AGENT") || "harkall/1.0 (ads reporting)";
if (!env.get("REDDIT_USER_AGENT")) setEnv("REDDIT_USER_AGENT", userAgent);

const state = randomBytes(16).toString("hex");
const authUrl =
  "https://www.reddit.com/api/v1/authorize?" +
  new URLSearchParams({ client_id: clientId, response_type: "code", state, redirect_uri: REDIRECT, duration: "permanent", scope });

const code = await new Promise<string>((resolve, reject) => {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", REDIRECT);
    if (url.pathname !== "/callback") return void res.writeHead(404).end();
    const fail = (why: string) => {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" }).end(`Not connected: ${why}. Close this tab.`);
      server.close();
      reject(Error(why));
    };
    if (url.searchParams.get("state") !== state) return fail("the reply didn't match this sign-in");
    const error = url.searchParams.get("error");
    if (error) return fail(error === "access_denied" ? "you declined on Reddit" : `Reddit said ${error}`);
    const got = url.searchParams.get("code");
    if (!got) return fail("Reddit sent no code");
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" }).end("Reddit is connected. You can close this tab.");
    server.close();
    resolve(got);
  });
  server.listen(PORT, "127.0.0.1", () => {
    console.log(`Opening Reddit to approve ${scope.includes("adsedit") ? "read and edit" : "read-only"} access to your ads…`);
    console.log("If no browser opens, visit:\n" + authUrl);
    execFile("open", [authUrl], () => {});
  });
  setTimeout(() => {
    server.close();
    reject(Error("no reply from Reddit within 5 minutes"));
  }, 5 * 60_000).unref();
});

const tokenRes = await fetch("https://www.reddit.com/api/v1/access_token", {
  method: "POST",
  headers: {
    Authorization: "Basic " + Buffer.from(`${clientId}:${secret}`).toString("base64"),
    "Content-Type": "application/x-www-form-urlencoded",
    "User-Agent": userAgent,
  },
  body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT }),
});
const token = (await tokenRes.json().catch(() => ({}))) as { refresh_token?: string; access_token?: string; error?: string };
if (!tokenRes.ok || !token.refresh_token || !token.access_token) {
  console.error(`Reddit didn't give a refresh token (HTTP ${tokenRes.status}${token.error ? `, ${token.error}` : ""}).`);
  console.error("Check the client ID/secret and that the app's redirect URI is exactly " + REDIRECT);
  process.exit(1);
}
setEnv("REDDIT_REFRESH_TOKEN", token.refresh_token);
console.log("Saved REDDIT_REFRESH_TOKEN to .env.");

// The ad account and its currency, when Reddit lists exactly one (else say which to pick).
if (readEnv().get("REDDIT_ACCOUNT")) {
  console.log("REDDIT_ACCOUNT was already set; left as is.");
} else {
  const api = (path: string) =>
    fetch("https://ads-api.reddit.com/api/v3" + path, {
      headers: { Authorization: `Bearer ${token.access_token}`, "User-Agent": userAgent },
    }).then(async (r) => (r.ok ? ((await r.json()) as { data?: unknown }) : Promise.reject(Error(`HTTP ${r.status} on ${path}`))));
  try {
    const businesses = ((await api("/me/businesses")).data ?? []) as { id: string; name?: string }[];
    const accounts: { id: string; name?: string; currency?: string }[] = [];
    for (const b of businesses) {
      accounts.push(...(((await api(`/businesses/${b.id}/ad_accounts`)).data ?? []) as typeof accounts));
    }
    if (accounts.length === 1) {
      setEnv("REDDIT_ACCOUNT", accounts[0].id);
      if (accounts[0].currency && !readEnv().get("REDDIT_CURRENCY")) setEnv("REDDIT_CURRENCY", accounts[0].currency);
      console.log(`Saved REDDIT_ACCOUNT (${accounts[0].name ?? accounts[0].id})${accounts[0].currency ? ` and REDDIT_CURRENCY (${accounts[0].currency})` : ""}.`);
    } else if (accounts.length > 1) {
      console.log("Several ad accounts; put the right one in REDDIT_ACCOUNT:");
      for (const a of accounts) console.log(`  ${a.id}  ${a.name ?? ""}  ${a.currency ?? ""}`);
    } else {
      console.log("No ad accounts listed; copy the ad account ID from Ads Manager into REDDIT_ACCOUNT.");
    }
  } catch (err) {
    console.log(`Couldn't list ad accounts (${(err as Error).message}); copy the ID from Ads Manager into REDDIT_ACCOUNT.`);
  }
}
const left = ["REDDIT_ACCOUNT", "REDDIT_CURRENCY"].filter((k) => !readEnv().get(k));
console.log(left.length ? `Still to fill in .env: ${left.join(", ")}. Then restart your MCP client.` : "Done. Restart your MCP client to use it.");
