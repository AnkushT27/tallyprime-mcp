import assert from "node:assert/strict";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";

export interface ToolResult {
  isError: boolean;
  data: any;
}

/** Call a tool and parse its JSON text payload. */
export async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const r: any = await client.callTool({ name, arguments: args });
  const text = r.content?.[0]?.text;
  assert.equal(typeof text, "string", "tool " + name + " returned no text content");
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { isError: !!r.isError, data };
}
