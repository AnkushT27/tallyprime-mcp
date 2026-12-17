import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileMeta, loadSkills, parseFrontmatter } from "../../src/skills.js";
import { renderSkillMd, WORKFLOWS } from "../../src/workflows.js";

test("every workflow has a skills/<name>/SKILL.md that is in sync (npm run gen-skills)", () => {
  for (const w of WORKFLOWS) {
    const md = readFileSync(new URL("../../skills/" + w.skill + "/SKILL.md", import.meta.url), "utf8");
    assert.equal(md, renderSkillMd(w), w.skill + " is stale - run npm run gen-skills");
  }
});

test("loadSkills validates Agent Skills frontmatter", () => {
  const skills = loadSkills();
  assert.equal(skills.length, WORKFLOWS.length);
  for (const s of skills) {
    assert.equal(s.entry.frontmatter.name, s.name);
    assert.match(s.name, /^[a-z0-9]+(-[a-z0-9]+)*$/);
    assert.equal((s.entry.frontmatter.metadata as any).server, "tallyprime-mcp");
    assert.equal(s.entry.resources[0].digest, fileMeta(s.entry.uri, s.text).digest);
  }
});

test("parseFrontmatter handles quoted values and one nested level", () => {
  const { frontmatter, body } = parseFrontmatter('---\nname: x\ndescription: "a: b \\"c\\""\nmetadata:\n  k: v\n---\n# Body\n');
  assert.deepEqual(frontmatter, { name: "x", description: 'a: b "c"', metadata: { k: "v" } });
  assert.equal(body, "# Body\n");
  assert.throws(() => parseFrontmatter("# no frontmatter"), /frontmatter/);
});

test("fileMeta: sha256 digest and byte size of the UTF-8 text", () => {
  const m = fileMeta("skill://x/SKILL.md", "₹");
  assert.equal(m.size, 3);
  assert.equal(m.digest, "sha256:" + createHash("sha256").update(Buffer.from([0xe2, 0x82, 0xb9])).digest("hex"));
});
