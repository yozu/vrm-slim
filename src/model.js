// モデルの中から、ポリゴンを減らす単位（同じ頂点の並びを使う primitive の組）を取り出し、
// 頂点ごとの性質（表情で動くか、どのボーンに付くか）を数にする。
import { readNumbers } from "./glb.js";

const TRIANGLES = 4, POSITION_COMPONENTS = 3, INFLUENCES_PER_SET = 4;
// 表情の形で、この長さ（m）より動く頂点を「表情で動く頂点」とする。
const MORPH_MOVE_EPSILON = 1e-6;
const FINGER_BONE = /thumb|index|middle|ring|little/i;

// 位置（float 3 つ）のビット列が同じ頂点を、同じ番号にまとめる。UV や法線の切れ目で重なった頂点を見つけるのに使う。
export function weldKeys(positions) {
  const bits = new Uint32Array(positions.buffer, positions.byteOffset, positions.length), keys = new Uint32Array(positions.length / POSITION_COMPONENTS), seen = new Map();
  for (let v = 0; v < keys.length; v++) {
    const key = `${bits[v * 3]},${bits[v * 3 + 1]},${bits[v * 3 + 2]}`;
    let id = seen.get(key);
    if (id === undefined) seen.set(key, id = seen.size);
    keys[v] = id;
  }
  return keys;
}

// VRM 1.0 と 0.x の両方から、指のボーンの node、スプリングボーンのボーンの node、大きく曲がるボーン（指と目と腰のほかの人型のボーン）の node を集める。
// VRM でなければ、どれも空。
const NOT_LIMB_BONE = /eye|jaw|hips/i;
export function vrmNodes(json) {
  const fingers = new Set(), springs = new Set(), limbs = new Set(), extensions = json.extensions ?? {}, nodes = json.nodes ?? [];
  const valid = index => Number.isInteger(index) && index >= 0 && index < nodes.length;
  const addTree = (set, root) => {
    const stack = [root];
    while (stack.length) {
      const index = stack.pop();
      if (!valid(index) || set.has(index)) continue;
      set.add(index);
      stack.push(...nodes[index].children ?? []);
    }
  };
  const human = [...Object.entries(extensions.VRMC_vrm?.humanoid?.humanBones ?? {}).map(([name, bone]) => [name, bone?.node]), ...(extensions.VRM?.humanoid?.humanBones ?? []).map(bone => [bone.bone, bone.node])];
  for (const [name, node] of human) {
    if (!valid(node)) continue;
    if (FINGER_BONE.test(name)) fingers.add(node); else if (!NOT_LIMB_BONE.test(name)) limbs.add(node);
  }
  for (const spring of extensions.VRMC_springBone?.springs ?? []) for (const joint of spring.joints ?? []) if (valid(joint.node)) springs.add(joint.node);
  for (const group of extensions.VRM?.secondaryAnimation?.boneGroups ?? []) for (const root of group.bones ?? []) addTree(springs, root);
  return { fingers, springs, limbs };
}

// メッシュに付くスキン。同じメッシュを、ちがうスキンの node で使っているファイルは、ボーンを曲げた姿勢が 1 つに決まらないので扱わない。
function skinOfMesh(json, meshIndex) {
  const skins = new Set((json.nodes ?? []).filter(node => node?.mesh === meshIndex && node.skin !== undefined).map(node => node.skin));
  if (skins.size > 1) throw new Error(`mesh ${meshIndex} を、ちがうスキンの node が使っています。このファイルは扱えません`);
  if (!skins.size) return null;
  const skin = json.skins?.[[...skins][0]];
  if (!skin || !Array.isArray(skin.joints)) throw new Error(`mesh ${meshIndex} のスキンがありません`);
  return skin;
}

