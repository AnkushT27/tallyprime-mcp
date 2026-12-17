import { test } from "node:test";
import assert from "node:assert/strict";
import { parseConfig, type Config } from "../../src/config.js";

test("defaults: stdio, read-only, localhost:9000, port 3000", () => {
  const c = parseConfig([], {}) as Config;
  assert.equal(c.transport, "stdio");
  assert.equal(c.allowWrites, false);
  assert.equal(c.tallyUrl, "http://localhost:9000");
  assert.equal(c.port, 3000);
  assert.equal(c.host, "127.0.0.1");
  assert.equal(c.path, "/mcp");
});

test("env vars and flags (flags win)", () => {
  const c = parseConfig(["--port=4000", "--company", "Acme"], {
    MCP_TRANSPORT: "http",
    MCP_PORT: "5000",
    TALLY_ALLOW_WRITES: "true",
    MCP_AUTH_TOKEN: "s3cret",
    TALLY_URL: "http://10.0.0.5:9000",
  }) as Config;
  assert.equal(c.transport, "http");
  assert.equal(c.port, 4000);
  assert.equal(c.allowWrites, true);
  assert.equal(c.authToken, "s3cret");
  assert.equal(c.company, "Acme");
  assert.equal(c.tallyUrl, "http://10.0.0.5:9000");
  assert.equal((parseConfig(["--http", "--allow-writes"], {}) as Config).allowWrites, true);
  assert.equal((parseConfig([], { TALLY_ALLOW_WRITES: "false" }) as Config).allowWrites, false);
});

test("invalid input is rejected", () => {
  assert.throws(() => parseConfig(["--bogus"], {}), /Unknown option/);
  assert.throws(() => parseConfig(["--port", "99999"], {}), /Invalid port/);
  assert.throws(() => parseConfig(["--tally-url", "ftp://x"], {}), /Invalid TALLY_URL/);
  assert.throws(() => parseConfig(["--path", "/health"], {}), /Invalid MCP path/);
  assert.equal(parseConfig(["--help"], {}), "help");
});
