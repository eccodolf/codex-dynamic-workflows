import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { Journal } from "../dist/journal.js";
import { makeWorkspace } from "./helpers.mjs";

const intent = { k: "run_started", key: "attempt", inputHash: "input", cmd: "test", args: ["проверка"] };
test("the complete command intent reaches storage through short writes", () => {
  const workspace = makeWorkspace("wf-short-journal");
  const journal = new Journal(workspace);
  const write = fs.writeSync;
  let writes = 0;
  try {
    fs.writeSync = (fd, buffer, ...options) => {
      if (++writes !== 1) return write(fd, buffer, ...options);
      if (typeof buffer === "string") return write(fd, buffer.slice(0, Math.floor(buffer.length / 2)), ...options);
      const [offset, length] = options;
      return write(fd, buffer, offset, Math.floor(length / 2));
    };
    syncBuiltinESMExports();
    journal.append(intent);
    journal.close();
    assert.deepEqual(new Journal(workspace).get(intent.key), intent);
  } finally {
    fs.writeSync = write;
    syncBuiltinESMExports();
    journal.close();
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});
