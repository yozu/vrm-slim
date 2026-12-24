// ずれを測るための「形」を用意する。減らす処理と、でき上がりを確かめる処理の両方が使う。
import { poser, randomTurns, singleTurn } from "./pose.js";
import { textureScale } from "./distance.js";

const MILLIMETERS = 1000;
const AXES = [0, 1, 2];

// 測る形の一覧を返す。それぞれに、その形でのずれの上限（その形の長さの単位で）と、mm に直す倍率を付ける。
// - rest: 元の姿勢。
// - posed: ボーンを種つきの乱数でばらばらに回した姿勢（limits.poses 通り）と、
//          人型のボーン（腕・脚・首・背ボーンなど）を 1 本ずつ、3 つの軸のまわりに limits.bendDegrees 回した姿勢。
// - morph: 表情を 1 つずつ いっぱいまで付けた形。
// firstSeed は、姿勢を作る乱数の種の始まり。posedMargin は、ボーンを曲げた姿勢の上限に掛ける余裕（1 より小さくすると厳しくなる）。
export function shapeStates(glb, group, nodes, limits, firstSeed = 1, posedMargin = 1) {
  const pose = poser(glb, group), scale = pose.scale || 1, toMm = scale * MILLIMETERS;
  // 元の姿勢と表情はメッシュの中の長さで測るので、上限を世界の中の倍率で割る。
  const rest = limits.maxErrorMm / toMm, posed = limits.maxPosedErrorMm * posedMargin / MILLIMETERS;
  const states = [{ kind: "rest", positions: group.positions, limit: rest, toMm }];
  if (group.influences) {
    const joints = group.influences.skin.joints, still = pose(null).positions;
    let moved = false;
    const add = turns => {
      const { positions, together } = pose(turns);
      if (!moved) moved = positions.some((value, i) => value !== still[i]);
      states.push({ kind: "posed", positions, together, limit: posed, toMm: MILLIMETERS });
    };
    for (let i = 0; i < limits.poses; i++) add(randomTurns(joints, firstSeed + i, limits.poseDegrees[0], limits.poseDegrees[1]));
    if (limits.bendDegrees > 0) for (const node of joints) if (nodes.limbs.has(node)) for (const axis of AXES) add(singleTurn(node, axis, limits.bendDegrees));
    if (limits.poses > 0 && !moved) throw new Error(`${group.primitives[0].label}: ボーンを回しても頂点が 1 つも動きませんでした。ボーンを曲げた姿勢でのずれを測れません`);
  }
  for (const deltas of group.morphs) if (deltas && deltas.some(Boolean)) {
    // 表情で動かない頂点は、番号 0 のひとかたまりとする。
    const together = new Int32Array(group.vertexCount);
    for (let v = 0; v < group.vertexCount; v++) if (deltas[v * 3] || deltas[v * 3 + 1] || deltas[v * 3 + 2]) together[v] = -1;
    states.push({ kind: "morph", positions: group.positions.map((value, i) => value + deltas[i]), together, limit: rest, toMm });
  }
  return states;
}

// テクスチャのずれを測るための、頂点ごとの「UV × 面の上の長さへの倍率」（3 つ組、3 つ目は 0）。UV が無い、または面積が 0 なら null。
export function textureField(group, indices) {
  const scale = group.uvs ? textureScale(group.positions, group.uvs, indices) : 0;
  if (!scale) return null;
  const field = new Float32Array(group.vertexCount * 3);
  for (let v = 0; v < group.vertexCount; v++) { field[v * 3] = group.uvs[v * 2] * scale; field[v * 3 + 1] = group.uvs[v * 2 + 1] * scale; }
  return field;
}

// 測った結果（kind と toMm つき）を、種類ごとの最大（mm）にまとめる。
export function worstByKind(results) {
  const worst = { restMm: 0, posedMm: 0, morphMm: 0, textureMm: 0 };
  for (const result of results) worst[result.kind + "Mm"] = Math.max(worst[result.kind + "Mm"], result.worst * result.toMm);
  return worst;
}
