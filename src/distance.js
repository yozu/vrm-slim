// 2 つの面（同じ点の並びを使う、三角の並びだけがちがう面）のあいだの距離を測る。
// 点から、相手の面のいちばん近い所までの距離を、格子で絞りこんで求める。

// 格子のますの 1 辺は、三角の平均の大きさ（面積の平方根）のこの倍にする。細かすぎないよう、1 方向のますの数にも上限を置く。
// 細長い三角ばかりでも 1 つの三角が多くのますにまたがらないよう、三角を囲む箱の長い辺の平均のこの割合より細かくはしない。
const CELL_PER_TRIANGLE_SIZE = 0.75, CELL_PER_BOX_SIDE = 0.25, MAX_CELLS_PER_AXIS = 512;

// いちばん近い点を、三角の 3 つの角の重さ（足すと 1）で表したもの。closestSquared が呼ばれるたびに書きかえる。
const weights = [1, 0, 0];

function closestSquared(px, py, pz, ax, ay, az, bx, by, bz, cx, cy, cz) {
  // Ericson「Real-Time Collision Detection」5.1.5 の、三角形の上のいちばん近い点。
  const abx = bx - ax, aby = by - ay, abz = bz - az, acx = cx - ax, acy = cy - ay, acz = cz - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz, d2 = acx * apx + acy * apy + acz * apz;
  let v = 0, w = 0;
  if (!(d1 <= 0 && d2 <= 0)) {
    const bpx = px - bx, bpy = py - by, bpz = pz - bz, d3 = abx * bpx + aby * bpy + abz * bpz, d4 = acx * bpx + acy * bpy + acz * bpz;
    const cpx = px - cx, cpy = py - cy, cpz = pz - cz, d5 = abx * cpx + aby * cpy + abz * cpz, d6 = acx * cpx + acy * cpy + acz * cpz;
    const vc = d1 * d4 - d3 * d2, vb = d5 * d2 - d1 * d6, va = d3 * d6 - d5 * d4;
    if (d3 >= 0 && d4 <= d3) v = 1;
    else if (vc <= 0 && d1 >= 0 && d3 <= 0) v = d1 / (d1 - d3);
    else if (d6 >= 0 && d5 <= d6) w = 1;
    else if (vb <= 0 && d2 >= 0 && d6 <= 0) w = d2 / (d2 - d6);
    else if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) { w = (d4 - d3) / (d4 - d3 + d5 - d6); v = 1 - w; }
    else { const sum = va + vb + vc; if (sum !== 0) { v = vb / sum; w = vc / sum; } }
  }
  weights[0] = 1 - v - w; weights[1] = v; weights[2] = w;
  const dx = px - (ax + abx * v + acx * w), dy = py - (ay + aby * v + acy * w), dz = pz - (az + abz * v + acz * w);
  return dx * dx + dy * dy + dz * dz;
}

