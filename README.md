# Harkall MCP

Open-source MCP server that lets an AI assistant read and manage Google Ads, Meta, TikTok, Reddit, LinkedIn and X (Twitter) ad accounts. It connects directly to each network's API. There's no middleman service or database. Changes are only previewed until you confirm them.

Run it two ways:
- **Self-hosted on Cloudflare:** your own Worker on your own domain. Works with Claude, ChatGPT and any client that supports remote MCP connectors.
- **Locally:** a stdio server on your computer, for Claude Code, Claude Desktop, Codex and similar clients. It reads one ad account per platform from a `.env` file.

This is a developer preview tested against simulated provider responses. It has no production certification.

## Self-host on Cloudflare

Requires Node.js 24, npm and a Cloudflare account with a domain. Each person who signs in connects their own ad platforms on the server's Connections page, so no ad account details go in settings.

1. Install and check:
   ```sh
   npm ci --ignore-scripts
   npm run check
   npm test
   ```
2. In `wrangler.jsonc`, set `routes` and `PUBLIC_URL` to your domain, for example `mcp.example.com` and `https://mcp.example.com`. Delete the KV namespace `id` so Wrangler creates your own.
3. Sign in to Cloudflare with `npx wrangler login`.
4. Create an app on each ad platform you want to offer (see below) and register the redirect URI `https://your-domain/connections/callback/<google|meta|tiktok|reddit|linkedin|x>`.
5. Add the secrets listed in `.dev.vars.example` with `npx wrangler secret put NAME`. At least:
   - `TOKEN_ENCRYPTION_KEY`: 32 random bytes in base64. It encrypts stored ad platform tokens; losing it means everyone reconnects.
   - `OWNER_PASSWORD`: at least 16 characters. It's how you sign in.
   - The app credentials of each platform you offer. Platforms without them are hidden.
6. Deploy and create the database:
   ```sh
   npm run deploy
   npx wrangler d1 migrations apply harkall-mcp --remote
   ```
7. Open `https://your-domain/connections`, sign in and connect your ad platforms. Set a daily budget limit there too; budget changes are refused until you do.
8. In your AI assistant, add a custom connector with the URL `https://your-domain/mcp` and allow it when the consent page opens.

| Platform | App to create | Notes |
|---|---|---|
| Google Ads | OAuth client in a Google Cloud project with the Google Ads API enabled and Explorer access or higher (Google retired developer tokens in 2026) | Explorer access is enough to start. Accounts under a manager account appear as "via" that manager. |
| Meta | Meta app with Facebook Login and the Marketing API | Other people can only connect after Meta's App Review for `ads_management`. Meta tokens last about 60 days; the Connections page asks to reconnect when one expires. |
| TikTok | TikTok for Business developer app | Needs TikTok's approval before others can connect. |
| Reddit | Reddit app ("web app") with Ads API access | Needs Reddit's approval for Ads API access. |
| LinkedIn | LinkedIn developer app, verified by a LinkedIn Page, with the Advertising API product | Set `LINKEDIN_CLIENT_ID` and `LINKEDIN_CLIENT_SECRET`. The Development tier edits at most 5 ad accounts; others need LinkedIn's Standard tier. Tokens last 60 days unless LinkedIn grants refresh tokens. Campaigns are created in Campaign Manager; Harkall reads, renames, pauses and changes daily budgets. |
| X (Twitter) | X developer app enrolled in an Ads Project, configured as a Web App (confidential client) with OAuth 2.0 and Read and write permissions | Set `X_CLIENT_ID` and `X_CLIENT_SECRET`. Uses OAuth 2.0 with PKCE (`ads.read`, `ads.write`, `offline.access`); rotating single-use refresh tokens are saved automatically. Creating draft campaigns uses the account's active funding instrument. |

Upload of local media files (upload_creative for Google, Meta and TikTok) only works in the local setup. Reddit uploads by URL work on both.

To try the Worker locally, copy `.dev.vars.example` to `.dev.vars`, fill it in, run `npx wrangler d1 migrations apply harkall-mcp --local`, then `npm run dev`.

### Sign-in from another site

Instead of the owner password, a server can let people sign in on another site, which is how harkall.com runs the hosted service. Set `IDENTITY_URL`, `IDENTITY_STATUS_URL` and a shared `IDENTITY_SECRET` of at least 32 characters. The other site has to:

