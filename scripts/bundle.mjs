/**
 * Bundle the server into a self-contained dist/index.js (no node_modules needed at
 * runtime — a plugin marketplace checkout never installs dependencies) and vendor the
 * TypeScript lib/*.d.ts files the compiler reads for typechecking.
 */
import { build } from "esbuild";
import { createRequire } from "node:module";
import * as fs from "node:fs";
import * as path from "node:path";

const require = createRequire(import.meta.url);
const packageVersion = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

await build({
  entryPoints: ["dist/index.js"],
  bundle: true,
  // TypeScript optionally loads this from a try/catch and can run without it.
  external: ["source-map-support"],
  platform: "node",
  format: "esm",
  target: "node22",
  outfile: "dist/index.js",
  allowOverwrite: true,
  define: { __WF_PACKAGE_VERSION__: JSON.stringify(packageVersion) },
  banner: {
    js: [
      "import { createRequire as __wfCreateRequire } from 'node:module';",
      "import { fileURLToPath as __wfFileURLToPath } from 'node:url';",
      "import { dirname as __wfDirname } from 'node:path';",
      "const require = __wfCreateRequire(import.meta.url);",
      "const __filename = __wfFileURLToPath(import.meta.url);",
      "const __dirname = __wfDirname(__filename);",
    ].join("\n"),
  },
});

const tsLibDir = path.dirname(require.resolve("typescript"));
const outDir = path.join("dist", "tslib");
fs.mkdirSync(outDir, { recursive: true });
let copied = 0;
for (const entry of fs.readdirSync(tsLibDir)) {
  if (entry.endsWith(".d.ts")) {
    fs.copyFileSync(path.join(tsLibDir, entry), path.join(outDir, entry));
    copied++;
  }
}
console.log(`bundled dist/index.js and vendored ${copied} TypeScript lib files into dist/tslib`);
