import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  CallToolResultSchema,
  ListToolsResultSchema,
} from "@modelcontextprotocol/sdk/types.js";
// X's self-serve Ads plan is "MCP access only": its REST API answers 403 for
// ad groups (line items) and may for the rest, but X's own MCP server takes
// the same token. Reads that fail here fall back to REST where that works.
const url = "https://ads-api.x.com/mcp";
const wait = { timeout: 45000 };
export type XReply = { ok: boolean; reply?: unknown; text: string };
export function warnFallback(token: string, tool: string, text: string) {
  console.warn(
    "x " + tool + " fell back to REST: " + text.replaceAll(token, "[hidden]").slice(0, 900),
  );
}
export async function callX(
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<XReply> {
  const client = new Client({ name: "harkall-mcp", version: "1.0.0" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url), {
        requestInit: { headers: { Authorization: "Bearer " + token } },
        // Never follow a redirect with the token. Skip the optional GET
        // stream: each call here is one request and one reply.
        fetch: async (u, init) =>
          init?.method === "GET"
            ? new Response(null, { status: 405 })
            : fetch(u, { ...init, redirect: "error" }),
      }),
      wait,
    );
    const r = await client.request(
      { method: "tools/call", params: { name, arguments: args } },
      CallToolResultSchema,
      wait,
    );
    const text = r.content
      .map((c) => (c.type === "text" ? c.text : ""))
      .join("\n");
    let reply: unknown = r.structuredContent;
    if (!reply)
      try {
        reply = JSON.parse(text);
      } catch {}
    if (!r.isError) return { ok: true, reply, text };
    return { ok: false, reply, text: text + (await expected(client, name, text)) };
  } catch (e) {
    const text = e instanceof Error ? e.message : "no answer";
    return { ok: false, text: text + (await expected(client, name, text)) };
  } finally {
    await client.close().catch(() => {});
  }
}
// If X changes a tool's arguments, name the ones it takes now. Doesn't use
// client.listTools(), which compiles schemas with eval: Workers forbid that.
async function expected(client: Client, name: string, text: string) {
  if (!/argument|param|required|schema|validat|unexpected|unknown/i.test(text))
    return "";
  try {
    let cursor: string | undefined;
    for (let i = 0; i < 5; i++) {
      const r = await client.request(
        { method: "tools/list", params: { cursor } },
        ListToolsResultSchema,
        wait,
      );
      const schema = r.tools.find((t) => t.name === name)?.inputSchema;
      if (schema)
        return (
          " Accepted fields: " +
          Object.keys(schema.properties ?? {}).join(", ") +
          ". Required: " +
          (schema.required ?? []).join(", ")
        );
      if (!(cursor = r.nextCursor)) break;
    }
  } catch {}
  return "";
}
