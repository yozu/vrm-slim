import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { grid, buildGlb } from "./helpers.js";

const CLI = fileURLToPath(new URL("../bin/vrm-slim.js", import.meta.url));
const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });

test("コマンドは、元のファイルに書きこまず、あるファイルも勝手に上書きしない", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vrm-slim-")), input = path.join(dir, "in.glb"), output = path.join(dir, "out.glb");
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const source = buildGlb(grid(20, 1));
  fs.writeFileSync(input, source);

  assert.notEqual(run("reduce", input, "-o", input).status, 0);
  assert.ok(fs.readFileSync(input).equals(source));

  const first = run("reduce", input, "-o", output, "--ratio", "0.25");
  assert.equal(first.status, 0, first.stderr);
  assert.ok(fs.existsSync(output) && fs.existsSync(output + ".report.json"));
  assert.ok(fs.readFileSync(input).equals(source));

  assert.notEqual(run("reduce", input, "-o", output).status, 0);
  assert.equal(run("reduce", input, "-o", output, "--force").status, 0);
  assert.equal(run("verify", input, output).status, 0);
  assert.match(run("inspect", input).stdout, /800/);
});
