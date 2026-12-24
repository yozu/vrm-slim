import test from "node:test";
import assert from "node:assert/strict";
import { parseGlb, packGlb, readNumbers } from "../src/glb.js";
import { inspect } from "../src/index.js";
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

// JSON だけを書きかえた GLB を作る。
const edited = (file, edit) => { const { json, bin } = parseGlb(file); edit(json); return packGlb(json, bin); };

test("番号や長さがデータの外を指すファイルは、読む前にエラーにする", () => {
  const file = buildGlb(grid(2, 1)), huge = 1e9;
  assert.throws(() => parseGlb(edited(file, json => { json.accessors[0].count = huge; })), /accessor 0 がデータの外/);
  assert.throws(() => parseGlb(edited(file, json => { delete json.accessors[0].bufferView; json.accessors[0].count = huge; })), /ファイルの大きさに合いません/);
  assert.throws(() => parseGlb(edited(file, json => { json.bufferViews[0].byteLength = huge; })), /bufferView 0 がデータの外/);
  assert.throws(() => parseGlb(edited(file, json => { json.accessors[0].bufferView = 99; })), /accessor 0 がデータの外/);
  assert.throws(() => parseGlb(edited(file, json => { json.meshes[0].primitives[0].indices = 99; })), /無い accessor/);
  assert.throws(() => parseGlb(edited(file, json => { json.meshes[0].primitives = null; })), /primitives/);
});

test("データの後ろに別のかたまりがあるファイルは、扱えないと知らせる", () => {
  const extraChunk = Buffer.alloc(8);
  assert.throws(() => parseGlb(Buffer.concat([buildGlb(grid(2, 1)), extraChunk])), /知らないかたまり/);
});

test("無い頂点を指すポリゴンがあるファイルは、エラーにする", () => {
  const mesh = grid(2, 1);
  mesh.indices[0] = 99;
  assert.throws(() => inspect(buildGlb(mesh)), /無い頂点/);
});
