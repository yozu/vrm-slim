// 三角を減らす本体。点の位置・法線・UV・骨の重み・表情の形は 1 つも書きかえず、
// 「どの点を結んで三角にするか」だけを作り直し、使われなくなった点を取り除く。
import { MeshoptSimplifier } from "meshoptimizer/simplifier";
import { parseGlb, packGlb, readElements, pickElements, indexBytes, accessorShape, rebuild, TARGET_VERTICES, TARGET_INDICES } from "./glb.js";
import { vertexGroups, loadGroup, vrmNodes, weldKeys, triangleCount } from "./model.js";
import { surface, correspond, measure, textureShift } from "./distance.js";
import { shapeStates, textureField, worstByKind } from "./states.js";

const MILLIMETERS = 1000, POSITION_STRIDE = 3, LOCK = 1;
// meshoptimizer に渡せる属性は 32 個まで。法線 3 と UV 2 を引いた残りを骨の重みに使う。
const MAX_ATTRIBUTES = 32, NORMAL_COMPONENTS = 3, UV_COMPONENTS = 2;

export const defaults = {
  // 残す三角の割合（部品ごと）。誤差の上限に先に当たれば、そこで止まる。
  ratio: 0.5,
  // 立った姿勢での、元の面からのずれの上限（mm）。見た目を守る一番の設定。
  maxErrorMm: 0.5,
  // 骨を曲げた姿勢での、元の面からのずれの上限（mm）。
  maxPosedErrorMm: 1.5,
  // 絵（テクスチャ）が面の上でずれる量の上限（mm）。
  maxTextureShiftMm: 1,
  // ずれを測る姿勢の数と、骨 1 本を回す角度の幅（度）。姿勢は種から決まり、毎回同じになる。
  poses: 12,
  poseDegrees: [20, 60],
  // 「測って、ずれた所を固定して、減らし直す」をくり返す回数の上限。
  rounds: 12,
  // 属性のちがいを、位置のずれ（m）に換算するときの重さ。大きいほど、その属性が変わる所（影の境目・絵の境目・関節）を残す。
  attributeWeights: { normal: 0.002, uv: 0.01, bone: 0.01 },
  // 表情で動く点を固定する。固定しなくても、表情を 1 つずつ付けた形でずれを測り、上限を守る。
  lockMorph: false,
  // 指の骨に付く点を固定する。
  lockFingers: true,
  // 名前がこの正規表現に合う骨に付く点を固定する。
  lockBones: null,
  // 名前（メッシュ名か材質名）がこの正規表現に合う部品は触らない。
  skip: null,
  // 部品ごとの割合。[[正規表現, 割合], ...]。先に合った物を使う。
  parts: []
};

// ほかの部品と同じ位置にある点（部品どうしの境目）を見つける。別々に減らしてもすき間が出ないよう固定する。
function sharedBorders(loaded) {
  const owners = new Map();
  loaded.forEach((group, g) => {
    const bits = new Uint32Array(group.positions.buffer, group.positions.byteOffset, group.positions.length);
    group.indices.forEach((indices, p) => { for (const v of indices) { const key = `${bits[v * 3]},${bits[v * 3 + 1]},${bits[v * 3 + 2]}`, id = g + ":" + p, set = owners.get(key); if (!set) owners.set(key, new Set([id])); else set.add(id); } });
  });
  return loaded.map(group => {
    const bits = new Uint32Array(group.positions.buffer, group.positions.byteOffset, group.positions.length), border = new Uint8Array(group.vertexCount);
    for (let v = 0; v < group.vertexCount; v++) if ((owners.get(`${bits[v * 3]},${bits[v * 3 + 1]},${bits[v * 3 + 2]}`)?.size ?? 0) > 1) border[v] = 1;
    return border;
  });
}

