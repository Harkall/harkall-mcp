# Dubmeet Ads MCP

Local TypeScript server for one account per provider. Connects directly to advertising APIs. No Markifact account, remote gateway or database. Requires Node.js 24 and npm. This release is a developer preview tested against simulated provider responses. It has no production certification.

## Run locally

From the extracted ads directory on macOS or Linux, run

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
    "dubmeet-ads": {
      "command": "node",
      "args": ["--env-file=/absolute/path/ads/.env", "/absolute/path/ads/server.ts"]
    }
  }
}
```

For Codex, the equivalent config.toml entry is

```toml
[mcp_servers.dubmeet-ads]
command = "node"
args = ["--env-file=/absolute/path/ads/.env", "/absolute/path/ads/server.ts"]
```

Restart your client. Ask it to preview a Reddit campaign named "Dubmeet test" without a budget. A review code means the preview worked. Discard that code. Replace dummy settings with real credentials before testing reads. Running the server alone waits for MCP input on stdin. A hosted ChatGPT connection would require deploying a separately authenticated remote transport.

## Connect an account

Start with read-only access where available. Fill only the providers you need. Never paste credentials into chat. Use a private machine, store .env outside any shared project and use the same environment for previews and approvals. Shell environment values override the file. Each ACCOUNT is an advertiser account ID and CURRENCY is its actual three-letter uppercase billing currency. Verify these manually, especially for TikTok and Reddit. Restart after edits.

| Provider | Settings and access |
|---|---|
| [Google Ads](https://developers.google.com/google-ads/api/docs/get-started/introduction) | Numeric customer ID without dashes, developer token, OAuth access token with adwords permission. Set GOOGLE_MANAGER to the login customer ID if needed. For automatic refresh set CLIENT_ID, CLIENT_SECRET and REFRESH_TOKEN with GOOGLE_ prefixes. |
| [Meta](https://developers.facebook.com/docs/marketing-api/) | Numeric ad account ID without act_, token with access to the account and ads_read for reports or ads_management for changes. Facebook and Instagram share the account. |
| [TikTok](https://business-api.tiktok.com/portal/docs) | Advertiser ID and approved Business API access token with appropriate reporting and management permissions. |
| [Reddit](https://ads-api.reddit.com/docs/v3/) | Ad account ID including any prefix, descriptive user agent and OAuth ads token. For refresh, supply REDDIT_CLIENT_ID, REDDIT_CLIENT_SECRET and REDDIT_REFRESH_TOKEN. REDDIT_PROFILE is needed for Reddit Max media only. |

Use the provider's developer console and OAuth flow to obtain credentials. No OAuth onboarding UI is included. Meta and TikTok token rotation is manual. Per-provider approvals, format restrictions, minimum budgets and API quotas apply.

## What to try

- list_campaigns returns native status and budget fields. IDs are strings. Google and Reddit amounts are micros, Meta amounts are minor units and TikTok amounts are major units.
- diagnose_delivery_issues checks enabled campaigns and standard groups. It cannot establish billing or moderation outcomes.
- get_performance and compare_platforms accept inclusive dates up to 30 days. Example request — compare clicks, CTR, spend and CPC across google, meta, reddit and tiktok for the last seven complete days. Results use account currencies without FX conversion. Reddit uses UTC, other reports use provider days. Click definitions can differ. No Dubmeet conversion or revenue data is connected.
- create_campaign previews a paused Google Search, Meta traffic, TikTok traffic or Reddit clicks campaign. Only use for ordinary commercial, nonpolitical ads outside special categories. Set MAX_DAILY_USD to a positive per-campaign ceiling. Supply daily in USD except for Reddit, which uses an ad-group budget set separately. Configure targeting, groups, ads, bidding and activation in the network UI. An empty campaign cannot deliver.
- update_campaign renames. pause_campaign pauses. update_budget sets an existing campaign daily USD amount within the configured ceiling. Google shared budgets, lifetime budgets and ad-group budgets are excluded. A daily budget is not a hard spending cap.
- upload_creative stages a local PNG/JPEG for Google or Meta, or MP4 for TikTok, up to 20 MiB from a dedicated MEDIA_DIR. Use simple filenames like hero.png. For Reddit Max supply a public HTTPS image URL and name. Reddit retrieves the URL, so avoid private URLs or access keys. Uploading creates an asset only.

## Review and apply

The MCP never submits mutations. To apply one, independently check the account, campaign, current state and requested change. Within 15 minutes run the following yourself in the ads directory, replacing CODE with only the base64url review code.

```sh
node --env-file=.env apply.ts CODE
```

Inspect the freshly checked preview and request, then type APPLY followed by a space and the exact account ID if correct. Otherwise cancel. Review codes are readable, unsigned descriptions, never authorization. Keep them private. They can contain campaign data. For stronger separation use read-only tokens for MCP and a separate restricted write environment for the operator. Keep shell access to that environment outside AI clients.

The local CLI records attempted code hashes under ~/.dubmeet-ads/attempts and blocks exact replay on that machine. State checks do not lock provider resources. After any error or timeout check Ads Manager before generating another preview. Start with a test account, compare reported totals against the native dashboard and verify the first paused creation there. Live API compatibility, account eligibility and spend remain the operator's responsibility.
