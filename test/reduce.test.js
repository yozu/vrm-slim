import test from "node:test";
import assert from "node:assert/strict";
import { reduce, verify } from "../src/index.js";
import { parseGlb, packGlb, readElements, readNumbers } from "../src/glb.js";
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

test("ボーンで曲がる筒は、曲げた姿勢でのずれも上限に収まる", async () => {
  const source = buildGlb(tube(40, 24, 0.05, 1)), limits = { ratio: 0.1, maxErrorMm: 0.3, maxPosedErrorMm: 0.6 };
  const { file, report } = await reduce(source, limits), checked = verify(source, file, limits);
  assert.deepEqual(checked.problems, []);
  assert.ok(report.parts[0].posedMm <= limits.maxPosedErrorMm + 1e-3);
  assert.ok(report.trianglesAfter < report.trianglesBefore);
  // 曲げた姿勢を気にしないで減らすと、ポリゴンはもっと減るが、曲げたときのずれが上限を超える（＝曲げた姿勢を測って守っている）。
  const careless = await reduce(source, { ...limits, maxPosedErrorMm: 1000 });
  assert.ok(careless.report.trianglesAfter < report.trianglesAfter);
  assert.match(verify(source, careless.file, limits).warnings.join("\n"), /ボーンを曲げた姿勢でのずれ/);
});

test("表情で出っぱる所は、表情を付けた形でのずれが上限に収まるように残る", async () => {
  const mesh = grid(30, 1), bump = new Float32Array(mesh.positions.length);
  for (let v = 0; v < bump.length / 3; v++) bump[v * 3 + 1] = Math.exp(-(mesh.positions[v * 3] ** 2 + mesh.positions[v * 3 + 2] ** 2) * 60) * 0.05;
  const source = buildGlb({ ...mesh, morphs: [bump] }), { file, report } = await reduce(source, { ratio: 0.05 }), checked = verify(source, file);
  assert.deepEqual(checked.problems, []);
  assert.ok(report.parts[0].morphMm <= 0.5 + 1e-3);
  // 表情の無い同じ面より、ポリゴンが多く残る。
  const plain = await reduce(buildGlb(mesh), { ratio: 0.05 });
  assert.ok(report.trianglesAfter > plain.report.trianglesAfter);
});

test("テクスチャがゆがんで貼ってある面は、テクスチャのずれが上限に収まるように残る", async () => {
  const warped = grid(30, 1, () => 0, (s, t) => [s + Math.sin(t * 20) * 0.02, t]), source = buildGlb(warped);
  const { file, report } = await reduce(source, { ratio: 0.05 }), checked = verify(source, file);
  assert.deepEqual(checked.problems, []);
  assert.ok(report.parts[0].textureMm <= 1 + 1e-3);
  const plain = await reduce(buildGlb(grid(30, 1)), { ratio: 0.05 });
  assert.ok(report.trianglesAfter > plain.report.trianglesAfter);
});

test("メッシュの頂点とポリゴンのほかは、何も変わらない", async () => {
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
  assert.match(verify(source, moved).problems.join("\n"), /元に無い頂点/);
  const renamed = Buffer.from(file), marker = Buffer.from('"name":"skin"');
  renamed.write('"name":"skim"', renamed.indexOf(marker));
  assert.match(verify(source, renamed).problems.join("\n"), /設定が元と変わっています/);
});

test("設定の値がおかしいときは、エラーにする", async () => {
  const source = buildGlb(grid(4, 1));
  await assert.rejects(reduce(source, { ratio: 0 }), /割合/);
  await assert.rejects(reduce(source, { maxErrorMm: 0 }), /上限/);
  // verify も、ずれの上限が 0 以下なら、確かめを始めずにエラーにする。
  for (const key of ["maxErrorMm", "maxPosedErrorMm", "maxTextureShiftMm"]) for (const value of [0, -1]) assert.throws(() => verify(source, source, { [key]: value }), /上限/, `${key}=${value}`);
});

