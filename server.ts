import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { memoryStore } from "./approval.ts";
import { info, registerTools } from "./tools.ts";
const app = new McpServer(info);
registerTools(app, memoryStore());
await app.connect(new StdioServerTransport());
