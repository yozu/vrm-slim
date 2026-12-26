// ポリゴンを減らす本体。頂点の位置・法線・UV・ボーンの重み・表情の形は 1 つも書きかえず、
// 「どの頂点を結んでポリゴンにするか」だけを作り直し、使われなくなった頂点を取り除く。
import { MeshoptSimplifier } from "meshoptimizer/simplifier";
import { parseGlb, packGlb, readElements, pickElements, indexBytes, accessorShape, rebuild, TARGET_VERTICES, TARGET_INDICES } from "./glb.js";
import { vertexGroups, loadGroup, vrmNodes, weldKeys, triangleCount } from "./model.js";
import { surface, compareSurfaces, measure, flipped, partnerReach, VERIFY_DENSITY } from "./distance.js";
import { shapeStates, textureField, worstByKind } from "./states.js";

const MILLIMETERS = 1000, POSITION_STRIDE = 3, LOCK = 1;
// meshoptimizer に渡せる属性は 32 個まで。法線 3 と UV 2 を引いた残りをボーンの重みに使う。
const MAX_ATTRIBUTES = 32, NORMAL_COMPONENTS = 3, UV_COMPONENTS = 2;

export const defaults = {
  // 残すポリゴンの割合（プリミティブごと）。誤差の上限に先に当たれば、そこで止まる。
  ratio: 0.5,
  // 立った姿勢での、元の面からのずれの上限（mm）。見た目を守る一番の設定。
  maxErrorMm: 0.5,
  // ボーンを曲げた姿勢での、元の面からのずれの上限（mm）。
  maxPosedErrorMm: 1.5,
  // テクスチャが面の上でずれる量の上限（mm）。
  maxTextureShiftMm: 1,
  // ずれを測る姿勢の数と、ボーン 1 本を回す角度の幅（度）。姿勢は種から決まり、毎回同じになる。
  poses: 12,
  poseDegrees: [20, 60],
  // 人型のボーン（VRM の腕・脚・首・背ボーンなど）を 1 本ずつ曲げて測るときの角度。0 なら測らない。
  bendDegrees: 110,
  // プリミティブを 1 つ始めるたびに呼ぶ関数（進み具合を出すため）。
  onProgress: null,
  // 「測って、ずれた所を固定して、減らし直す」をくり返す回数の上限。
  rounds: 24,
  // 属性のちがいを、位置のずれ（m）に換算するときの重さ。大きいほど、その属性が変わる所（影の境目・テクスチャの境目・関節）を残す。
  attributeWeights: { normal: 0.002, uv: 0.01, bone: 0.01 },
  // 表情で動く頂点を固定する。固定しなくても、表情を 1 つずつ付けた形でずれを測り、上限を守る。
  lockMorph: false,
  // 指のボーンに付く頂点を固定する。
  lockFingers: true,
  // 名前がこの正規表現に合うボーンに付く頂点を固定する。
  lockBones: null,
  // 名前（メッシュ名かマテリアル名）がこの正規表現に合うプリミティブは触らない。
  skip: null,
  // プリミティブごとの割合。[[正規表現, 割合], ...]。先に合った物を使う。
  parts: []
};

// ほかのプリミティブと同じ位置にある頂点（プリミティブどうしの境目）を見つける。別々に減らしてもすき間が出ないよう固定する。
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

// 法線・UV・ボーンの重み（重みの合計が大きいボーンから順）を、頂点ごとの 1 行にまとめる。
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
  const pattern = options.lockBones ? toPattern(options.lockBones) : null, influences = group.influences;
  for (let v = 0; v < group.vertexCount; v++) {
    let named = false;
    if (pattern && influences) for (let k = 0; k < influences.perVertex && !named; k++) { const node = influences.nodes[v * influences.perVertex + k]; named = node >= 0 && pattern.test(json.nodes[node].name ?? ""); }
    const reasons = { morph: options.lockMorph && group.morphMoved[v], finger: options.lockFingers && group.finger[v], bone: named, border: border[v] };
    for (const key of Object.keys(reasons)) if (reasons[key]) { counts[key]++; locks[v] = LOCK; }
  }
  return { locks, counts };
}

// 同じ位置に重なった頂点（UV や法線の切れ目）も 1 つの頂点として、頂点ごとの「辺でつながった頂点」の表を作る。
function neighbours(positions, source) {
  const keys = weldKeys(positions), members = new Map(), linked = new Map();
  for (const v of new Set(source)) { const list = members.get(keys[v]); if (list) list.push(v); else members.set(keys[v], [v]); }
  const link = (a, b) => { const set = linked.get(keys[a]); if (set) set.add(keys[b]); else linked.set(keys[a], new Set([keys[b]])); };
  for (let t = 0; t < source.length; t += 3) for (let k = 0; k < 3; k++) { link(source[t + k], source[t + (k + 1) % 3]); link(source[t + (k + 1) % 3], source[t + k]); }
  return { keys, twins: v => members.get(keys[v]), around: v => [...linked.get(keys[v]) ?? []].flatMap(key => members.get(key)) };
}

