import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerExecTool } from "./tools/exec.js";

const server = new McpServer(
  { name: "terminal-mcp-server", version: "0.1.0" },
  {
    capabilities: { logging: {} },
  }
);

registerExecTool(server);

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);

  // Log to stderr so it doesn't interfere with MCP stdio protocol
  process.stderr.write("terminal-mcp-server: connected via stdio\n");
}

main().catch((error) => {
  process.stderr.write(`terminal-mcp-server: fatal error: ${error}\n`);
  process.exit(1);
});
