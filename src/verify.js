// 減らした後のファイルを、元のファイルと突き合わせて確かめる。減らす処理とは別の道筋で調べる。
import { parseGlb, readElements, readNumbers, accessorShape } from "./glb.js";
import { vertexGroups, loadGroup, weldKeys } from "./model.js";
import { correspond, measure, textureShift } from "./distance.js";
import { shapeStates, textureField, worstByKind } from "./states.js";
import { defaults } from "./reduce.js";

const MILLIMETERS = 1000;
// 計算の丸めの分だけ、上限との比べをゆるめる（mm）。
const TOLERANCE_MM = 0.001;
// 絵のずれを測るとき、相手を探す広さを、上限の何倍にするか（上限を超えた所の大きさも報告できるように、上限より広く探す）。
const TEXTURE_REACH_PER_LIMIT = 3;
// 減らすときに使った種（1 から）と重ならない種で、姿勢を作って測り直す。
const VERIFY_SEED_START = 101;

// 三角の並びと点のデータ以外（骨・材質・絵・VRM の設定など）が、元と 1 文字も変わっていないこと。
function sameSettings(before, after, problems) {
  const strip = json => { const { accessors, bufferViews, buffers, images, ...rest } = json; return JSON.stringify(rest); };
  if (strip(before.json) !== strip(after.json)) {
    const changed = Object.keys({ ...before.json, ...after.json }).filter(key => !["accessors", "bufferViews", "buffers", "images"].includes(key) && JSON.stringify(before.json[key]) !== JSON.stringify(after.json[key]));
    problems.push("設定が元と変わっています: " + changed.join(", "));
  }
  const image = (glb, entry) => { if (entry.bufferView === undefined) return entry.uri; const view = glb.json.bufferViews[entry.bufferView]; return glb.bin.subarray(view.byteOffset ?? 0, (view.byteOffset ?? 0) + view.byteLength); };
  (before.json.images ?? []).forEach((entry, i) => {
    const other = after.json.images?.[i], a = image(before, entry), b = other && image(after, other);
    const { bufferView: _a, ...restA } = entry, { bufferView: _b, ...restB } = other ?? {};
    if (!other || JSON.stringify(restA) !== JSON.stringify(restB) || (Buffer.isBuffer(a) ? !Buffer.isBuffer(b) || !a.equals(b) : a !== b)) problems.push(`絵 ${i} が元と変わっています`);
  });
  if ((before.json.accessors ?? []).length !== (after.json.accessors ?? []).length) return problems.push("accessor の数が変わっています");
  // メッシュの点と三角以外のデータ（骨の逆行列、アニメーションなど）は、中身が同じこと。
  const mesh = new Set();
  for (const item of before.json.meshes ?? []) for (const primitive of item.primitives) { if (primitive.indices !== undefined) mesh.add(primitive.indices); Object.values(primitive.attributes ?? {}).forEach(index => mesh.add(index)); (primitive.targets ?? []).forEach(target => Object.values(target).forEach(index => mesh.add(index))); }
  before.json.accessors.forEach((_, index) => { if (!mesh.has(index) && !readElements(before, index).equals(readElements(after, index))) problems.push(`accessor ${index}（メッシュ以外のデータ）が変わっています`); });
}

// 点 1 つ分のデータ（位置・法線・UV・骨・重み・表情の形の全部）を、1 本のバイト列にまとめる。
function vertexRecords(glb, group) {
  const sources = [...Object.keys(group.attributes).sort().map(name => group.attributes[name]), ...group.targets.flatMap(target => Object.keys(target).sort().map(name => target[name]))]
    .map(index => ({ bytes: readElements(glb, index), size: accessorShape(glb.json.accessors[index]).elementBytes }));
  const count = glb.json.accessors[group.position].count, records = new Array(count);
  for (let v = 0; v < count; v++) records[v] = Buffer.concat(sources.map(({ bytes, size }) => bytes.subarray(v * size, (v + 1) * size))).toString("latin1");
  return records;
}

// 片側にしか三角が無い辺（開いたふち）を、位置でまとめた点の番号の組で返す。
function openEdges(positions, indices) {
  const keys = weldKeys(positions), count = new Map();
  for (let t = 0; t < indices.length; t += 3) for (let k = 0; k < 3; k++) {
    const a = keys[indices[t + k]], b = keys[indices[t + (k + 1) % 3]], key = a < b ? a + "," + b : b + "," + a;
    count.set(key, (count.get(key) ?? 0) + 1);
  }
  return { keys, edges: [...count].filter(([, n]) => n === 1).map(([key]) => key.split(",").map(Number)) };
}

