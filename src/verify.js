// 減らした後のファイルを、元のファイルと突き合わせて確かめる。減らす処理とは別の道筋で調べる。
import { parseGlb, readElements, readNumbers, accessorShape } from "./glb.js";
import { vertexGroups, loadGroup, weldKeys, vrmNodes } from "./model.js";
import { compareSurfaces, measure, flipped, partnerReach, VERIFY_DENSITY } from "./distance.js";
import { shapeStates, textureField, worstByKind } from "./states.js";
import { defaults, checkLimits } from "./reduce.js";

// 減らすときに使った種（1 から）と重ならない種で、姿勢を作って測り直す。
const VERIFY_SEED_START = 101;

// ポリゴンの並びと頂点のデータ以外（ボーン・マテリアル・テクスチャ・VRM の設定など）が、元と 1 文字も変わっていないこと。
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
    if (!other || JSON.stringify(restA) !== JSON.stringify(restB) || (Buffer.isBuffer(a) ? !Buffer.isBuffer(b) || !a.equals(b) : a !== b)) problems.push(`テクスチャ ${i} が元と変わっています`);
  });
  if ((before.json.accessors ?? []).length !== (after.json.accessors ?? []).length) return problems.push("accessor の数が変わっています");
  // メッシュの頂点とポリゴン以外のデータ（ボーンの逆行列、アニメーションなど）は、中身が同じこと。
  const mesh = new Set();
  for (const item of before.json.meshes ?? []) for (const primitive of item.primitives) { if (primitive.indices !== undefined) mesh.add(primitive.indices); Object.values(primitive.attributes ?? {}).forEach(index => mesh.add(index)); (primitive.targets ?? []).forEach(target => Object.values(target).forEach(index => mesh.add(index))); }
  before.json.accessors.forEach((_, index) => { if (!mesh.has(index) && !readElements(before, index).equals(readElements(after, index))) problems.push(`accessor ${index}（メッシュ以外のデータ）が変わっています`); });
}

// 頂点 1 つ分のデータ（位置・法線・UV・ボーン・重み・表情の形の全部）を、1 本のバイト列にまとめる。
function vertexRecords(glb, group) {
  const sources = [...Object.keys(group.attributes).sort().map(name => group.attributes[name]), ...group.targets.flatMap(target => Object.keys(target).sort().map(name => target[name]))]
    .map(index => ({ bytes: readElements(glb, index), size: accessorShape(glb.json.accessors[index]).elementBytes }));
  const count = glb.json.accessors[group.position].count, records = new Array(count);
  for (let v = 0; v < count; v++) records[v] = Buffer.concat(sources.map(({ bytes, size }) => bytes.subarray(v * size, (v + 1) * size))).toString("latin1");
  return records;
}

// 片側にしかポリゴンが無い辺（開いたふち）を、位置でまとめた頂点の番号の組で返す。
function openEdges(positions, indices) {
  const keys = weldKeys(positions), count = new Map();
  for (let t = 0; t < indices.length; t += 3) for (let k = 0; k < 3; k++) {
    const a = keys[indices[t + k]], b = keys[indices[t + (k + 1) % 3]], key = a < b ? a + "," + b : b + "," + a;
    count.set(key, (count.get(key) ?? 0) + 1);
  }
  return { keys, edges: [...count].filter(([, n]) => n === 1).map(([key]) => key.split(",").map(Number)) };
}