// 法線・UV・骨の重み（重みの合計が大きい骨から順）を、点ごとの 1 行にまとめる。
function attributeTable(group, { normal: NORMAL_WEIGHT, uv: UV_WEIGHT, bone: BONE_WEIGHT }) {
  const columns = [], weights = [];
  if (group.normals) { for (let c = 0; c < NORMAL_COMPONENTS; c++) columns.push(v => group.normals[v * NORMAL_COMPONENTS + c]); weights.push(...new Array(NORMAL_COMPONENTS).fill(NORMAL_WEIGHT)); }
  if (group.uvs) { for (let c = 0; c < UV_COMPONENTS; c++) columns.push(v => group.uvs[v * UV_COMPONENTS + c]); weights.push(...new Array(UV_COMPONENTS).fill(UV_WEIGHT)); }
  const influences = group.influences, boneColumn = new Map();
  if (influences) {
    const totals = new Map();
    for (let i = 0; i < influences.nodes.length; i++) if (influences.nodes[i] >= 0) totals.set(influences.nodes[i], (totals.get(influences.nodes[i]) ?? 0) + influences.weights[i]);
    [...totals].sort((a, b) => b[1] - a[1]).slice(0, MAX_ATTRIBUTES - columns.length).forEach(([node]) => { boneColumn.set(node, columns.length + boneColumn.size); weights.push(BONE_WEIGHT); });
  }
  const stride = columns.length + boneColumn.size;
  if (!stride) return null;
  const table = new Float32Array(group.vertexCount * stride);
  for (let v = 0; v < group.vertexCount; v++) {
    columns.forEach((read, c) => { table[v * stride + c] = read(v); });
    if (influences) for (let k = 0; k < influences.perVertex; k++) {
      const column = boneColumn.get(influences.nodes[v * influences.perVertex + k]);
      if (column !== undefined) table[v * stride + column] += influences.weights[v * influences.perVertex + k];
    }
  }
  return { table, stride, weights };
}

function lockedVertices(group, border, options, json) {
  const locks = new Uint8Array(group.vertexCount), counts = { morph: 0, finger: 0, bone: 0, border: 0 };
  const pattern = options.lockBones ? new RegExp(options.lockBones, "i") : null, influences = group.influences;
  for (let v = 0; v < group.vertexCount; v++) {
    let named = false;
    if (pattern && influences) for (let k = 0; k < influences.perVertex && !named; k++) { const node = influences.nodes[v * influences.perVertex + k]; named = node >= 0 && pattern.test(json.nodes[node].name ?? ""); }
    const reasons = { morph: options.lockMorph && group.morphMoved[v], finger: options.lockFingers && group.finger[v], bone: named, border: border[v] };
    for (const key of Object.keys(reasons)) if (reasons[key]) { counts[key]++; locks[v] = LOCK; }
  }
  return { locks, counts };
}

// 同じ位置に重なった点（UV や法線の切れ目）も 1 つの点として、点ごとの「辺でつながった点」の表を作る。
function neighbours(positions, source) {
  const keys = weldKeys(positions), members = new Map(), linked = new Map();
  for (const v of new Set(source)) { const list = members.get(keys[v]); if (list) list.push(v); else members.set(keys[v], [v]); }
  const link = (a, b) => { const set = linked.get(keys[a]); if (set) set.add(keys[b]); else linked.set(keys[a], new Set([keys[b]])); };
  for (let t = 0; t < source.length; t += 3) for (let k = 0; k < 3; k++) { link(source[t + k], source[t + (k + 1) % 3]); link(source[t + (k + 1) % 3], source[t + k]); }
  return { twins: v => members.get(keys[v]), around: v => [...linked.get(keys[v]) ?? []].flatMap(key => members.get(key)) };
}

// meshoptimizer に渡す誤差の上限を、ずれの上限の何倍にするか。大きい方から順に試し、三角がいちばん少ない結果を取る。
// meshoptimizer の誤差は見積もりで、実際のずれと合わないことがある（開いたふちや、骨を曲げた姿勢）。だから下で実際に測る。
const ERROR_SCALES = [8, 4, 2, 1];

// 目標の数まで減らし、元の形からのずれを全部の姿勢で測る。上限を超えた所は、そのまわりの点を固定して減らし直す。
// これを、どの姿勢でも上限に収まるまでくり返す。収まらなければ、その部品は減らさない。
function simplifyWithinLimits(source, group, attributes, baseLocks, target, states, texture, rounds) {
  const original = surface(group.positions, source), mesh = neighbours(group.positions, source);
  const table = attributes ?? { table: new Float32Array(group.vertexCount), stride: 1, weights: [0] };
  let best = { indices: source, measured: worstByKind([]), rounds: 0 };
  for (const scale of ERROR_SCALES) {
    const locks = Uint8Array.from(baseLocks);
    for (let round = 1; round <= rounds; round++) {
      const [indices] = MeshoptSimplifier.simplifyWithAttributes(source, group.positions, POSITION_STRIDE, table.table, table.stride, table.weights, locks, target, states[0].limit * scale, ["ErrorAbsolute"]);
      if (indices.length >= best.indices.length) break;
      // 元の姿勢で「対応する所」の組を作り、その組の距離を姿勢ごとに測る。
      const pairs = correspond(group.positions, source, indices, original), results = states.map(state => ({ kind: state.kind, ...measure(state.positions, pairs, state.limit) }));
      if (texture) results.push({ kind: "texture", ...textureShift(group.positions, texture.field, source, indices, original, texture.limit) });
      const offenders = new Set(results.flatMap(result => [...result.offenders]));
      if (!offenders.size) { best = { indices, measured: worstByKind(results), rounds: round }; break; }
      // 超えた点と、そのとなりの点を固定する（重なった点も一緒に）。
      for (const v of offenders) for (const near of [...mesh.twins(v), ...mesh.around(v)]) locks[near] = LOCK;
    }
    if (best.indices.length <= target) break;
  }
  return best;
}

