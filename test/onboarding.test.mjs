import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

test("the portable marketplace manifest discovers its packaged onboarding skill", () => {
  const manifest = JSON.parse(fs.readFileSync(new URL("../plugin.json", import.meta.url), "utf8"));
  const extension = manifest.extensions?.["com.openai"];
  assert.ok(extension, "marketplace metadata belongs in extensions.com.openai");
  const { interface: listing, onboardingSkill } = extension;
  assert.ok(listing.displayName);
  assert.ok(listing.shortDescription.length > 0 && listing.shortDescription.length <= 30);
  assert.ok(listing.longDescription);
  assert.equal(listing.category, "Developer Tools");
  assert.equal(listing.developerName, manifest.author.name);
  const prompts = typeof listing.defaultPrompt === "string" ? [listing.defaultPrompt] : listing.defaultPrompt;
  assert.ok(Array.isArray(prompts) && prompts.length > 0 && prompts.length <= 3);
  assert.ok(prompts.every((prompt) => prompt.length > 0 && prompt.length <= 128 && !prompt.includes("\n")));
  assert.match(onboardingSkill, /^\.\/skills\/[a-z0-9-]+\/SKILL\.md$/);
  const skill = fs.readFileSync(new URL("../" + onboardingSkill, import.meta.url), "utf8").replace(/\r\n/g, "\n");
  assert.match(skill, new RegExp("^---\\nname: " + path.basename(path.dirname(onboardingSkill)) + "\\n"));
  assert.match(skill, /index\.js[^\n]* doctor/);
  assert.match(skill, /index\.js[^\n]* demo/);
});
