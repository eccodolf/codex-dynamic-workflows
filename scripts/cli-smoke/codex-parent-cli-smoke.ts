phase("Check subagent launch");
const answer = await agent("runtime-check").ask<string>("Return the text CODEX_PARENT_CLI_SMOKE_OK as a JSON string. Do not call tools or access project files.");
const text = answer.trim();
const normalized = text.startsWith('"') ? JSON.parse(text) : text;
if (normalized !== "CODEX_PARENT_CLI_SMOKE_OK") throw new Error("Unexpected smoke test response");
return normalized;
