// Cloudflare Worker entry point: the same tools as server.ts, served over
// Streamable HTTP at /mcp and protected by OAuth. Each person signs in (see
// web.ts), connects their own ad platforms on the Connections page, and every
// tool call uses only that person's connections.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { McpAgent } from "agents/mcp";
import OAuthProvider from "@cloudflare/workers-oauth-provider";
import type { Pending } from "./approval.ts";
import { withSettings } from "./context.ts";
import { info, registerTools } from "./tools.ts";
import { describeConnections, site, userSettings, type Env } from "./web.ts";

type Props = { userId: string };

export class HarkallMCP extends McpAgent<Env, unknown, Props> {
  server = new McpServer(info);
  async init() {
    const storage = this.ctx.storage,
      key = (id: string) => "pending:" + id;
    const userId = () => {
      const id = this.props?.userId;
      if (!id)
        throw Error("Sign in again: this connection has no Harkall user.");
      return id;
    };
    registerTools(
      this.server,
      {
        get: (id) => storage.get<Pending>(key(id)),
        set: (id, entry) => storage.put(key(id), entry),
        delete: (id) => storage.delete(key(id)),
      },
      (params, relatedRequestId) =>
        this.elicitInput(params, { relatedRequestId }),
      async (fn) => withSettings(await userSettings(this.env, userId()), fn),
    );
    this.server.registerTool(
      "list_connections",
      {
        description:
          "Which ad platforms and ad accounts the user has connected to Harkall, and where they can connect more. Call this first if you're unsure what's available.",
        annotations: { readOnlyHint: true },
      },
      async () => ({
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(await describeConnections(this.env, userId())),
          },
        ],
      }),
    );
  }
}

let provider: OAuthProvider<Env> | undefined;
export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const base = env.PUBLIC_URL.replace(/\/$/, "");
    provider ??= new OAuthProvider<Env>({
      apiRoute: "/mcp",
      apiHandler: HarkallMCP.serve("/mcp"),
      defaultHandler: { fetch: (request, env) => site(request, env as Env) },
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/token",
      clientRegistrationEndpoint: "/register",
      resourceMetadata: {
        resource: base + "/mcp",
        authorization_servers: [base],
        resource_name: "Harkall",
      },
    });
    return provider.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
