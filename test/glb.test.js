import test from "node:test";
import assert from "node:assert/strict";
import { parseGlb, packGlb, readNumbers } from "../src/glb.js";
import { grid, buildGlb } from "./helpers.js";

test("書き出した GLB を読み直すと、同じ JSON と同じデータになる", () => {
  const mesh = grid(2, 1), glb = parseGlb(buildGlb(mesh)), again = parseGlb(packGlb(glb.json, glb.bin));
  assert.deepEqual(again.json, glb.json);
  assert.deepEqual([...readNumbers(again, 0)], [...mesh.positions]);
});

test("GLB でないファイルは、エラーにする", () => {
  assert.throws(() => parseGlb(Buffer.from("これは GLB ではありません。これは GLB ではありません。")), /GLB/);
});

test("データを圧縮する拡張を使うファイルは、扱えないと知らせる", () => {
  const file = buildGlb(grid(2, 1), { extensionsUsed: ["KHR_draco_mesh_compression"] });
  assert.throws(() => parseGlb(file), /KHR_draco_mesh_compression/);
});