// limits は reduce に渡した設定と同じもの（ずれの上限と、姿勢の数・角度）。
// 元の姿勢・表情・絵のずれが上限を超えていれば problems に、ここで新しく作った姿勢でのずれが超えていれば warnings に入れる。
export function verify(beforeFile, afterFile, userLimits = {}) {
  const limits = { ...defaults, ...userLimits };
  const before = parseGlb(beforeFile), after = parseGlb(afterFile), problems = [], warnings = [], parts = [];
  sameSettings(before, after, problems);
  const groupsBefore = vertexGroups(before).groups, groupsAfter = vertexGroups(after).groups;
  if (groupsBefore.length !== groupsAfter.length) problems.push("点の組の数が変わっています");
  else groupsBefore.forEach((group, g) => {
    const old = loadGroup(before, group), now = loadGroup(after, groupsAfter[g]);
    // 残った点が、どれも元の点とまったく同じデータで、元の順のまま並んでいること。
    const oldRecords = vertexRecords(before, group), newRecords = vertexRecords(after, groupsAfter[g]), origin = new Int32Array(now.vertexCount);
    let cursor = 0, moved = 0;
    for (let v = 0; v < now.vertexCount; v++) { while (cursor < oldRecords.length && oldRecords[cursor] !== newRecords[v]) cursor++; if (cursor >= oldRecords.length) { moved++; origin[v] = 0; } else origin[v] = cursor++; }
    if (moved) problems.push(`${group.primitives[0].label}: 元に無い点、または順番の変わった点が ${moved} 個あります`);
    const states = shapeStates(before, old, limits, VERIFY_SEED_START);
    group.primitives.forEach((item, p) => {
      const source = old.indices[p], reduced = now.indices[p], mapped = Uint32Array.from(reduced, v => origin[v]);
      let degenerate = 0;
      for (let t = 0; t < reduced.length; t += 3) if (reduced[t] === reduced[t + 1] || reduced[t + 1] === reduced[t + 2] || reduced[t] === reduced[t + 2]) degenerate++;
      // 新しいすき間: 減らした後の開いたふちの辺で、元のふちの点ではない点を通るもの。
      const edgesBefore = openEdges(old.positions, source), borderPoints = new Set(edgesBefore.edges.flat());
      const edgesAfter = openEdges(old.positions, mapped), gaps = edgesAfter.edges.filter(([a, b]) => !borderPoints.has(a) || !borderPoints.has(b)).length;
      if (degenerate) problems.push(`${item.label}: つぶれた三角が ${degenerate} 個あります`);
      if (gaps) problems.push(`${item.label}: 新しいすき間が ${gaps} 本あります`);
      const part = { name: item.label, material: item.material, trianglesBefore: source.length / 3, trianglesAfter: reduced.length / 3, degenerate, gaps };
      parts.push(part);
      if (moved) return;
      const pairs = correspond(old.positions, source, mapped), results = states.map(state => ({ kind: state.kind, ...measure(state.positions, pairs) }));
      const field = textureField(old, source), textureLimit = limits.maxTextureShiftMm / MILLIMETERS;
      if (field) results.push({ kind: "texture", ...textureShift(old.positions, field, source, mapped, undefined, textureLimit, textureLimit * TEXTURE_REACH_PER_LIMIT) });
      Object.assign(part, worstByKind(results));
      for (const [key, label, limit, list] of [["restMm", "元の姿勢でのずれ", limits.maxErrorMm, problems], ["morphMm", "表情を付けた形でのずれ", limits.maxErrorMm, problems], ["textureMm", "絵のずれ", limits.maxTextureShiftMm, problems], ["posedMm", "骨を曲げた姿勢でのずれ", limits.maxPosedErrorMm, warnings]])
        if (part[key] > limit + TOLERANCE_MM) list.push(`${item.label}: ${label}が ${part[key].toFixed(2)}mm で、上限の ${limit}mm を超えています`);
    });
  });
  return { ok: problems.length === 0, problems, warnings, parts };
}