const BUMPS = (x, z) => Math.sin(x * 8) * Math.sin(z * 8) * 0.05;

test("上限より大きくずれたファイルは、確かめで見つかる", async () => {
  const source = buildGlb(grid(40, 1, BUMPS)), { file } = await reduce(source, { ratio: 0.05, maxErrorMm: 5, maxTextureShiftMm: 10 });
  assert.deepEqual(verify(source, file, { maxErrorMm: 5, maxTextureShiftMm: 10 }).problems, []);
  assert.match(verify(source, file, { maxErrorMm: 0.5, maxTextureShiftMm: 10 }).problems.join("\n"), /元の姿勢でのずれ/);
});

test("裏返ったポリゴンがあるファイルは、確かめで見つかる", async () => {
  const source = buildGlb(grid(20, 1)), { file } = await reduce(source, { ratio: 0.25 });
  const glb = parseGlb(file), accessor = glb.json.accessors[glb.json.meshes[0].primitives[0].indices], bytes = accessor.componentType === 5125 ? 4 : 2;
  // 最初のポリゴンの、2 つ目と 3 つ目の頂点を入れかえる。
  const start = file.length - glb.bin.length + (glb.json.bufferViews[accessor.bufferView].byteOffset ?? 0) + (accessor.byteOffset ?? 0), flippedFile = Buffer.from(file);
  file.copy(flippedFile, start + bytes, start + bytes * 2, start + bytes * 3);
  file.copy(flippedFile, start + bytes * 2, start + bytes, start + bytes * 2);
  assert.match(verify(source, flippedFile).problems.join("\n"), /裏返ったポリゴン/);
});

// 同じ形を横にずらした 2 つ目の部品を足す。Blender の書き出しと同じく、ポリゴンの並びと UV の accessor は 1 つ目と共有する。
function withTwin(file, shift, twin = {}) {
  const { json, bin } = parseGlb(file), first = json.meshes[0].primitives[0], source = json.accessors[first.attributes.POSITION];
  const positions = Float32Array.from(readNumbers({ json, bin }, first.attributes.POSITION), (value, i) => i % 3 === 0 ? value + shift : value), bytes = Buffer.from(positions.buffer);
  json.bufferViews.push({ buffer: 0, byteOffset: bin.length, byteLength: bytes.length });
  json.accessors.push({ ...source, bufferView: json.bufferViews.length - 1, min: [source.min[0] + shift, source.min[1], source.min[2]], max: [source.max[0] + shift, source.max[1], source.max[2]] });
  json.meshes.push({ name: "twin", primitives: [{ ...first, attributes: { ...first.attributes, POSITION: json.accessors.length - 1 }, ...twin }] });
  json.nodes.push({ name: "twin", mesh: 1 });
  json.scenes[0].nodes.push(json.nodes.length - 1);
  json.buffers[0].byteLength = bin.length + bytes.length;
  return packGlb(json, Buffer.concat([bin, bytes]));
}

test("複数の部品が同じ accessor を共有するファイル（Blender の書き出し）も、減らせる", async () => {
  const source = withTwin(buildGlb(grid(20, 1, BUMPS)), 2), { file, report } = await reduce(source, { ratio: 0.25, maxErrorMm: 2, maxTextureShiftMm: 4 });
  assert.deepEqual(verify(source, file, { maxErrorMm: 2, maxTextureShiftMm: 4 }).problems, []);
  assert.equal(report.parts.length, 2);
  for (const part of report.parts) assert.ok(part.trianglesAfter < part.trianglesBefore, part.name);
  const [one, two] = parseGlb(file).json.meshes.map(mesh => mesh.primitives[0]);
  assert.notEqual(one.indices, two.indices);
  assert.notEqual(one.attributes.TEXCOORD_0, two.attributes.TEXCOORD_0);
});