// 面を格子に入れ、点からの最短距離を返す関数を作る。返した関数の hit に、いちばん近い所（3 つの点の番号と重さ）が入る。
// 返した関数の near は、点から reach より近いかもしれない三角を全部たどり、三角ごとに「いちばん近い所」を visit に渡す。
export function surface(positions, indices) {
  const triangles = indices.length / 3, min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (const v of indices) for (let c = 0; c < 3; c++) { const value = positions[v * 3 + c]; if (value < min[c]) min[c] = value; if (value > max[c]) max[c] = value; }
  const extent = max.map((value, c) => Math.max(value - min[c], 1e-9));
  let area = 0, boxSide = 0;
  for (let t = 0; t < triangles; t++) {
    const a = indices[t * 3] * 3, b = indices[t * 3 + 1] * 3, c = indices[t * 3 + 2] * 3;
    const ux = positions[b] - positions[a], uy = positions[b + 1] - positions[a + 1], uz = positions[b + 2] - positions[a + 2];
    const vx = positions[c] - positions[a], vy = positions[c + 1] - positions[a + 1], vz = positions[c + 2] - positions[a + 2];
    area += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
    let side = 0;
    for (let k = 0; k < 3; k++) side = Math.max(side, Math.max(positions[a + k], positions[b + k], positions[c + k]) - Math.min(positions[a + k], positions[b + k], positions[c + k]));
    boxSide += side;
  }
  const cell = Math.max(Math.sqrt(area / Math.max(triangles, 1)) * CELL_PER_TRIANGLE_SIZE, boxSide / Math.max(triangles, 1) * CELL_PER_BOX_SIDE, Math.max(...extent) / MAX_CELLS_PER_AXIS, 1e-9);
  const size = extent.map(value => Math.min(Math.ceil(value / cell) + 1, MAX_CELLS_PER_AXIS + 1));
  const at = (value, c) => Math.min(Math.max(Math.floor((value - min[c]) / cell), 0), size[c] - 1);
  const cells = new Map();
  for (let t = 0; t < triangles; t++) {
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (let k = 0; k < 3; k++) for (let c = 0; c < 3; c++) { const value = positions[indices[t * 3 + k] * 3 + c]; if (value < lo[c]) lo[c] = value; if (value > hi[c]) hi[c] = value; }
    for (let x = at(lo[0], 0); x <= at(hi[0], 0); x++) for (let y = at(lo[1], 1); y <= at(hi[1], 1); y++) for (let z = at(lo[2], 2); z <= at(hi[2], 2); z++) {
      const key = (x * size[1] + y) * size[2] + z, list = cells.get(key);
      if (list) list.push(t); else cells.set(key, [t]);
    }
  }
  const maxRing = Math.max(...size), hit = { vertices: [0, 0, 0], weights: [1, 0, 0] };
  const query = (px, py, pz) => {
    if (!triangles) return Infinity;
    const cx = at(px, 0), cy = at(py, 1), cz = at(pz, 2);
    // 点から、自分のますの壁までの近い方の距離。まだ見ていないますは、(ring - 1) ます分 + この距離より近くにはならない。
    let margin = Infinity;
    for (const [value, c, index] of [[px, 0, cx], [py, 1, cy], [pz, 2, cz]]) { const inside = value - min[c] - index * cell; margin = Math.min(margin, Math.max(inside, 0), Math.max(cell - inside, 0)); }
    let best = Infinity;
    for (let ring = 0; ring <= maxRing; ring++) {
      if (best < Infinity && Math.sqrt(best) <= (ring - 1) * cell + margin) break;
      for (let x = cx - ring; x <= cx + ring; x++) { if (x < 0 || x >= size[0]) continue;
        for (let y = cy - ring; y <= cy + ring; y++) { if (y < 0 || y >= size[1]) continue;
          const edge = Math.abs(x - cx) === ring || Math.abs(y - cy) === ring;
          for (let z = cz - ring; z <= cz + ring; z += edge ? 1 : Math.max(2 * ring, 1)) { if (z < 0 || z >= size[2]) continue;
            const list = cells.get((x * size[1] + y) * size[2] + z);
            if (list) for (const t of list) {
              const a = indices[t * 3] * 3, b = indices[t * 3 + 1] * 3, c = indices[t * 3 + 2] * 3;
              const d = closestSquared(px, py, pz, positions[a], positions[a + 1], positions[a + 2], positions[b], positions[b + 1], positions[b + 2], positions[c], positions[c + 1], positions[c + 2]);
              if (d < best) { best = d; hit.vertices[0] = a / 3; hit.vertices[1] = b / 3; hit.vertices[2] = c / 3; hit.weights[0] = weights[0]; hit.weights[1] = weights[1]; hit.weights[2] = weights[2]; }
            }
          }
        }
      }
    }
    return Math.sqrt(best);
  };
  query.hit = hit;
  // visit(点 3 つの番号, 重さ 3 つ, 距離) を、同じ三角について 2 回以上呼ぶことがある。
  query.near = (px, py, pz, reach, visit) => {
    const reachSquared = reach * reach;
    for (let x = at(px - reach, 0); x <= at(px + reach, 0); x++) for (let y = at(py - reach, 1); y <= at(py + reach, 1); y++) for (let z = at(pz - reach, 2); z <= at(pz + reach, 2); z++) {
      const list = cells.get((x * size[1] + y) * size[2] + z);
      if (list) for (const t of list) {
        const a = indices[t * 3] * 3, b = indices[t * 3 + 1] * 3, c = indices[t * 3 + 2] * 3;
        const d = closestSquared(px, py, pz, positions[a], positions[a + 1], positions[a + 2], positions[b], positions[b + 1], positions[b + 2], positions[c], positions[c + 1], positions[c + 2]);
        if (d <= reachSquared) visit(a / 3, b / 3, c / 3, weights[0], weights[1], weights[2], Math.sqrt(d));
      }
    }
  };
  return query;
}

