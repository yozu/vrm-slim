// ボーンを回した姿勢での、頂点の位置を計算する（リニア ブレンド スキニング）。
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

function rotationMatrix(quaternion) {
  return compose([0, 0, 0], quaternion, [1, 1, 1]);
}

// ボーン（joints に入っている node）を 1 本ずつ、ばらばらな向きに minDegrees〜maxDegrees 回す回転の表を作る。
export function randomTurns(joints, seed, minDegrees, maxDegrees) {
  const next = random(seed), turns = new Map();
  for (const node of [...joints].sort((a, b) => a - b)) {
    const z = next() * 2 - 1, around = next() * Math.PI * 2, flat = Math.sqrt(1 - z * z);
    const half = (minDegrees + next() * (maxDegrees - minDegrees)) * Math.PI / 360, sine = Math.sin(half);
    turns.set(node, [flat * Math.cos(around) * sine, flat * Math.sin(around) * sine, z * sine, Math.cos(half)]);
  }
  return turns;
}

// 1 本のボーンだけを、そのボーンの x・y・z のどれかの軸のまわりに degrees 回す回転の表を作る。
export function singleTurn(node, axis, degrees) {
  const half = degrees * Math.PI / 360, quaternion = [0, 0, 0, Math.cos(half)];
  quaternion[axis] = Math.sin(half);
  return new Map([[node, quaternion]]);
}

// node ごとの、世界の中での行列を返す。turns（node → 回転）に入っている node は、その分だけ余分に回す。
// 親子が輪になっているデータは、エラーにする。
export function worldMatrices(json, turns = new Map()) {
  const count = json.nodes.length, world = new Array(count), parent = new Array(count).fill(-1);
  json.nodes.forEach((node, index) => (node.children ?? []).forEach(child => { parent[child] = index; }));
  const local = index => {
    const node = json.nodes[index], turn = turns.get(index);
    if (node.matrix) return turn ? multiply(node.matrix, rotationMatrix(turn)) : node.matrix;
    const rotation = node.rotation ?? [0, 0, 0, 1];
    return compose(node.translation ?? [0, 0, 0], turn ? multiplyQuaternions(rotation, turn) : rotation, node.scale ?? [1, 1, 1]);
  };
  for (let index = 0; index < count; index++) {
    // 親をさかのぼって、まだ計算していない node を上から順に計算する（再帰を使わない）。
    const chain = [];
    for (let at = index; at >= 0 && !world[at]; at = parent[at]) {
      if (chain.length > count) throw new Error("node の親子が輪になっています");
      chain.push(at);
    }
    for (let i = chain.length - 1; i >= 0; i--) world[chain[i]] = parent[chain[i]] < 0 ? local(chain[i]) : multiply(world[parent[chain[i]]], local(chain[i]));
  }
  return world;
}

// 行列の、長さを何倍にするかの数（3 つの軸のうち、いちばん大きいもの）。
export function scaleOf(matrix) {
  return Math.max(Math.hypot(matrix[0], matrix[1], matrix[2]), Math.hypot(matrix[4], matrix[5], matrix[6]), Math.hypot(matrix[8], matrix[9], matrix[10]));
}

// 姿勢（回転の表）ごとの、頂点の世界の中での位置（positions）と、ひとかたまりで動く頂点の番号（together）を返す関数を作る。スキンの無い組は、メッシュを持つ node の行列を掛ける。
// 返した関数の scale は、メッシュの中の長さが、世界の中で何倍になるか（元の姿勢での値）。
export function poser(glb, group) {
  const { json } = glb, influences = group.influences, rest = worldMatrices(json);
  if (!influences) {
    const holder = json.nodes.findIndex(node => node.mesh === group.meshIndex), matrix = holder < 0 ? IDENTITY : rest[holder];
    const fixed = new Float32Array(group.positions.length);
    for (let v = 0; v < group.vertexCount; v++) {
      const px = group.positions[v * 3], py = group.positions[v * 3 + 1], pz = group.positions[v * 3 + 2];
      fixed[v * 3] = matrix[0] * px + matrix[4] * py + matrix[8] * pz + matrix[12];
      fixed[v * 3 + 1] = matrix[1] * px + matrix[5] * py + matrix[9] * pz + matrix[13];
      fixed[v * 3 + 2] = matrix[2] * px + matrix[6] * py + matrix[10] * pz + matrix[14];
    }
    const still = () => ({ positions: fixed, together: null });
    still.scale = scaleOf(matrix);
    return still;
  }
  const { skin } = influences, joints = skin.joints;
  const inverse = skin.inverseBindMatrices === undefined ? null : readNumbers(glb, skin.inverseBindMatrices), slot = new Map(joints.map((node, i) => [node, i]));
  const skinningOf = world => joints.map((node, i) => inverse ? multiply(world[node], Array.from(inverse.subarray(i * MATRIX_SIZE, (i + 1) * MATRIX_SIZE))) : world[node]);
  // 行列を、小数 6 けたで丸めた文字にする（同じ動きをするボーンを見分けるため）。
  const MATRIX_DIGITS = 6;
  const pose = turns => {
    const skinning = skinningOf(turns ? worldMatrices(json, turns) : rest);
    const out = new Float32Array(group.positions.length);
    // ボーンごとの「動きの番号」。行列が同じボーンは同じ番号。頂点の番号は、付いているボーンが全部同じ番号ならその番号、ちがえば -1。
    const ids = new Map(), motion = skinning.map(matrix => { const key = matrix.map(value => value.toFixed(MATRIX_DIGITS)).join(","); if (!ids.has(key)) ids.set(key, ids.size); return ids.get(key); });
    const together = new Int32Array(group.vertexCount).fill(-1);
    for (let v = 0; v < group.vertexCount; v++) {
      const px = group.positions[v * 3], py = group.positions[v * 3 + 1], pz = group.positions[v * 3 + 2];
      let x = 0, y = 0, z = 0, total = 0, same = -2;
      for (let k = 0; k < influences.perVertex; k++) {
        const node = influences.nodes[v * influences.perVertex + k];
        if (node < 0) continue;
        const index = slot.get(node), m = skinning[index], weight = influences.weights[v * influences.perVertex + k];
        x += weight * (m[0] * px + m[4] * py + m[8] * pz + m[12]);
        y += weight * (m[1] * px + m[5] * py + m[9] * pz + m[13]);
        z += weight * (m[2] * px + m[6] * py + m[10] * pz + m[14]);
        total += weight;
        same = same === -2 || same === motion[index] ? motion[index] : -1;
      }
      if (same >= 0) together[v] = same;
      // 重みの無い頂点は動かさない。合計が 1 でないデータは、合計で割ってそろえる。
      if (total > 0) { out[v * 3] = x / total; out[v * 3 + 1] = y / total; out[v * 3 + 2] = z / total; } else { out[v * 3] = px; out[v * 3 + 1] = py; out[v * 3 + 2] = pz; }
    }
    return { positions: out, together };
  };
  // 頂点がいちばん多く付いているボーンの行列で、倍率を代表させる。
  const used = new Map();
  for (const node of influences.nodes) if (node >= 0) used.set(node, (used.get(node) ?? 0) + 1);
  const main = [...used].sort((a, b) => b[1] - a[1])[0];
  pose.scale = main ? scaleOf(skinningOf(rest)[slot.get(main[0])]) : 1;
  return pose;
}
