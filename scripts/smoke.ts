// Manual smoke test: npx tsx scripts/smoke.ts [tool] [jsonArgs]
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
const [tool, args] = process.argv.slice(2);
const client = new Client({ name: "smoke", version: "0" });
await client.connect(new StdioClientTransport({ command: "node", args: ["lib/index.js", ...(process.env.SMOKE_WRITES ? ["--allow-writes"] : [])], stderr: "inherit" }));
if (!tool) {
  const { tools } = await client.listTools();
  console.log(tools.map((t) => t.name).join("\n"));
} else {
  const r = await client.callTool({ name: tool, arguments: args ? JSON.parse(args) : {} });
  console.log(JSON.stringify(r, null, 1).slice(0, 6000));
}
await client.close();
