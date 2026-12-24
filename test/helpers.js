// 試験で使う、小さな GLB を作る道具。
import { packGlb, COMPONENT, TARGET_VERTICES, TARGET_INDICES } from "../src/glb.js";

// 縦横 n ますの格子。height(x, z) が高さ、uv(s, t) がテクスチャの上の場所（s, t は 0〜1）。
export function grid(n, size, height = () => 0, uv = (s, t) => [s, t]) {
  const positions = [], uvs = [], indices = [];
  for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) {
    const x = (i / n - 0.5) * size, z = (j / n - 0.5) * size;
    positions.push(x, height(x, z), z);
    uvs.push(...uv(i / n, j / n));
  }
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const a = j * (n + 1) + i, b = a + 1, c = a + n + 1, d = c + 1;
    indices.push(a, c, b, b, c, d);
  }
  return { positions: Float32Array.from(positions), uvs: Float32Array.from(uvs), indices: Uint32Array.from(indices) };
}

// Y 軸に沿った筒。下の半分はボーン 0、上の半分はボーン 1 に付き、真ん中でなめらかに混ざる。
export function tube(rings, sides, radius, length) {
  const positions = [], uvs = [], joints = [], weights = [], indices = [];
  for (let r = 0; r <= rings; r++) for (let s = 0; s <= sides; s++) {
    const angle = s / sides * Math.PI * 2, y = r / rings * length, upper = Math.min(Math.max((y / length - 0.3) / 0.4, 0), 1);
    positions.push(Math.cos(angle) * radius, y, Math.sin(angle) * radius);
    uvs.push(s / sides, r / rings);
    joints.push(0, 1, 0, 0);
    weights.push(1 - upper, upper, 0, 0);
  }
  for (let r = 0; r < rings; r++) for (let s = 0; s < sides; s++) {
    const a = r * (sides + 1) + s, b = a + 1, c = a + sides + 1, d = c + 1;
    indices.push(a, b, c, b, d, c);
  }
  return { positions: Float32Array.from(positions), uvs: Float32Array.from(uvs), joints: Uint16Array.from(joints), weights: Float32Array.from(weights), indices: Uint32Array.from(indices), jointHeight: length / 2 };
}

// mesh: { positions, indices, uvs?, joints?, weights?, morphs?: Float32Array[], jointHeight? }。extra は JSON にそのまま足す項目。
export function buildGlb(mesh, extra = {}) {
  const chunks = [], bufferViews = [], accessors = [];
  let offset = 0;
  const add = (array, type, componentType, target, minMax = false) => {
    const bytes = Buffer.from(array.buffer, array.byteOffset, array.byteLength), padding = (4 - bytes.length % 4) % 4;
    bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.length, ...(target ? { target } : {}) });
    chunks.push(bytes, Buffer.alloc(padding));
    offset += bytes.length + padding;
    const size = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 }[type], accessor = { bufferView: bufferViews.length - 1, componentType, count: array.length / size, type };
    if (minMax) { accessor.min = [0, 1, 2].map(c => Math.min(...array.filter((_, i) => i % 3 === c))); accessor.max = [0, 1, 2].map(c => Math.max(...array.filter((_, i) => i % 3 === c))); }
    accessors.push(accessor);
    return accessors.length - 1;
  };
  const attributes = { POSITION: add(mesh.positions, "VEC3", COMPONENT.FLOAT, TARGET_VERTICES, true) };
  if (mesh.uvs) attributes.TEXCOORD_0 = add(mesh.uvs, "VEC2", COMPONENT.FLOAT, TARGET_VERTICES);
  if (mesh.joints) { attributes.JOINTS_0 = add(mesh.joints, "VEC4", COMPONENT.USHORT, TARGET_VERTICES); attributes.WEIGHTS_0 = add(mesh.weights, "VEC4", COMPONENT.FLOAT, TARGET_VERTICES); }
  const primitive = { attributes, indices: add(mesh.indices, "SCALAR", COMPONENT.UINT, TARGET_INDICES), material: 0 };
  if (mesh.morphs) primitive.targets = mesh.morphs.map(deltas => ({ POSITION: add(deltas, "VEC3", COMPONENT.FLOAT, TARGET_VERTICES, true) }));
  const json = { asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ name: "body", mesh: 0 }], meshes: [{ name: "body", primitives: [primitive] }], materials: [{ name: "skin" }] };
  if (mesh.joints) {
    // ボーン 0 は原点、ボーン 1 はその子で、筒の真ん中の高さにある。
    const inverse = Float32Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -mesh.jointHeight, 0, 1]);
    json.nodes[0].skin = 0;
    json.nodes.push({ name: "lower", children: [2] }, { name: "upper", translation: [0, mesh.jointHeight, 0] });
    json.scenes[0].nodes.push(1);
    json.skins = [{ joints: [1, 2], inverseBindMatrices: add(inverse, "MAT4", COMPONENT.FLOAT) }];
  }
  Object.assign(json, extra, { accessors, bufferViews, buffers: [{ byteLength: offset }] });
  return packGlb(json, Buffer.concat(chunks));
}