// limits は reduce に渡した設定と同じもの（ずれの上限と、姿勢の数・角度）。
// 元の姿勢・表情・テクスチャのずれが上限を超えていれば problems に、ここで新しく作った姿勢でのずれが超えていれば warnings に入れる。
export function verify(beforeFile, afterFile, userLimits = {}) {
  const limits = { ...defaults, ...userLimits };
  checkLimits(limits);
  const before = parseGlb(beforeFile), after = parseGlb(afterFile), problems = [], warnings = [], parts = [];
  // vertexGroups は、複数のプリミティブが共有する accessor を分ける（reduce と同じ決まりで）。設定を比べるのは、その後。
  const groupsBefore = vertexGroups(before).groups, groupsAfter = vertexGroups(after).groups;
  sameSettings(before, after, problems);
  if (groupsBefore.length !== groupsAfter.length) problems.push("頂点の組の数が変わっています");
  else groupsBefore.forEach((group, g) => {
    const old = loadGroup(before, group), now = loadGroup(after, groupsAfter[g]);
    // 残った頂点が、どれも元の頂点とまったく同じデータで、元の順のまま並んでいること。
    const oldRecords = vertexRecords(before, group), newRecords = vertexRecords(after, groupsAfter[g]), origin = new Int32Array(now.vertexCount);
    let cursor = 0, moved = 0;
    for (let v = 0; v < now.vertexCount; v++) { while (cursor < oldRecords.length && oldRecords[cursor] !== newRecords[v]) cursor++; if (cursor >= oldRecords.length) { moved++; origin[v] = 0; } else origin[v] = cursor++; }
    if (moved) problems.push(`${group.primitives[0].label}: 元に無い頂点、または順番の変わった頂点が ${moved} 個あります`);
    const states = shapeStates(before, old, vrmNodes(before.json), limits, VERIFY_SEED_START);
    group.primitives.forEach((item, p) => {
      const source = old.indices[p], reduced = now.indices[p], mapped = Uint32Array.from(reduced, v => origin[v]);
      let degenerate = 0;
      for (let t = 0; t < reduced.length; t += 3) if (reduced[t] === reduced[t + 1] || reduced[t + 1] === reduced[t + 2] || reduced[t] === reduced[t + 2]) degenerate++;
      // 新しいすき間: 減らした後の開いたふちの辺で、元のふちの頂点ではない頂点を通るもの。
      const edgesBefore = openEdges(old.positions, source), borderPoints = new Set(edgesBefore.edges.flat());
      const edgesAfter = openEdges(old.positions, mapped), gaps = edgesAfter.edges.filter(([a, b]) => !borderPoints.has(a) || !borderPoints.has(b)).length;
      if (degenerate) problems.push(`${item.label}: つぶれたポリゴンが ${degenerate} 個あります`);
      if (gaps) problems.push(`${item.label}: 新しいすき間が ${gaps} 本あります`);
      const part = { name: item.label, material: item.material, trianglesBefore: source.length / 3, trianglesAfter: reduced.length / 3, degenerate, gaps };
      parts.push(part);
      if (moved) return;
      // 測り方（細かさ・相手を探す広さ）は、reduce の仕上げと同じにする。ボーンを曲げた姿勢だけは、reduce とは別の種で作っている。
      const [still, ...moving] = states, toMm = still.toMm, textureLimit = limits.maxTextureShiftMm / toMm;
      const compared = compareSurfaces(old.positions, source, mapped, { field: textureField(old, source), density: VERIFY_DENSITY, restLimit: still.limit, textureLimit, reach: partnerReach(still.limit, textureLimit) });
      const results = [{ kind: "rest", toMm, ...compared.rest }, ...moving.map(state => ({ kind: state.kind, toMm: state.toMm, ...measure(state.positions, compared.pairs, state.limit, state.together) }))];
      if (compared.texture) results.push({ kind: "texture", toMm, ...compared.texture });
      const over = kind => results.some(result => result.kind === kind && result.offenders.size);
      Object.assign(part, worstByKind(results), { flipped: flipped(old.positions, weldKeys(old.positions), source, mapped).count });
      if (part.flipped) problems.push(`${item.label}: 裏返ったポリゴンが ${part.flipped} 個あります`);
      for (const [kind, label, limit, list] of [["rest", "元の姿勢でのずれ", limits.maxErrorMm, problems], ["morph", "表情を付けた形でのずれ", limits.maxErrorMm, problems], ["texture", "テクスチャのずれ", limits.maxTextureShiftMm, problems], ["posed", "ボーンを曲げた姿勢でのずれ", limits.maxPosedErrorMm, warnings]])
        if (over(kind)) list.push(`${item.label}: ${label}が、上限の ${limit}mm を超えています（測った最大は ${part[kind + "Mm"].toFixed(2)}mm${kind === "texture" ? " 以上" : ""}）`);
    });
  });
  return { ok: problems.length === 0, problems, warnings, parts };
}