// 同じ accessor を、別の頂点の並びを持つ primitive が使っていたら、accessor を写して付けかえる（中身は同じデータを指したまま）。
// Blender の書き出しは、中身が同じ accessor を 1 つにまとめるので、形が同じプリミティブ（左右の対、複製）でこうなる。
// 分けておかないと、片方の頂点を減らしたときに、もう片方のデータまで変わってしまう。
// index は、primitive ごとに別の accessor にする。json はこの場で書きかわる（何度呼んでも同じ結果）。
export function separateSharedAccessors(json) {
  const owners = new Map(), copies = new Map();
  const claim = (holder, key, owner) => {
    const index = holder[key], first = owners.get(index);
    if (first === undefined) { owners.set(index, owner); return; }
    if (first === owner) return;
    let copy = copies.get(index + "|" + owner);
    if (copy === undefined) {
      json.accessors.push(structuredClone(json.accessors[index]));
      copies.set(index + "|" + owner, copy = json.accessors.length - 1);
      owners.set(copy, owner);
    }
    holder[key] = copy;
  };
  (json.meshes ?? []).forEach((mesh, meshIndex) => mesh.primitives.forEach((primitive, primitiveIndex) => {
    const position = primitive.attributes?.POSITION;
    if (position === undefined) return;
    const vertices = "points:" + position;
    owners.set(position, vertices);
    for (const name of Object.keys(primitive.attributes)) if (name !== "POSITION") claim(primitive.attributes, name, vertices);
    for (const target of primitive.targets ?? []) for (const name of Object.keys(target)) claim(target, name, vertices);
    if (primitive.indices !== undefined) claim(primitive, "indices", `triangles:${meshIndex}/${primitiveIndex}`);
  }));
}

const sortedEntries = object => Object.entries(object).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
const accessorsOf = primitive => [...Object.values(primitive.attributes ?? {}), ...(primitive.targets ?? []).flatMap(target => Object.values(target))];

// 頂点ごとのボーンと重み（JOINTS_n / WEIGHTS_n を全部）を、node の番号で持つ。
function readInfluences(glb, attributes, skin, vertexCount) {
  const sets = [];
  for (let n = 0; attributes["JOINTS_" + n] !== undefined && attributes["WEIGHTS_" + n] !== undefined; n++) sets.push([readNumbers(glb, attributes["JOINTS_" + n]), readNumbers(glb, attributes["WEIGHTS_" + n])]);
  if (!sets.length || !skin) return null;
  const perVertex = sets.length * INFLUENCES_PER_SET, nodes = new Int32Array(vertexCount * perVertex).fill(-1), weights = new Float32Array(vertexCount * perVertex);
  sets.forEach(([joints, values], n) => {
    for (let v = 0; v < vertexCount; v++) for (let k = 0; k < INFLUENCES_PER_SET; k++) {
      const weight = values[v * INFLUENCES_PER_SET + k];
      if (!(weight > 0)) continue;
      const node = skin.joints[joints[v * INFLUENCES_PER_SET + k]];
      if (node === undefined) throw new Error("ボーンの番号がスキンの外を指しています");
      nodes[v * perVertex + n * INFLUENCES_PER_SET + k] = node;
      weights[v * perVertex + n * INFLUENCES_PER_SET + k] = weight;
    }
  });
  return { perVertex, nodes, weights, skin };
}

// 同じ POSITION を使う primitive を 1 組にする。組の中では、頂点のデータ（属性と表情の形）が全部同じでなければならない。
// 先に separateSharedAccessors を掛けるので、glb.json が書きかわることがある。
export function vertexGroups(glb) {
  const { json } = glb, groups = new Map(), skipped = [];
  separateSharedAccessors(json);
  (json.meshes ?? []).forEach((mesh, meshIndex) => mesh.primitives.forEach((primitive, primitiveIndex) => {
    const meshName = mesh.name ?? "mesh" + meshIndex, label = `${meshName}[${primitiveIndex}]`, position = primitive.attributes?.POSITION, material = json.materials?.[primitive.material]?.name ?? "";
    // 名前の指定（skip・parts）を当てる名前。メッシュ名、番号の付いた表示名、マテリアル名。名前の無いメッシュの仮の名前は、表示名にだけ使う。
    const names = [mesh.name ?? label, label, material];
    const skip = reason => skipped.push({ label, names, meshIndex, primitiveIndex, reason });
    if ((primitive.mode ?? TRIANGLES) !== TRIANGLES) return skip("三角形の面ではない");
    if (primitive.indices === undefined) return skip("頂点の並びの表（index）が無い");
    if (position === undefined) return skip("位置が無い");
    // 項目の順がちがうだけなら、同じ並びとして扱う。
    const layout = JSON.stringify([sortedEntries(primitive.attributes), (primitive.targets ?? []).map(sortedEntries)]);
    let group = groups.get(position);
    if (!group) groups.set(position, group = { position, layout, meshIndex, attributes: primitive.attributes, targets: primitive.targets ?? [], primitives: [] });
    if (group.layout !== layout) throw new Error(`${label}: 位置は同じなのに、ほかの属性や表情の形がちがう primitive があります`);
    group.primitives.push({ label, names, meshIndex, primitiveIndex, primitive, material });
  }));
  // 飛ばす primitive と頂点のデータを共有する組は、頂点を詰められないので丸ごと触らない。
  const frozen = new Set(skipped.flatMap(item => accessorsOf(json.meshes[item.meshIndex].primitives[item.primitiveIndex])));
  for (const [position, group] of [...groups]) {
    if (![...Object.values(group.attributes), ...group.targets.flatMap(target => Object.values(target))].some(index => frozen.has(index))) continue;
    for (const item of group.primitives) skipped.push({ ...item, reason: "扱えない primitive と頂点のデータを共有している" });
    groups.delete(position);
  }
  return { groups: [...groups.values()], skipped };
}

