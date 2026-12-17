import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

/** SEP-2640 "Skills over MCP" extension identifier (advertised under capabilities.extensions). */
export const SKILLS_EXTENSION = "io.modelcontextprotocol/skills";
export const SKILLS_TTL_MS = 300_000;

export interface SkillFile {
  uri: string;
  digest: string; // "sha256:<hex>" of the exact UTF-8 bytes served by resources/read
  size: number; // bytes
}

export interface SkillEntry {
  uri: string; // skill://<name>/SKILL.md
  frontmatter: Record<string, unknown>;
  resources: SkillFile[];
}

export interface LoadedSkill {
  name: string;
  dir: string;
  text: string;
  entry: SkillEntry;
}

/** Default location: <package>/skills (works from both src/ via tsx and lib/ when installed). */
export function defaultSkillsDir(): string {
  return process.env.TALLY_SKILLS_DIR || fileURLToPath(new URL("../skills/", import.meta.url));
}

function unquote(v: string): string {
  const t = v.trim();
  if (t.startsWith("\"") && t.endsWith("\"")) {
    try {
      return JSON.parse(t);
    } catch {
      return t.slice(1, -1);
    }
  }
  if (t.startsWith("'") && t.endsWith("'")) return t.slice(1, -1).replace(/''/g, "'");
  return t;
}

/**
 * Minimal YAML frontmatter parser for Agent Skills SKILL.md files: top-level "key: value" scalars
 * plus one level of nested maps (e.g. metadata:). Enough for the Agent Skills spec fields.
 */
export function parseFrontmatter(md: string): { frontmatter: Record<string, unknown>; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(md);
  if (!m) throw new Error("SKILL.md must start with a YAML frontmatter block delimited by ---");
  const fm: Record<string, unknown> = {};
  let nested: Record<string, unknown> | null = null;
  for (const raw of m[1].split(/\r?\n/)) {
    if (!raw.trim() || raw.trim().startsWith("#")) continue;
    const indented = /^\s+/.test(raw);
    const kv = /^\s*([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(raw);
    if (!kv) continue;
    const [, key, value] = kv;
    if (indented && nested) {
      nested[key] = unquote(value);
    } else if (value.trim() === "") {
      nested = {};
      fm[key] = nested;
    } else {
      nested = null;
      fm[key] = unquote(value);
    }
  }
  return { frontmatter: fm, body: md.slice(m[0].length) };
}

export function fileMeta(uri: string, text: string): SkillFile {
  const bytes = Buffer.from(text, "utf8");
  return { uri, digest: "sha256:" + createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
}

export const SKILL_NAME_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** Load skills/<name>/SKILL.md files; validates name (== directory, kebab-case) and description. */
export function loadSkills(dir = defaultSkillsDir()): LoadedSkill[] {
  if (!existsSync(dir)) return [];
  const out: LoadedSkill[] = [];
  for (const name of readdirSync(dir).sort()) {
    const sub = join(dir, name);
    const file = join(sub, "SKILL.md");
    if (!statSync(sub).isDirectory() || !existsSync(file)) continue;
    const text = readFileSync(file, "utf8");
    const { frontmatter } = parseFrontmatter(text);
    if (frontmatter.name !== name) throw new Error("skills/" + name + "/SKILL.md: frontmatter name '" + String(frontmatter.name) + "' must match the directory name.");
    if (!SKILL_NAME_RE.test(name) || name.length > 64) throw new Error("skills/" + name + ": name must be lower-case kebab-case (max 64 chars).");
    if (typeof frontmatter.description !== "string" || !frontmatter.description.trim()) throw new Error("skills/" + name + "/SKILL.md: description is required.");
    const uri = "skill://" + name + "/SKILL.md";
    out.push({ name, dir: sub, text, entry: { uri, frontmatter, resources: [fileMeta(uri, text)] } });
  }
  return out;
}

const SkillsListRequest = z.object({
  method: z.literal("skills/list"),
  params: z.object({ cursor: z.string().optional() }).passthrough().optional(),
});
const SkillsGetRequest = z.object({
  method: z.literal("skills/get"),
  params: z.object({ uri: z.string() }).passthrough(),
});

/**
 * SEP-2640 Skills over MCP:
 *  - capability: capabilities.extensions["io.modelcontextprotocol/skills"] = {} (declared in createServer)
 *  - each SKILL.md is a normal resource at skill://<name>/SKILL.md (text/markdown) for resources/read
 *  - skills/list and skills/get JSON-RPC methods with digests of the exact served bytes
 */
export function registerSkills(server: McpServer, skills: LoadedSkill[] = loadSkills()): LoadedSkill[] {
  for (const s of skills) {
    server.registerResource(
      "skill-" + s.name,
      s.entry.uri,
      { title: String((s.entry.frontmatter.metadata as any)?.title ?? s.name), description: String(s.entry.frontmatter.description), mimeType: "text/markdown" },
      async (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/markdown", text: s.text }] }),
    );
  }
  const byUri = new Map(skills.map((s) => [s.entry.uri, s]));
  server.server.setRequestHandler(SkillsListRequest, async () => ({
    resultType: "complete",
    skills: skills.map((s) => s.entry),
    ttlMs: SKILLS_TTL_MS,
    cacheScope: "public",
  }) as any);
  server.server.setRequestHandler(SkillsGetRequest, async (req) => {
    const s = byUri.get(req.params.uri);
    if (!s) throw new McpError(ErrorCode.InvalidParams, "Unknown skill URI: " + req.params.uri + ". Call skills/list for available skills.");
    return { skill: s.entry, ttlMs: SKILLS_TTL_MS, cacheScope: "public" } as any;
  });
  return skills;
}
