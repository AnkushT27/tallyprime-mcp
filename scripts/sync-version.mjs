// Writes package.json's version into src/version.ts so the server reports it.
import { readFileSync, writeFileSync } from "node:fs";
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const target = new URL("../src/version.ts", import.meta.url);
const content = "// Kept in sync with package.json by scripts/sync-version.mjs (runs before build).\nexport const VERSION = " + JSON.stringify(pkg.version) + ";\n";
if (readFileSync(target, "utf8") !== content) writeFileSync(target, content);
