---
name: workflow-setup
description: Use when setting up Dynamic Workflows after installation or checking whether the local plugin is ready for its first run.
---

# Set up Dynamic Workflows

1. Resolve the packaged `dist/index.js` relative to this skill at `../../dist/index.js`. Run `node "<absolute path to dist/index.js>" doctor` from the caller's project directory. Use the actual installed path.
2. Read the JSON checks for Node, the resolved Codex CLI version, the project directory, storage, and the MCP handshake. Explain any failed check using the report. Leave installation, approvals, and configuration decisions to the user.
3. To verify workflow execution, run `node "<absolute path to dist/index.js>" demo`. This runs a bundled sample through local MCP in a temporary directory. It reads a sample file, reports its line count, and returns an outcome. It creates no agent sessions and leaves the caller's project and history alone. Show the two phases and result. This check covers local execution, and the version probe covers CLI discovery. Model access is verified when the user runs their first approved workflow.
4. For a real task, use `$workflow` and describe the desired outcome. Show the plan and local viewer link, then ask for confirmation before starting.