test("扱えない部品が、減らす部品と accessor を共有していても、扱えない部品のデータは変わらない", async () => {
  const LINES = 1, source = withTwin(buildGlb(grid(20, 1)), 2, { mode: LINES }), { file, report } = await reduce(source, { ratio: 0.25 });
  assert.deepEqual(verify(source, file).problems, []);
  assert.deepEqual(report.skipped.map(item => item.name), ["twin[0]"]);
  assert.ok(report.trianglesAfter < report.trianglesBefore);
  const before = parseGlb(source), after = parseGlb(file), lines = after.json.meshes[1].primitives[0], linesBefore = before.json.meshes[1].primitives[0];
  for (const [now, old] of [[lines.indices, linesBefore.indices], [lines.attributes.TEXCOORD_0, linesBefore.attributes.TEXCOORD_0], [lines.attributes.POSITION, linesBefore.attributes.POSITION]]) assert.ok(readElements(after, now).equals(readElements(before, old)));
});

test("正規表現の書き方がまちがっているときは、分かる文でエラーにする", async () => {
  await assert.rejects(reduce(buildGlb(grid(4, 1)), { skip: ["("] }), /正規表現/);
});

test("当てはまる名前が無い skip・parts・lockBones だけを返し、削減の結果は変えない", async () => {
  const source = buildGlb(tube(8, 8, 0.1, 1)), plain = await reduce(source, { ratio: 0.5 });
  const missing = await reduce(source, { ratio: 0.5, skip: ["nai1"], parts: [["nai2", 0.2]], lockBones: "nai3" });
  assert.deepEqual(missing.unmatched, [{ option: "skip", text: "nai1" }, { option: "parts", text: "nai2" }, { option: "lockBones", text: "nai3" }]);
  assert.ok(missing.file.equals(plain.file));
  // skip が優先されて使われない parts も、名前があれば当てはまったと扱う。
  const mixed = await reduce(source, { ratio: 0.5, skip: ["body", "nai"], parts: [["skin", 0.3]], lockBones: "^upper$" });
  assert.deepEqual(mixed.unmatched, [{ option: "skip", text: "nai" }]);
  assert.deepEqual(plain.unmatched, []);
});

test("メッシュ名そのものに完全一致する skip と parts が効く", async () => {
  const { report, unmatched } = await reduce(withTwin(buildGlb(grid(20, 1)), 2), { ratio: 0.25, skip: ["^body$"], parts: [["^twin$", 0.5]] });
  assert.deepEqual(report.parts.map(part => part.targetRatio), [1, 0.5]);
  assert.deepEqual(unmatched, []);
});

test("名前の無いメッシュは、表示用の仮の名前には完全一致しない", async () => {
  const { json, bin } = parseGlb(buildGlb(grid(20, 1)));
  delete json.meshes[0].name;
  const { report, unmatched } = await reduce(packGlb(json, bin), { ratio: 1, parts: [["^mesh0$", 0.25]] });
  assert.equal(report.parts[0].targetRatio, 1);
  assert.deepEqual(unmatched, [{ option: "parts", text: "^mesh0$" }]);
});

test("扱えずに対象から外れたプリミティブの名前も、当てはまる名前と数える", async () => {
  // 線のプリミティブ（扱えない）だけが、メッシュ名 twin とマテリアル名 lines を使う。
  const LINES = 1, source = withTwin(buildGlb(grid(20, 1), { materials: [{ name: "skin" }, { name: "lines" }] }), 2, { mode: LINES, material: 1 });
  const { unmatched, report } = await reduce(source, { ratio: 0.25, skip: ["^twin$"], parts: [["^lines$", 0.3]] });
  assert.deepEqual(report.skipped.map(item => item.name), ["twin[0]"]);
  assert.deepEqual(unmatched, []);
});

test("skip に合う部品は触らない（いくつでも書ける）", async () => {
  const source = withTwin(buildGlb(grid(20, 1)), 2), { report } = await reduce(source, { ratio: 0.25, skip: ["nothing", "^twin"] });
  assert.deepEqual(report.parts.map(part => part.trianglesAfter < part.trianglesBefore), [true, false]);
});
