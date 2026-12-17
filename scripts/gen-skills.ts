// Regenerates skills/<name>/SKILL.md from src/workflows.ts (single source of truth).
//   npm run gen-skills
import { mkdirSync, writeFileSync } from "node:fs";
import { WORKFLOWS, renderSkillMd } from "../src/workflows.js";

const root = new URL("../skills/", import.meta.url);
for (const w of WORKFLOWS) {
  const dir = new URL(w.skill + "/", root);
  mkdirSync(dir, { recursive: true });
  writeFileSync(new URL("SKILL.md", dir), renderSkillMd(w));
  process.stdout.write("wrote skills/" + w.skill + "/SKILL.md\n");
}
