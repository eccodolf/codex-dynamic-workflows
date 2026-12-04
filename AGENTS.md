# Repository Guidelines

## Project Structure

- `src/` contains the TypeScript MCP server. `index.ts` starts the stdio transport, `tools.ts` exposes the workflow API, and `compiler.ts`, `transform.ts`, and `engine.ts` compile and execute workflows. `viewer.ts` serves the local viewer assets defined in `panel.ts` and `panel-client.mjs`.
- `test/` contains Node tests and shared fixtures. `skills/` contains the Codex entry and workflow-authoring skills. `plugin.json` and `mcp.json` configure marketplace distribution.
- `dist/` is generated and tracked because marketplace installs run directly from it. Edit `src/` and regenerate the bundle with `npm run build`.

## Build, Test, and Run

- `npm ci` installs locked dependencies. Use Node 22 or 24 to match CI.
- `npm run build` compiles TypeScript, bundles the server with esbuild, and copies TypeScript library declarations into `dist/tslib/`.
- `npm run build:tsc` compiles without bundling. `node dist/index.js` starts the built MCP stdio server.
- `npm test` builds and runs the full suite with coverage. For a focused check after building, run `node --test --test-timeout=40000 test/engine.test.mjs`.

## Coding Style and Tests

- Follow the existing strict TypeScript and Node ESM style. Use two spaces, double quotes, kebab-case module filenames, camelCase functions, and PascalCase types. Use `.js` extensions for relative imports of TypeScript modules and `.mjs` for JavaScript modules. Use `npm run build:tsc` for type checking.
- Place tests in `test/<module>.test.mjs` and use `node:test` with `node:assert/strict`. Reuse the deterministic Codex CLI stub in `test/helpers.mjs` for subprocess tests. The full suite requires at least 95% line and 80% branch coverage.
- CI runs on Ubuntu and Windows. It also checks the committed bundle from a clean checkout with `node --test --test-timeout=40000 test/server.test.mjs`.

## Commits and Pull Requests

- Follow recent scoped commit subjects such as `fix(storage): separate caller workspace from durable run history`.
- Describe the behavior change and verification in the pull request. Link the issue when one exists and include screenshots for visible viewer changes.
