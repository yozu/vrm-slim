// 骨を回した姿勢での、点の位置を計算する（リニア ブレンド スキニング）。
// 減らした後の形を「動かした状態」でも元と比べるために使う。
import { readNumbers } from "./glb.js";

const MATRIX_SIZE = 16, IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function multiply(a, b) {
  const out = new Array(MATRIX_SIZE);
  for (let column = 0; column < 4; column++) for (let row = 0; row < 4; row++) out[column * 4 + row] = a[row] * b[column * 4] + a[4 + row] * b[column * 4 + 1] + a[8 + row] * b[column * 4 + 2] + a[12 + row] * b[column * 4 + 3];
  return out;
}
function multiplyQuaternions([ax, ay, az, aw], [bx, by, bz, bw]) {
  return [aw * bx + ax * bw + ay * bz - az * by, aw * by - ax * bz + ay * bw + az * bx, aw * bz + ax * by - ay * bx + az * bw, aw * bw - ax * bx - ay * by - az * bz];
}
function compose([tx, ty, tz], [x, y, z, w], [sx, sy, sz]) {
  return [
    (1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0,
    2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0,
    2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0,
    tx, ty, tz, 1
  ];
}

// 種から決まる乱数（mulberry32）。同じ種なら、いつも同じ姿勢になる。
function random(seed) {
  let state = seed >>> 0;
  return () => { state = (state + 0x6d2b79f5) >>> 0; let t = state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

// 骨（joints に入っている node）を 1 本ずつ、ばらばらな向きに minDegrees〜maxDegrees 回した姿勢を作る。seed 0 は元の姿勢。
export function worldMatrices(json, joints, seed, minDegrees, maxDegrees) {
  const next = random(seed), turn = new Map();
  if (seed) for (const node of [...joints].sort((a, b) => a - b)) {
    const z = next() * 2 - 1, around = next() * Math.PI * 2, flat = Math.sqrt(1 - z * z);
    const half = (minDegrees + next() * (maxDegrees - minDegrees)) * Math.PI / 360, s = Math.sin(half);
    turn.set(node, [flat * Math.cos(around) * s, flat * Math.sin(around) * s, z * s, Math.cos(half)]);
  }
  const world = new Array(json.nodes.length), parent = new Array(json.nodes.length).fill(-1);
  json.nodes.forEach((node, index) => (node.children ?? []).forEach(child => { parent[child] = index; }));
  const local = index => {
    const node = json.nodes[index];
    if (node.matrix) return node.matrix;
    const rotation = node.rotation ?? [0, 0, 0, 1];
    return compose(node.translation ?? [0, 0, 0], turn.has(index) ? multiplyQuaternions(rotation, turn.get(index)) : rotation, node.scale ?? [1, 1, 1]);
  };
  const resolve = index => world[index] ?? (world[index] = parent[index] < 0 ? local(index) : multiply(resolve(parent[index]), local(index)));
  json.nodes.forEach((_, index) => resolve(index));
  return world;
}

// 姿勢ごとの、点の位置を返す関数を作る。スキンの無い組では元の位置をそのまま返す。
export function poser(glb, group, { minDegrees, maxDegrees }) {
  const influences = group.influences;
  if (!influences) return () => group.positions;
  const { skin } = influences, joints = skin.joints;
  const inverse = skin.inverseBindMatrices === undefined ? null : readNumbers(glb, skin.inverseBindMatrices), slot = new Map(joints.map((node, i) => [node, i]));
  return seed => {
    const world = worldMatrices(glb.json, joints, seed, minDegrees, maxDegrees);
    const skinning = joints.map((node, i) => inverse ? multiply(world[node], Array.from(inverse.subarray(i * MATRIX_SIZE, (i + 1) * MATRIX_SIZE))) : world[node] ?? IDENTITY);
    const out = new Float32Array(group.positions.length);
    for (let v = 0; v < group.vertexCount; v++) {
      const px = group.positions[v * 3], py = group.positions[v * 3 + 1], pz = group.positions[v * 3 + 2];
      let x = 0, y = 0, z = 0, total = 0;
      for (let k = 0; k < influences.perVertex; k++) {
        const node = influences.nodes[v * influences.perVertex + k];
        if (node < 0) continue;
        const m = skinning[slot.get(node)], weight = influences.weights[v * influences.perVertex + k];
        x += weight * (m[0] * px + m[4] * py + m[8] * pz + m[12]);
        y += weight * (m[1] * px + m[5] * py + m[9] * pz + m[13]);
        z += weight * (m[2] * px + m[6] * py + m[10] * pz + m[14]);
        total += weight;
      }
      // 重みの無い点は動かさない。合計が 1 でないデータは、合計で割ってそろえる。
      if (total > 0) { out[v * 3] = x / total; out[v * 3 + 1] = y / total; out[v * 3 + 2] = z / total; } else { out[v * 3] = px; out[v * 3 + 1] = py; out[v * 3 + 2] = pz; }
    }
    return out;
  };
}
