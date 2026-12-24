// モデルのプリミティブごとの数を出す。どこを減らせそうかを、減らす前に見るため。
import { parseGlb } from "./glb.js";
import { vertexGroups, loadGroup, vrmNodes } from "./model.js";

const count = flags => flags.reduce((sum, flag) => sum + flag, 0);

export function inspect(file) {
  const glb = parseGlb(file), nodes = vrmNodes(glb.json), { groups, skipped } = vertexGroups(glb);
  const parts = groups.flatMap(group => {
    const loaded = loadGroup(glb, group, nodes);
    return group.primitives.map((item, p) => ({
      name: item.label, material: item.material, triangles: loaded.indices[p].length / 3, vertices: loaded.vertexCount, sharesVerticesWith: group.primitives.length - 1,
      morphTargets: loaded.morphs.length, movedByMorph: count(loaded.morphMoved), onFingers: count(loaded.finger), onSpringBones: count(loaded.spring), onSeveralBones: count(loaded.blended)
    }));
  });
  return { triangles: parts.reduce((sum, part) => sum + part.triangles, 0), parts, skipped: skipped.map(({ label, reason }) => ({ name: label, reason })), extensions: glb.json.extensionsUsed ?? [] };
}
