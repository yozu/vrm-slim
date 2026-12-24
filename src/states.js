// ずれを測るための「形」を用意する。減らす処理と、でき上がりを確かめる処理の両方が使う。
import { poser } from "./pose.js";
import { textureScale } from "./distance.js";

const MILLIMETERS = 1000;

// 測る形の一覧を返す。元の姿勢、骨を種つきの乱数で回した姿勢、表情を 1 つずつ いっぱいまで付けた形。
// それぞれに、その形でのずれの上限（m）を付ける。firstSeed は、姿勢を作る乱数の種の始まり。
export function shapeStates(glb, group, limits, firstSeed = 1) {
  const rest = limits.maxErrorMm / MILLIMETERS, states = [{ kind: "rest", positions: group.positions, limit: rest }];
  if (group.influences) {
    const pose = poser(glb, group, { minDegrees: limits.poseDegrees[0], maxDegrees: limits.poseDegrees[1] });
    for (let i = 0; i < limits.poses; i++) states.push({ kind: "posed", positions: pose(firstSeed + i), limit: limits.maxPosedErrorMm / MILLIMETERS });
  }
  for (const deltas of group.morphs) if (deltas && deltas.some(Boolean)) states.push({ kind: "morph", positions: group.positions.map((value, i) => value + deltas[i]), limit: rest });
  return states;
}

// 絵のずれを測るための、点ごとの「UV × 面の上の長さへの倍率」（3 つ組、3 つ目は 0）。UV が無い、または面積が 0 なら null。
export function textureField(group, indices) {
  const scale = group.uvs ? textureScale(group.positions, group.uvs, indices) : 0;
  if (!scale) return null;
  const field = new Float32Array(group.vertexCount * 3);
  for (let v = 0; v < group.vertexCount; v++) { field[v * 3] = group.uvs[v * 2] * scale; field[v * 3 + 1] = group.uvs[v * 2 + 1] * scale; }
  return field;
}

// 測った結果（kind つき）を、種類ごとの最大（mm）にまとめる。
export function worstByKind(results) {
  const worst = { restMm: 0, posedMm: 0, morphMm: 0, textureMm: 0 };
  for (const result of results) worst[result.kind + "Mm"] = Math.max(worst[result.kind + "Mm"], result.worst * MILLIMETERS);
  return worst;
}