// ずれを測る所の細かさ（ポリゴンの 1 辺を何等分するか）。まず粗く測って固定する頂点を決め、収まったら細かく測って仕上げる。
// 細かい方は、でき上がりの確かめ（verify）と同じ細かさ。
const COARSE_DENSITY = 3;
// ボーンを曲げた姿勢の上限には、この余裕を掛けて守る。確かめのときに別の姿勢で測っても、上限に収まりやすくするため。
const POSED_MARGIN = 0.8;

// 1 回減らした結果を測り、上限を超えた所を返す。
function examine(source, indices, group, mesh, original, states, texture, density) {
  const [still, ...moving] = states;
  const compared = compareSurfaces(group.positions, source, indices, { original, field: texture?.field, density, restLimit: still.limit, textureLimit: texture?.limit, reach: partnerReach(still.limit, texture?.limit) });
  const results = [{ kind: "rest", toMm: still.toMm, ...compared.rest }, ...moving.map(state => ({ kind: state.kind, toMm: state.toMm, ...measure(state.positions, compared.pairs, state.limit, state.together) }))];
  if (texture) results.push({ kind: "texture", toMm: texture.toMm, ...compared.texture });
  // 超えた所の「元の面の側の頂点」。これを残せば、その所の形は元に戻る。
  const restore = new Set(results.flatMap(result => [...result.offenders]));
  // 裏返ったポリゴンの頂点は、もう残っている頂点なので、そのまわりの頂点を残して形を戻す。
  const surround = flipped(group.positions, mesh.keys, source, indices).offenders;
  return { results, restore, surround };
}

// 目標までを何段かに分けるときの、1 段で残す割合。
const STEP_RATIO = 0.75;

// 元の数から目標の数までの、段ごとの目標（ポリゴンの数 × 3）。
function ladder(sourceLength, target) {
  const steps = [];
  for (let length = sourceLength * STEP_RATIO; length > target; length *= STEP_RATIO) steps.push(Math.floor(length / 3) * 3);
  return [...steps, target];
}

// 目標の数まで減らし、元の形からのずれを全部の姿勢で測る。上限を超えた所は、その所の元の頂点を固定して減らし直す。
// これを、どの姿勢でも上限に収まるまでくり返す。収まらなければ、そのプリミティブは減らさない。
// いきなり目標まで減らすと、あちこちが大きくずれて、要らない頂点まで固定してしまう。
// そこで、少しだけ減らす段から始めて、固定した頂点を引きついだまま、段ごとに目標へ近づける。
function simplifyWithinLimits(source, group, attributes, baseLocks, target, states, texture, rounds) {
  const original = surface(group.positions, source), mesh = neighbours(group.positions, source);
  const table = attributes ?? { table: new Float32Array(group.vertexCount), stride: 1, weights: [0] };
  // meshoptimizer に渡す誤差の上限は、形のずれの上限と同じ値。この誤差は見積もりで、実際のずれと合わないことがあるので、下で実際に測る。
  const locks = Uint8Array.from(baseLocks);
  let best = { indices: source, measured: worstByKind([]), rounds: 0 }, used = 0;
  for (const stepTarget of ladder(source.length, target)) {
    let reached = null, density = COARSE_DENSITY;
    for (let round = 1; round <= rounds; round++) {
      const [indices] = MeshoptSimplifier.simplifyWithAttributes(source, group.positions, POSITION_STRIDE, table.table, table.stride, table.weights, locks, stepTarget, states[0].limit, ["ErrorAbsolute"]);
      used++;
      if (indices.length >= best.indices.length) break;
      let { results, restore, surround } = examine(source, indices, group, mesh, original, states, texture, density);
      // 粗い測り方で収まったら、細かい測り方に切りかえて測り直す。
      if (!restore.size && !surround.size && density !== VERIFY_DENSITY) ({ results, restore, surround } = examine(source, indices, group, mesh, original, states, texture, density = VERIFY_DENSITY));
      if (!restore.size && !surround.size) { reached = { indices, measured: worstByKind(results), rounds: used }; break; }
      // 固定する頂点を足す。足す頂点が無ければ（もう全部固定してあるのに超えているなら）、そのまわりの頂点まで広げる。
      let added = 0;
      const lock = v => { for (const twin of mesh.twins(v)) if (!locks[twin]) { locks[twin] = LOCK; added++; } };
      for (const v of restore) lock(v);
      for (const v of surround) for (const near of mesh.around(v)) lock(near);
      if (!added) for (const v of restore) for (const near of mesh.around(v)) lock(near);
      if (!added) break;
    }
    // この段で前より減らせなければ、先の段でも減らせない。
    if (!reached) break;
    best = reached;
    // 段の目標に届かなかったなら、もう減らせる所が残っていない。
    if (reached.indices.length > stepTarget) break;
  }
  return best;
}

