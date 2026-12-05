import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SkillLoader } from "@pico/pico-host/skill-catalog";
import {
  BUILTIN_BROWSER_SKILL,
  seedBuiltinBrowserSkill,
} from "../../../apps/desktop/src/main/builtin-skills.js";

test("desktop seeds the browser Skill once and leaves user edits alone", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "pico-builtin-skill-"));
  context.after(async () => await rm(root, { recursive: true, force: true }));
  const file = join(root, "skills", "pico-browser", "SKILL.md");

  await seedBuiltinBrowserSkill(root);
  assert.equal(await readFile(file, "utf8"), BUILTIN_BROWSER_SKILL);

  const loader = new SkillLoader(root, { picoHome: root, catalogScope: "user" });
  const browser = (await loader.list()).find((skill) => skill.name === "pico-browser");
  assert.ok(browser, "seeded Skill is visible to the user catalog");
  assert.match(browser.description, /内置浏览器/);

  await writeFile(file, "user-edited", "utf8");
  await seedBuiltinBrowserSkill(root);
  assert.equal(await readFile(file, "utf8"), "user-edited");
});
