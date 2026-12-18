#!/usr/bin/env node
/**
 * Build a one-click Claude Desktop Extension (.mcpb) bundle for tallyprime-mcp.
 * Output: dist/tallyprime-mcp-<version>.mcpb
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const version = pkg.version;

// Ensure compiled output exists
if (!existsSync(join(root, "lib", "index.js"))) {
  execFileSync("npm", ["run", "build"], { cwd: root, stdio: "inherit" });
}

const distDir = join(root, "dist");
mkdirSync(distDir, { recursive: true });
const outFile = join(distDir, `tallyprime-mcp-${version}.mcpb`);
if (existsSync(outFile)) rmSync(outFile);

const stage = mkdtempSync(join(tmpdir(), "tallyprime-mcpb-"));
try {
  // Copy compiled server, skills, metadata, and lockfile for deterministic prod deps
  cpSync(join(root, "lib"), join(stage, "lib"), { recursive: true });
  cpSync(join(root, "skills"), join(stage, "skills"), { recursive: true });
  cpSync(join(root, "README.md"), join(stage, "README.md"));
  cpSync(join(root, "LICENSE"), join(stage, "LICENSE"));

  // Minimal package.json (strips devDependencies & prepare scripts so npm ci --omit=dev is clean)
  const bundlePkg = {
    name: pkg.name,
    version: pkg.version,
    type: pkg.type,
    main: pkg.main,
    dependencies: pkg.dependencies,
  };
  writeFileSync(join(stage, "package.json"), JSON.stringify(bundlePkg, null, 2) + "\n");
  if (existsSync(join(root, "package-lock.json"))) {
    cpSync(join(root, "package-lock.json"), join(stage, "package-lock.json"));
  }

  // Install production dependencies only
  execFileSync("npm", ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], {
    cwd: stage,
    stdio: "inherit",
  });
  rmSync(join(stage, "package-lock.json"), { force: true });

  // Include PNG icon if available
  const iconCandidates = [
    join(root, "site", "icon-256.png"),
    join(root, "site", "og.png"),
  ];
  const iconSrc = iconCandidates.find((p) => existsSync(p));
  if (iconSrc) {
    cpSync(iconSrc, join(stage, "icon.png"));
  }

  // MCPB manifest.json (spec v0.3)
  const manifest = {
    manifest_version: "0.3",
    name: "tallyprime-mcp",
    display_name: "TallyPrime MCP",
    version,
    description:
      "Connect Claude Desktop to TallyPrime's XML gateway: read ledgers, GST, reports & bill ageing, or safely post vouchers with dry-run previews.",
    author: {
      name: "Ankush Tiwari",
      url: "https://github.com/AnkushT27",
    },
    repository: {
      type: "git",
      url: "https://github.com/AnkushT27/tallyprime-mcp",
    },
    homepage: "https://tallyprime-mcp.pages.dev",
    documentation: "https://github.com/AnkushT27/tallyprime-mcp#readme",
    support: "https://github.com/AnkushT27/tallyprime-mcp/issues",
    license: "MIT",
    ...(iconSrc ? { icon: "icon.png" } : {}),
    keywords: ["tally", "tallyprime", "accounting", "gst", "india", "mcp", "skills"],
    compatibility: {
      platforms: ["win32", "darwin", "linux"],
      runtimes: {
        node: ">=18.17.0",
      },
    },
    server: {
      type: "node",
      entry_point: "lib/index.js",
      mcp_config: {
        command: "node",
        args: ["${__dirname}/lib/index.js"],
        env: {
          TALLY_URL: "${user_config.tally_url}",
          TALLY_COMPANY: "${user_config.tally_company}",
          TALLY_ALLOW_WRITES: "${user_config.allow_writes}",
        },
      },
    },
    user_config: {
      tally_url: {
        type: "string",
        title: "TallyPrime Gateway URL",
        description: "HTTP URL of TallyPrime's XML/ODBC server (default: http://localhost:9000)",
        default: "http://localhost:9000",
        required: false,
      },
      tally_company: {
        type: "string",
        title: "Default Company (optional)",
        description: "Company name to target by default when multiple companies are open in TallyPrime",
        default: "",
        required: false,
      },
      allow_writes: {
        type: "boolean",
        title: "Allow Write Tools",
        description: "Enable creating/altering ledgers and posting vouchers (disabled / read-only by default)",
        default: false,
        required: false,
      },
    },
    tools_generated: true,
    prompts_generated: true,
  };
  writeFileSync(join(stage, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");

  // Package stage directory into a standard ZIP archive (.mcpb)
  execFileSync(
    "python3",
    [
      "-c",
      `import os, sys, zipfile
src, out = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
    for root_dir, dirs, files in os.walk(src):
        dirs.sort()
        files.sort()
        for f in files:
            full = os.path.join(root_dir, f)
            rel = os.path.relpath(full, src)
            zf.write(full, rel)
`,
      stage,
      outFile,
    ],
    { stdio: "inherit" },
  );

  const bytes = statSync(outFile).size;
  const sha256 = createHash("sha256").update(readFileSync(outFile)).digest("hex");
  console.log(`Built ${outFile} (${(bytes / 1024).toFixed(1)} KB, sha256: ${sha256})`);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