// 名前に当てる正規表現を作る（大文字と小文字は区別しない）。書き方がまちがっていれば、分かる文でエラーにする。
function toPattern(text) {
  try { return new RegExp(text, "i"); } catch { throw new Error("正規表現の書き方が正しくありません: " + text); }
}

// プリミティブごとの「残す割合」を返す関数を作る。skip に合うプリミティブは 1（触らない）。
function ratioChooser(options) {
  const skips = [options.skip ?? []].flat().map(toPattern), parts = options.parts.map(([text, ratio]) => [toPattern(text), ratio]);
  return ({ names }) => {
    if (skips.some(skip => names.some(name => skip.test(name)))) return 1;
    for (const [match, ratio] of parts) if (names.some(name => match.test(name))) return ratio;
    return options.ratio;
  };
}

// 当てはまる名前が 1 つも無い指定を返す（名前の打ち間違いに気づけるように）。実際に当てるときと同じ名前で調べる。
// primitives には、扱えずに対象から外れたプリミティブも入れる。
function unmatchedPatterns(primitives, json, options) {
  const primitiveNames = primitives.flatMap(item => item.names);
  const checks = [...[options.skip ?? []].flat().map(text => ["skip", text, primitiveNames]), ...options.parts.map(([text]) => ["parts", text, primitiveNames])];
  if (options.lockBones) checks.push(["lockBones", options.lockBones, (json.skins ?? []).flatMap(skin => skin.joints.map(node => json.nodes[node]?.name ?? ""))]);
  return checks.filter(([, text, names]) => { const pattern = toPattern(text); return !names.some(name => pattern.test(name)); }).map(([option, text]) => ({ option, text }));
}

// ずれの上限が、どれも 0 より大きい数であることを確かめる。減らすときも、確かめるときも、始める前に使う。
export function checkLimits(options) {
  if (!(options.maxErrorMm > 0 && options.maxPosedErrorMm > 0 && options.maxTextureShiftMm > 0)) throw new Error("ずれの上限は 0 より大きい数にしてください");
}

// file: GLB / VRM のバイト列。返り値: { file: 減らした後のバイト列, report, unmatched: 当てはまる名前が無かった指定 [{ option, text }] }。
export async function reduce(file, userOptions = {}) {
  const options = { ...defaults, ...userOptions };
  checkLimits(options);
  for (const ratio of [options.ratio, ...options.parts.map(part => part[1])]) if (!(ratio > 0 && ratio <= 1)) throw new Error("残す割合は 0 より大きく 1 以下にしてください");
  const ratioFor = ratioChooser(options);
  await MeshoptSimplifier.ready;
  const glb = parseGlb(file), nodes = vrmNodes(glb.json), before = triangleCount(glb.json);
  const { groups, skipped } = vertexGroups(glb), loaded = groups.map(group => loadGroup(glb, group, nodes)), borders = sharedBorders(loaded);
  const unmatched = unmatchedPatterns([...groups.flatMap(group => group.primitives), ...skipped], glb.json, options);
  const rewrites = new Map(), parts = [], remaps = [];
  loaded.forEach((group, g) => {
    const attributes = attributeTable(group, options.attributeWeights), { locks, counts } = lockedVertices(group, borders[g], options, glb.json);
    const states = shapeStates(glb, group, nodes, options, 1, POSED_MARGIN);
    const results = group.primitives.map((item, p) => {
      const source = group.indices[p], ratio = ratioFor(item), target = Math.floor(source.length / 3 * ratio) * 3;
      const field = textureField(group, source), texture = field && { field, limit: options.maxTextureShiftMm / states[0].toMm, toMm: states[0].toMm };
      options.onProgress?.({ part: item.label, triangles: source.length / 3, index: parts.length });
      const result = ratio < 1 && source.length > 3 ? simplifyWithinLimits(source, group, attributes, locks, target, states, texture, options.rounds) : { indices: source, measured: worstByKind([]) };
      parts.push({
        name: item.label, material: item.material, trianglesBefore: source.length / 3, trianglesAfter: result.indices.length / 3, targetRatio: ratio,
        rounds: result.rounds ?? 0, group: g, ...result.measured
      });
      return result.indices;
    });
    // 組の中で 1 回でも使われる頂点だけを、元の順のまま残す。
    const used = new Uint8Array(group.vertexCount);
    for (const indices of results) for (const v of indices) used[v] = 1;
    const kept = [], newIndex = new Int32Array(group.vertexCount).fill(-1);
    for (let v = 0; v < group.vertexCount; v++) if (used[v]) { newIndex[v] = kept.length; kept.push(v); }
    remaps.push({ position: group.position, kept, vertexCountBefore: group.vertexCount, locked: counts });
    const vertexAccessors = new Set([...Object.values(group.attributes), ...group.targets.flatMap(target => Object.values(target))]);
    for (const index of vertexAccessors) {
      if (rewrites.has(index)) throw new Error(`accessor ${index} を、別の頂点の並びでも使っています`);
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
  return { file: packed, report, remaps, unmatched };
}
