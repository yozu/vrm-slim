import test from "node:test";
import assert from "node:assert/strict";
import { reduce, verify } from "../src/index.js";
import { parseGlb, readElements } from "../src/glb.js";
import { grid, tube, buildGlb } from "./helpers.js";

const triangles = file => { const { json } = parseGlb(file); return json.accessors[json.meshes[0].primitives[0].indices].count / 3; };

test("平らな面は、目標の割合まで減り、確かめも通る", async () => {
  const source = buildGlb(grid(20, 1)), { file, report } = await reduce(source, { ratio: 0.25 });
  assert.equal(report.trianglesBefore, 800);
  assert.ok(report.trianglesAfter <= 200);
  assert.equal(triangles(file), report.trianglesAfter);
  const checked = verify(source, file);
  assert.deepEqual(checked.problems, []);
  // 平らな面なので、ずれは計算の丸めの分（1000 分の 1 mm より小さい）だけ。
  assert.ok(checked.parts[0].restMm < 1e-3);
});

test("曲がった面では、元の面からのずれが上限を超えない所で止まる", async () => {
  const source = buildGlb(grid(40, 1, (x, z) => Math.sin(x * 8) * Math.sin(z * 8) * 0.05));
  for (const maxErrorMm of [0.2, 2]) {
    const { file, report } = await reduce(source, { ratio: 0.05, maxErrorMm }), checked = verify(source, file, { maxErrorMm });
    assert.deepEqual(checked.problems, []);
    assert.ok(checked.parts[0].restMm <= maxErrorMm + 1e-3);
    assert.ok(report.trianglesAfter < report.trianglesBefore);
  }
  const tight = await reduce(source, { ratio: 0.05, maxErrorMm: 0.2 }), loose = await reduce(source, { ratio: 0.05, maxErrorMm: 2 });
  assert.ok(loose.report.trianglesAfter < tight.report.trianglesAfter);
});

test("骨で曲がる筒は、曲げた姿勢でのずれも上限に収まる", async () => {
  const source = buildGlb(tube(40, 24, 0.05, 1)), limits = { ratio: 0.1, maxErrorMm: 0.3, maxPosedErrorMm: 0.6 };
  const { file, report } = await reduce(source, limits), checked = verify(source, file, limits);
  assert.deepEqual(checked.problems, []);
  assert.ok(report.parts[0].posedMm <= limits.maxPosedErrorMm + 1e-3);
  assert.ok(report.trianglesAfter < report.trianglesBefore);
  // 曲がる所（真ん中）を気にしないで減らした場合より、三角が多く残る。
  const careless = await reduce(source, { ...limits, maxPosedErrorMm: 1000 });
  assert.ok(careless.report.trianglesAfter <= report.trianglesAfter);
});

test("表情で出っぱる所は、表情を付けた形でのずれが上限に収まるように残る", async () => {
  const mesh = grid(30, 1), bump = new Float32Array(mesh.positions.length);
  for (let v = 0; v < bump.length / 3; v++) bump[v * 3 + 1] = Math.exp(-(mesh.positions[v * 3] ** 2 + mesh.positions[v * 3 + 2] ** 2) * 60) * 0.05;
  const source = buildGlb({ ...mesh, morphs: [bump] }), { file, report } = await reduce(source, { ratio: 0.05 }), checked = verify(source, file);
  assert.deepEqual(checked.problems, []);
  assert.ok(report.parts[0].morphMm <= 0.5 + 1e-3);
  // 表情の無い同じ面より、三角が多く残る。
  const plain = await reduce(buildGlb(mesh), { ratio: 0.05 });
  assert.ok(report.trianglesAfter > plain.report.trianglesAfter);
});

test("絵がゆがんで貼ってある面は、絵のずれが上限に収まるように残る", async () => {
  const warped = grid(30, 1, () => 0, (s, t) => [s + Math.sin(t * 20) * 0.02, t]), source = buildGlb(warped);
  const { file, report } = await reduce(source, { ratio: 0.05 }), checked = verify(source, file);
  assert.deepEqual(checked.problems, []);
  assert.ok(report.parts[0].textureMm <= 1 + 1e-3);
  const plain = await reduce(buildGlb(grid(30, 1)), { ratio: 0.05 });
  assert.ok(report.trianglesAfter > plain.report.trianglesAfter);
});

test("メッシュの点と三角のほかは、何も変わらない", async () => {
  const extra = { extensionsUsed: ["VRMC_vrm"], extensions: { VRMC_vrm: { specVersion: "1.0", meta: { name: "試験" }, humanoid: { humanBones: {} } } }, extras: { memo: "そのまま" } };
  const source = buildGlb(tube(20, 12, 0.05, 1), extra), { file } = await reduce(source, { ratio: 0.3 });
  const before = parseGlb(source), after = parseGlb(file);
  for (const key of ["asset", "scene", "scenes", "nodes", "meshes", "materials", "skins", "extensions", "extensionsUsed", "extras"]) assert.deepEqual(after.json[key], before.json[key], key);
  const inverse = before.json.skins[0].inverseBindMatrices;
  assert.ok(readElements(after, inverse).equals(readElements(before, inverse)));
});

test("減らした後のファイルをいじると、確かめで見つかる", async () => {
  const source = buildGlb(grid(20, 1)), { file } = await reduce(source, { ratio: 0.25 });
  const glb = parseGlb(file), position = glb.json.accessors[glb.json.meshes[0].primitives[0].attributes.POSITION], start = glb.json.bufferViews[position.bufferView].byteOffset ?? 0;
  const moved = Buffer.from(file), binStart = file.length - glb.bin.length;
  moved.writeFloatLE(moved.readFloatLE(binStart + start + 4) + 0.5, binStart + start + 4);
  assert.match(verify(source, moved).problems.join("\n"), /元に無い点/);
  const renamed = Buffer.from(file), marker = Buffer.from('"name":"skin"');
  renamed.write('"name":"skim"', renamed.indexOf(marker));
  assert.match(verify(source, renamed).problems.join("\n"), /設定が元と変わっています/);
});

test("設定の値がおかしいときは、エラーにする", async () => {
  const source = buildGlb(grid(4, 1));
  await assert.rejects(reduce(source, { ratio: 0 }), /割合/);
  await assert.rejects(reduce(source, { maxErrorMm: 0 }), /上限/);
});