function ratioFor(item, options) {
  const names = [item.label, item.material];
  if (options.skip && names.some(name => new RegExp(options.skip, "i").test(name))) return 1;
  for (const [pattern, ratio] of options.parts) if (names.some(name => new RegExp(pattern, "i").test(name))) return ratio;
  return options.ratio;
}

// file: GLB / VRM のバイト列。返り値: { file: 減らした後のバイト列, report }。
export async function reduce(file, userOptions = {}) {
  const options = { ...defaults, ...userOptions };
  if (!(options.maxErrorMm > 0 && options.maxPosedErrorMm > 0 && options.maxTextureShiftMm > 0)) throw new Error("ずれの上限は 0 より大きい数にしてください");
  for (const ratio of [options.ratio, ...options.parts.map(part => part[1])]) if (!(ratio > 0 && ratio <= 1)) throw new Error("残す割合は 0 より大きく 1 以下にしてください");
  await MeshoptSimplifier.ready;
  const glb = parseGlb(file), nodes = vrmNodes(glb.json), before = triangleCount(glb.json);
  const { groups, skipped } = vertexGroups(glb), loaded = groups.map(group => loadGroup(glb, group, nodes)), borders = sharedBorders(loaded);
  const rewrites = new Map(), parts = [], remaps = [];
  loaded.forEach((group, g) => {
    const attributes = attributeTable(group, options.attributeWeights), { locks, counts } = lockedVertices(group, borders[g], options, glb.json);
    const states = shapeStates(glb, group, options);
    const results = group.primitives.map((item, p) => {
      const source = group.indices[p], ratio = ratioFor(item, options), target = Math.floor(source.length / 3 * ratio) * 3;
      const field = textureField(group, source), texture = field && { field, limit: options.maxTextureShiftMm / MILLIMETERS };
      const result = ratio < 1 && source.length > 3 ? simplifyWithinLimits(source, group, attributes, locks, target, states, texture, options.rounds) : { indices: source, measured: worstByKind([]) };
      parts.push({
        name: item.label, material: item.material, trianglesBefore: source.length / 3, trianglesAfter: result.indices.length / 3, targetRatio: ratio,
        rounds: result.rounds ?? 0, group: g, ...result.measured
      });
      return result.indices;
    });
    // 組の中で 1 回でも使われる点だけを、元の順のまま残す。
    const used = new Uint8Array(group.vertexCount);
    for (const indices of results) for (const v of indices) used[v] = 1;
    const kept = [], newIndex = new Int32Array(group.vertexCount).fill(-1);
    for (let v = 0; v < group.vertexCount; v++) if (used[v]) { newIndex[v] = kept.length; kept.push(v); }
    remaps.push({ position: group.position, kept, vertexCountBefore: group.vertexCount, locked: counts });
    const vertexAccessors = new Set([...Object.values(group.attributes), ...group.targets.flatMap(target => Object.values(target))]);
    for (const index of vertexAccessors) {
      if (rewrites.has(index)) throw new Error(`accessor ${index} を、別の点の並びでも使っています`);
      if (glb.json.accessors[index].count !== group.vertexCount) throw new Error(`accessor ${index} の点の数が、位置の点の数と合いません`);
      rewrites.set(index, { bytes: pickElements(readElements(glb, index), accessorShape(glb.json.accessors[index]).elementBytes, kept), count: kept.length, target: TARGET_VERTICES });
    }
    group.primitives.forEach((item, p) => {
      const packed = indexBytes(Array.from(results[p], v => newIndex[v]), kept.length);
      rewrites.set(item.primitive.indices, { bytes: packed.bytes, count: results[p].length, componentType: packed.componentType, target: TARGET_INDICES });
    });
  });
  const out = rebuild(glb, rewrites), packed = packGlb(out.json, out.bin);
  const report = {
    trianglesBefore: before, trianglesAfter: triangleCount(out.json),
    verticesBefore: remaps.reduce((sum, remap) => sum + remap.vertexCountBefore, 0), verticesAfter: remaps.reduce((sum, remap) => sum + remap.kept.length, 0),
    bytesBefore: file.length, bytesAfter: packed.length,
    options, parts, skipped: skipped.map(({ label, reason }) => ({ name: label, reason })),
    groups: remaps.map(({ position, kept, vertexCountBefore, locked }) => ({ position, verticesBefore: vertexCountBefore, verticesAfter: kept.length, locked }))
  };
  return { file: packed, report, remaps };
}