// 元の面と減らした面の「対応する所」の組を、元の姿勢で作る。
// 行き: 減らして消えた点 → 減らした面のいちばん近い所。帰り: 減らした面の三角の重心と辺の中点 → 元の面のいちばん近い所。
// 1 組は、点の番号 6 つと重さ 6 つ（前の 3 つが測る所、後ろの 3 つが相手の面の上の所）。
const PAIR_SIZE = 6, THIRD = 1 / 3, HALF = 0.5;
const SAMPLES = [[THIRD, THIRD, THIRD], [HALF, HALF, 0], [0, HALF, HALF], [HALF, 0, HALF]];

// 三角を、点の番号のいちばん小さい角から始まる並びの文字にする（同じ三角なら同じ文字になる）。
function triangleKey(a, b, c) {
  return a < b && a < c ? a + "," + b + "," + c : b < c ? b + "," + c + "," + a : c + "," + a + "," + b;
}

// 測る所を順にたどる。消えた点は減らした面を相手に、減らした面の上の所は元の面を相手に、each を呼ぶ。
// 元の面にそのまま残っている三角は、どの姿勢でもずれが 0 なので、たどらない。
function eachSample(pointCount, before, after, original, reduced, each) {
  const kept = new Uint8Array(pointCount), seen = new Uint8Array(pointCount), unchanged = new Set();
  for (let t = 0; t < before.length; t += 3) unchanged.add(triangleKey(before[t], before[t + 1], before[t + 2]));
  for (const v of after) kept[v] = 1;
  for (const v of before) {
    if (kept[v] || seen[v]) continue;
    seen[v] = 1;
    each(v, v, v, 1, 0, 0, reduced);
  }
  for (let t = 0; t < after.length; t += 3) {
    if (unchanged.has(triangleKey(after[t], after[t + 1], after[t + 2]))) continue;
    for (const [wa, wb, wc] of SAMPLES) each(after[t], after[t + 1], after[t + 2], wa, wb, wc, original);
  }
}

const blend = (values, a, b, c, wa, wb, wc, axis) => wa * values[a * 3 + axis] + wb * values[b * 3 + axis] + wc * values[c * 3 + axis];

export function correspond(positions, before, after, original = surface(positions, before)) {
  const vertices = [], weights = [];
  eachSample(positions.length / 3, before, after, original, surface(positions, after), (a, b, c, wa, wb, wc, target) => {
    target(blend(positions, a, b, c, wa, wb, wc, 0), blend(positions, a, b, c, wa, wb, wc, 1), blend(positions, a, b, c, wa, wb, wc, 2));
    vertices.push(a, b, c, ...target.hit.vertices); weights.push(wa, wb, wc, ...target.hit.weights);
  });
  return { vertices: Uint32Array.from(vertices), weights: Float32Array.from(weights) };
}