1. **Sign people in at `IDENTITY_URL`.** Harkall sends people there with `return_to` and `state` query parameters. After sign-in, send them to `return_to` with the same `state` and a `token` parameter. The token is `<payload>.<signature>`: the payload is base64url JSON `{"sub": "<stable user id, letters, digits, _ or -, up to 64>", "email": "...", "state": "<state>", "active": <true if they may use Harkall>, "exp": <unix seconds, at most 10 minutes ahead>}`, and the signature is base64url HMAC-SHA256 of the payload text with `IDENTITY_SECRET`. Only send people to `return_to` when it starts with this server's `PUBLIC_URL`.
2. **Answer `IDENTITY_STATUS_URL`.** Harkall calls it with `sub`, `ts` (unix seconds) and `sig`, which is base64url HMAC-SHA256 of `status.<sub>.<ts>` with `IDENTITY_SECRET`. Check the signature and that `ts` is within 5 minutes, then reply `{"active": true}` or `{"active": false}`. Harkall checks this when an assistant connects, on account changes and before tool calls, at most every 5 minutes per user.
3. **Optional: show the Connections page yourself.** Set `CONNECTIONS_URL` to that page; this server then sends people there instead of showing its own. Your page reads and changes a user's connections with `POST /api/connections`, body `{"sub": "...", "ts": <unix seconds>, "action": "list" | "disconnect" | "limit", "platform": "google" | "meta" | "tiktok" | "reddit" | "linkedin" | "x", "max": <USD or null>}` and header `X-Harkall-Signature`: base64url HMAC-SHA256 of the body with `IDENTITY_SECRET` (`ts` within 5 minutes). It answers `{"platforms": [...], "maxDailyUsd": ...}`. To connect a platform, send the person to `/connections/go?platform=<p>&sub=<sub>&ts=<ts>&sig=<HMAC of connect.<sub>.<p>.<ts>>`; they come back to `CONNECTIONS_URL?connected=<p>`. Ad platform tokens never leave this server.

## Run locally

From this directory on macOS or Linux, run

```sh
npm ci --ignore-scripts
npm run check
npm test
cp .env.example .env
chmod 600 .env
```

For a network-free preview after installing dependencies, set REDDIT_ACCOUNT=123 and REDDIT_CURRENCY=USD in .env. No token is needed to preview a draft. Use the following entry in a local stdio MCP client, substituting absolute paths. Use the absolute Node path from `which node` if needed.

```json
{
  "mcpServers": {
    "harkall": {
      "command": "node",
      "args": ["--env-file=/absolute/path/harkall-mcp/.env", "/absolute/path/harkall-mcp/server.ts"]
    }
  }
}
```

For Codex, the equivalent config.toml entry is

```toml
[mcp_servers.harkall]
command = "node"
args = ["--env-file=/absolute/path/harkall-mcp/.env", "/absolute/path/harkall-mcp/server.ts"]
```

Restart your client. Ask it to preview a Reddit campaign named "Harkall test" without a budget. A plain-language summary of the change means the preview worked. Say no when asked to apply it. Replace dummy settings with real credentials before testing reads. Running the server alone waits for MCP input on stdin.

## Connect an account (local setup)

Start with read-only access where available. Fill only the providers you need. Never paste credentials into chat. Locally, use a private machine and keep .env out of any shared folder. Shell environment values override the file. On Cloudflare, store them as secrets. Each ACCOUNT is an advertiser account ID and CURRENCY is its actual three-letter uppercase billing currency. Verify these manually, especially for TikTok and Reddit. Restart or redeploy after edits.