// 組の頂点のデータを読み、頂点ごとの性質を作る。
export function loadGroup(glb, group, nodes = vrmNodes(glb.json)) {
  const { json } = glb, accessor = json.accessors[group.position];
  if (accessor.type !== "VEC3" || accessor.componentType !== 5126) throw new Error("位置が float の VEC3 ではありません");
  const positions = readNumbers(glb, group.position), vertexCount = accessor.count, label = group.primitives[0].label;
  if (!positions.every(Number.isFinite)) throw new Error(`${label}: 位置に、数でない値があります`);
  for (const index of [...Object.values(group.attributes), ...group.targets.flatMap(target => Object.values(target))]) if (json.accessors[index].count !== vertexCount) throw new Error(`${label}: accessor ${index} の頂点の数が、位置の頂点の数と合いません`);
  const morphs = group.targets.map(target => target.POSITION === undefined ? null : readNumbers(glb, target.POSITION));
  const morphMoved = new Uint8Array(vertexCount);
  for (const deltas of morphs) if (deltas) for (let v = 0; v < vertexCount; v++) if (Math.hypot(deltas[v * 3], deltas[v * 3 + 1], deltas[v * 3 + 2]) > MORPH_MOVE_EPSILON) morphMoved[v] = 1;
  const influences = readInfluences(glb, group.attributes, skinOfMesh(json, group.meshIndex), vertexCount);
  const finger = new Uint8Array(vertexCount), spring = new Uint8Array(vertexCount), blended = new Uint8Array(vertexCount);
  if (influences) for (let v = 0; v < vertexCount; v++) {
    let bones = 0;
    for (let k = 0; k < influences.perVertex; k++) {
      const node = influences.nodes[v * influences.perVertex + k];
      if (node < 0) continue;
      bones++;
      if (nodes.fingers.has(node)) finger[v] = 1;
      if (nodes.springs.has(node)) spring[v] = 1;
    }
    blended[v] = bones > 1 ? 1 : 0;
  }
  return {
    ...group, vertexCount, positions, morphs, morphMoved, influences, finger, spring, blended,
    normals: group.attributes.NORMAL === undefined ? null : readNumbers(glb, group.attributes.NORMAL),
    uvs: group.attributes.TEXCOORD_0 === undefined ? null : readNumbers(glb, group.attributes.TEXCOORD_0),
    indices: group.primitives.map(item => {
      const indices = Uint32Array.from(readNumbers(glb, item.primitive.indices));
      if (indices.length % 3) throw new Error(`${item.label}: 頂点の並びの表（index）の数が、3 の倍数ではありません`);
      if (indices.some(v => v >= vertexCount)) throw new Error(`${item.label}: 頂点の並びの表（index）が、無い頂点を指しています`);
      return indices;
    })
  };
}

export function triangleCount(json) {
  let total = 0;
  for (const mesh of json.meshes ?? []) for (const primitive of mesh.primitives) if ((primitive.mode ?? TRIANGLES) === TRIANGLES && primitive.indices !== undefined) total += Math.floor(json.accessors[primitive.indices].count / 3);
  return total;
}