// 対応する所どうしの距離（m）を、渡された姿勢の点の位置で測る。元の姿勢なら、面どうしの最短距離と同じ値になる。
// 返り値は { worst: 最大, offenders: 上限を超えた組の「測る所」の点 }。
export function measure(positions, pairs, limit = Infinity) {
  const { vertices, weights } = pairs, offenders = new Set();
  let worst = 0;
  for (let i = 0; i < vertices.length; i += PAIR_SIZE) {
    let dx = 0, dy = 0, dz = 0;
    for (let k = 0; k < PAIR_SIZE; k++) {
      const weight = k < 3 ? weights[i + k] : -weights[i + k], at = vertices[i + k] * 3;
      if (weight === 0) continue;
      dx += weight * positions[at]; dy += weight * positions[at + 1]; dz += weight * positions[at + 2];
    }
    const d = Math.hypot(dx, dy, dz);
    if (d > worst) worst = d;
    if (d > limit) { offenders.add(vertices[i]); offenders.add(vertices[i + 1]); offenders.add(vertices[i + 2]); }
  }
  return { worst, offenders };
}

// 絵（テクスチャ）が面の上でずれた量（m）を測る。
// 測る所ごとに、相手の面の上で「位置も近く、絵の上の場所（UV）も近い」所を探し、その 2 つの差の大きい方を、その所のずれとする。
// 位置が近いだけの所（絵の切れ目の向こう側や、重なった別の面）は UV が大きくちがうので、相手に選ばれない。
// field は点ごとの「UV × 面の上の長さへの倍率」（3 つ組、3 つ目は 0）。
// reach より近くに相手が無い所は、上限を超えた所として返し、ずれは reach として数える。
export function textureShift(positions, field, before, after, original = surface(positions, before), limit = Infinity, reach = limit) {
  const offenders = new Set();
  let worst = 0;
  eachSample(positions.length / 3, before, after, original, surface(positions, after), (a, b, c, wa, wb, wc, target) => {
    const u = blend(field, a, b, c, wa, wb, wc, 0), v = blend(field, a, b, c, wa, wb, wc, 1);
    let best = Infinity;
    target.near(blend(positions, a, b, c, wa, wb, wc, 0), blend(positions, a, b, c, wa, wb, wc, 1), blend(positions, a, b, c, wa, wb, wc, 2), reach, (i, j, k, wi, wj, wk, distance) => {
      const shift = Math.max(distance, Math.hypot(blend(field, i, j, k, wi, wj, wk, 0) - u, blend(field, i, j, k, wi, wj, wk, 1) - v));
      if (shift < best) best = shift;
    });
    if (best > limit) { offenders.add(a); offenders.add(b); offenders.add(c); }
    if (Math.min(best, reach) > worst) worst = Math.min(best, reach);
  });
  return { worst, offenders };
}

// UV の 1 が、面の上で何 m に当たるか（部品全体の平均）。面の面積と UV の面積の比から出す。
export function textureScale(positions, uvs, indices) {
  let area = 0, uvArea = 0;
  for (let t = 0; t < indices.length; t += 3) {
    const a = indices[t], b = indices[t + 1], c = indices[t + 2];
    const ux = positions[b * 3] - positions[a * 3], uy = positions[b * 3 + 1] - positions[a * 3 + 1], uz = positions[b * 3 + 2] - positions[a * 3 + 2];
    const vx = positions[c * 3] - positions[a * 3], vy = positions[c * 3 + 1] - positions[a * 3 + 1], vz = positions[c * 3 + 2] - positions[a * 3 + 2];
    area += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
    uvArea += Math.abs((uvs[b * 2] - uvs[a * 2]) * (uvs[c * 2 + 1] - uvs[a * 2 + 1]) - (uvs[c * 2] - uvs[a * 2]) * (uvs[b * 2 + 1] - uvs[a * 2 + 1])) / 2;
  }
  return uvArea > 0 ? Math.sqrt(area / uvArea) : 0;
}