| Provider | Settings and access |
|---|---|
| [Google Ads](https://developers.google.com/google-ads/api/docs/get-started/introduction) | Numeric customer ID without dashes, OAuth access token with adwords permission. Set GOOGLE_MANAGER to the login customer ID if needed. For automatic refresh set CLIENT_ID, CLIENT_SECRET and REFRESH_TOKEN with GOOGLE_ prefixes. |
| [Meta](https://developers.facebook.com/docs/marketing-api/) | Numeric ad account ID without act_, token with access to the account and ads_read for reports or ads_management for changes. Facebook and Instagram share the account. |
| [TikTok](https://business-api.tiktok.com/portal/docs) | Advertiser ID and approved Business API access token with appropriate reporting and management permissions. |
| [Reddit](https://ads-api.reddit.com/docs/v3/) | Ad account ID including any prefix, descriptive user agent and OAuth ads token. For refresh, supply REDDIT_CLIENT_ID, REDDIT_CLIENT_SECRET and REDDIT_REFRESH_TOKEN. REDDIT_PROFILE is needed for Reddit Max media only. |
| [LinkedIn](https://learn.microsoft.com/en-us/linkedin/marketing/) | Numeric ad account ID and a token with r_ads, rw_ads and r_ads_reporting. LINKEDIN_VERSION picks the API version (default 202611). For refresh, supply LINKEDIN_CLIENT_ID, LINKEDIN_CLIENT_SECRET and LINKEDIN_REFRESH_TOKEN. |
| [X (Twitter)](https://docs.x.com/x-ads-api/introduction) | Alphanumeric ad account ID, billing currency (from a funding instrument), and an OAuth 2.0 Bearer token with ads.read (and ads.write for changes). Set X_FUNDING_INSTRUMENT to create draft campaigns. X_VERSION picks the API version (default 12). Note: X refresh tokens are single-use; locally, prefer refreshing externally or keeping one process running per refresh token. |

Use the provider's developer console and OAuth flow to obtain credentials. For Reddit, `node reddit-auth.ts` (add `--edit` to allow changes) signs you in and writes the refresh token, account and currency to .env; register `http://localhost:8765/callback` as the app's redirect URI. Other providers have no sign-in helper locally. Meta and TikTok token rotation is manual. Per-provider approvals, format restrictions, minimum budgets and API quotas apply.

## What to try

- list_campaigns returns native status and budget fields. IDs are strings. Google, Reddit and X amounts are micros, Meta amounts are minor units and TikTok and LinkedIn amounts are major units.
- diagnose_delivery_issues checks enabled campaigns and standard groups (or ads on LinkedIn, line items on X). It cannot establish billing or moderation outcomes.
- audit_campaign checks a Reddit campaign's setup (pixel activity, locations, ad groups, targeting, headlines, ad variety) and changes nothing. Each finding says whether the rule comes from Reddit, from a Reddit ad study or from Harkall. It returns the ads with a checklist so the assistant can judge wording and images. Other platforms aren't covered yet.
- get_performance and compare_platforms accept inclusive dates up to 30 days. Example request — compare clicks, CTR, spend and CPC across google, meta, reddit, tiktok, linkedin and x for the last seven complete days. Results use account currencies without FX conversion. Reddit uses UTC, other reports use provider days. Click definitions can differ. No conversion or revenue data from your own site is connected. X sometimes returns no figures for active campaigns with ad-group budgets; those reports show null with a warning instead of zero.
- create_campaign previews a paused Google Search, Meta traffic, TikTok traffic or Reddit clicks campaign, or an X draft. Only use for ordinary commercial, nonpolitical ads outside special categories. Set MAX_DAILY_USD to a positive per-campaign ceiling. Supply daily in USD except for Reddit, which uses an ad-group budget set separately. The X draft includes an ad group with that budget. X's self-serve Ads plan only promises access through X's own MCP server, so X calls go there with the same token; reads fall back to the REST API if that fails. Configure targeting, groups, ads, bidding and activation in the network UI. An empty campaign cannot deliver.
- update_campaign renames. pause_campaign pauses. enable_campaign turns a paused campaign back on, only in USD accounts and only if its daily budget (or the total of its active ad groups' daily budgets) is known and within MAX_DAILY_USD; X drafts are launched in X Ads Manager. update_budget sets an existing campaign daily USD amount within the configured ceiling. Google shared budgets, lifetime budgets and ad-group budgets are excluded. A daily budget is not a hard spending cap.
- upload_creative stages a local PNG/JPEG for Google or Meta, or MP4 for TikTok, up to 20 MiB from a dedicated MEDIA_DIR. Use simple filenames like hero.png. For Reddit Max supply a public HTTPS image URL and name. Reddit retrieves the URL, so avoid private URLs or access keys. Uploading creates an asset only.

## Review and apply

Change tools (create_campaign, update_campaign, pause_campaign, enable_campaign, update_budget, upload_creative) only preview. Each returns a plain-language summary, such as "Pause campaign "Summer sale" in Reddit account 123. It will stop showing ads." The assistant tells you the summary and asks if you want to go ahead. If you agree, it calls apply_change. The server keeps pending changes in memory for 15 minutes. They're lost when the server restarts, and each one can be applied only once.

Before applying, the server re-reads the account and campaign and refuses if anything changed since the preview. If your client supports MCP elicitation, the server then shows you the summary and asks you to confirm in the client. The model cannot answer that prompt for you. Clients without elicitation fall back to their own tool-approval prompt, so don't auto-approve apply_change there. For stronger separation, give this server read-only tokens and make changes from a separate environment.

State checks do not lock provider resources. After any error or timeout check Ads Manager before generating another preview. Start with a test account, compare reported totals against the native dashboard and verify the first paused creation there. Live API compatibility, account eligibility and spend remain the operator's responsibility.
