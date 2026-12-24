import test from "node:test";
import assert from "node:assert/strict";
import { surface, compareSurfaces, measure } from "../src/distance.js";
import { grid } from "./helpers.js";

// 格子を使わずに、全部のポリゴンを調べて最短距離を出す（答え合わせ用）。
function bruteForce(positions, indices, p) {
  let best = Infinity;
  for (let t = 0; t < indices.length; t += 3) {
    const one = surface(positions, indices.subarray(t, t + 3));
    best = Math.min(best, one(...p));
  }
  return best;
}

test("格子で絞りこんだ最短距離は、全部のポリゴンを調べた値と同じ", () => {
  const { positions, indices } = grid(12, 1, (x, z) => Math.sin(x * 9) * Math.cos(z * 7) * 0.1), query = surface(positions, indices);
  for (const p of [[0.1, 0.3, -0.2], [0.49, 0.0, 0.49], [-2, 1, 0.3], [0, 0.05, 0], [0.31, -0.4, 0.07]]) assert.ok(Math.abs(query(...p) - bruteForce(positions, indices, p)) < 1e-9);
});

test("同じ面どうしなら、形のずれもテクスチャのずれも 0", () => {
  const { positions, uvs, indices } = grid(6, 1, (x, z) => x * z), field = new Float32Array(positions.length);
  for (let v = 0; v < positions.length / 3; v++) { field[v * 3] = uvs[v * 2]; field[v * 3 + 1] = uvs[v * 2 + 1]; }
  const same = compareSurfaces(positions, indices, indices, { field });
  assert.equal(same.rest.worst, 0);
  assert.equal(same.texture.worst, 0);
  assert.equal(measure(positions, same.pairs).worst, 0);
});

test("山の頂点を消すと、山の高さがそのままずれになる", () => {
  // 4 つのポリゴンでできた山（真ん中の頂点が高さ 0.2）を、平らな 2 つのポリゴンに置きかえる。
  const positions = Float32Array.from([-1, 0, -1, 1, 0, -1, 1, 0, 1, -1, 0, 1, 0, 0.2, 0]);
  const before = Uint32Array.from([0, 4, 1, 1, 4, 2, 2, 4, 3, 3, 4, 0]), after = Uint32Array.from([0, 2, 1, 0, 3, 2]);
  const { rest } = compareSurfaces(positions, before, after, { restLimit: 0.1 });
  assert.ok(Math.abs(rest.worst - 0.2) < 1e-6);
  assert.ok(rest.offenders.has(4));
});

test("形が同じでも、テクスチャの上の場所がずれれば、テクスチャのずれとして数える", () => {
  // 平らな面の真ん中の頂点を消す。真ん中の頂点の UV だけ、まわりから見て 0.3 ずれている。
  const positions = Float32Array.from([-1, 0, -1, 1, 0, -1, 1, 0, 1, -1, 0, 1, 0, 0, 0]);
  const field = Float32Array.from([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0, 0.3, 0, 0]);
  const before = Uint32Array.from([0, 4, 1, 1, 4, 2, 2, 4, 3, 3, 4, 0]), after = Uint32Array.from([0, 2, 1, 0, 3, 2]);
  const { rest, texture } = compareSurfaces(positions, before, after, { field, textureLimit: 0.1, reach: 1 });
  assert.ok(rest.worst < 1e-9);
  assert.ok(texture.worst > 0.2 && texture.worst < 0.31);
  assert.ok(texture.offenders.has(4));
});
