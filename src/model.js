// モデルの中から、三角を減らす単位（同じ点の並びを使う primitive の組）を取り出し、
// 点ごとの性質（表情で動くか、どの骨に付くか）を数にする。
import { readNumbers } from "./glb.js";

const TRIANGLES = 4, POSITION_COMPONENTS = 3, INFLUENCES_PER_SET = 4;
// 表情の形で、この長さ（m）より動く点を「表情で動く点」とする。
const MORPH_MOVE_EPSILON = 1e-6;
const FINGER_BONE = /thumb|index|middle|ring|little/i;

// 位置（float 3 つ）のビット列が同じ点を、同じ番号にまとめる。UV や法線の切れ目で重なった点を見つけるのに使う。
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

// VRM 1.0 と 0.x の両方から、指の骨の node と、ゆれものの骨の node を集める。VRM でなければ空。
export function vrmNodes(json) {
  const fingers = new Set(), springs = new Set(), extensions = json.extensions ?? {};
  const children = index => json.nodes[index].children ?? [];
  const addTree = (set, index) => { if (set.has(index)) return; set.add(index); children(index).forEach(child => addTree(set, child)); };
  const bones = extensions.VRMC_vrm?.humanoid?.humanBones;
  if (bones) for (const [name, bone] of Object.entries(bones)) if (FINGER_BONE.test(name)) fingers.add(bone.node);
  for (const bone of extensions.VRM?.humanoid?.humanBones ?? []) if (FINGER_BONE.test(bone.bone)) fingers.add(bone.node);
  for (const spring of extensions.VRMC_springBone?.springs ?? []) for (const joint of spring.joints ?? []) springs.add(joint.node);
  for (const group of extensions.VRM?.secondaryAnimation?.boneGroups ?? []) for (const root of group.bones ?? []) addTree(springs, root);
  return { fingers, springs };
}

function skinOfMesh(json, meshIndex) {
  const node = json.nodes?.find(candidate => candidate.mesh === meshIndex && candidate.skin !== undefined);
  return node ? json.skins[node.skin] : null;
}

// 点ごとの骨と重み（JOINTS_n / WEIGHTS_n を全部）を、node の番号で持つ。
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
      if (node === undefined) throw new Error("骨の番号がスキンの外を指しています");
      nodes[v * perVertex + n * INFLUENCES_PER_SET + k] = node;
      weights[v * perVertex + n * INFLUENCES_PER_SET + k] = weight;
    }
  });
  return { perVertex, nodes, weights, skin };
}

// 同じ POSITION を使う primitive を 1 組にする。組の中では、点のデータ（属性と表情の形）が全部同じでなければならない。
export function vertexGroups(glb) {
  const { json } = glb, groups = new Map(), skipped = [], indexOwner = new Map();
  (json.meshes ?? []).forEach((mesh, meshIndex) => mesh.primitives.forEach((primitive, primitiveIndex) => {
    const label = `${mesh.name ?? "mesh" + meshIndex}[${primitiveIndex}]`, position = primitive.attributes?.POSITION;
    const skip = reason => skipped.push({ label, meshIndex, primitiveIndex, reason });
    if ((primitive.mode ?? TRIANGLES) !== TRIANGLES) return skip("三角形の面ではない");
    if (primitive.indices === undefined) return skip("点の並びの表（index）が無い");
    if (position === undefined) return skip("位置が無い");
    const layout = JSON.stringify([primitive.attributes, primitive.targets ?? []]);
    const owner = indexOwner.get(primitive.indices);
    if (owner !== undefined && owner !== position) throw new Error(`${label}: 同じ index を、別の点の並びで使う primitive があります`);
    indexOwner.set(primitive.indices, position);
    let group = groups.get(position);
    if (!group) groups.set(position, group = { position, layout, meshIndex, attributes: primitive.attributes, targets: primitive.targets ?? [], primitives: [] });
    if (group.layout !== layout) throw new Error(`${label}: 位置は同じなのに、ほかの属性や表情の形がちがう primitive があります`);
    group.primitives.push({ label, meshIndex, primitiveIndex, primitive, material: json.materials?.[primitive.material]?.name ?? "" });
  }));
  // 飛ばす primitive と点を共有する組は、点を詰められないので丸ごと触らない。
  const untouched = new Set();
  for (const item of skipped) { const position = json.meshes[item.meshIndex].primitives[item.primitiveIndex].attributes?.POSITION; if (groups.has(position)) untouched.add(position); }
  for (const position of untouched) { for (const item of groups.get(position).primitives) skipped.push({ ...item, reason: "扱えない primitive と点を共有している" }); groups.delete(position); }
  return { groups: [...groups.values()], skipped };
}

// 組の点のデータを読み、点ごとの性質を作る。
export function loadGroup(glb, group, nodes = vrmNodes(glb.json)) {
  const { json } = glb, accessor = json.accessors[group.position];
  if (accessor.type !== "VEC3" || accessor.componentType !== 5126) throw new Error("位置が float の VEC3 ではありません");
  const positions = readNumbers(glb, group.position), vertexCount = accessor.count;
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
    indices: group.primitives.map(item => Uint32Array.from(readNumbers(glb, item.primitive.indices)))
  };
}

export function triangleCount(json) {
  let total = 0;
  for (const mesh of json.meshes ?? []) for (const primitive of mesh.primitives) if ((primitive.mode ?? TRIANGLES) === TRIANGLES && primitive.indices !== undefined) total += json.accessors[primitive.indices].count / 3;
  return total;
}
