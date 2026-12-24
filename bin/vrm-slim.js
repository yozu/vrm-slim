#!/usr/bin/env node
// コマンドの入口。引数を読み、ファイルを読み書きする。減らす・確かめる処理そのものは src にある。
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { reduce, verify, inspect, defaults } from "../src/index.js";

const USAGE = `使い方:
  vrm-slim inspect <入力.vrm>
  vrm-slim reduce  <入力.vrm> -o <出力.vrm> [設定]
  vrm-slim verify  <元.vrm> <減らした後.vrm>
  vrm-slim compare <元.vrm> <減らした後.vrm> -o <絵を書き出すフォルダ>

reduce の設定（かっこの中は既定の値）:
  --ratio <0〜1>            残す三角の割合の目標 (${defaults.ratio})
  --max-error <mm>          立った姿勢での、元の面からのずれの上限 (${defaults.maxErrorMm})
  --max-posed-error <mm>    骨を曲げた姿勢での、ずれの上限 (${defaults.maxPosedErrorMm})
  --max-texture-shift <mm>  絵（テクスチャ）が面の上でずれる量の上限 (${defaults.maxTextureShiftMm})
  --part <正規表現=割合>     名前か材質名が合う部品だけ、割合を変える（何回でも書ける）
  --skip <正規表現>         名前か材質名が合う部品は触らない
  --lock-bones <正規表現>   名前が合う骨に付く点は固定する
  --lock-morph              表情で動く点を固定する（既定は、表情を付けた形でもずれを測って守る）
  --reduce-fingers          指の点も減らす対象にする（既定は固定）
  --force                   出力のファイルがすでにあっても上書きする
元のファイルには書きこみません。`;

function fail(message) { console.error(message); process.exit(1); }
const millimeters = value => value === undefined ? "-" : value.toFixed(2);
const row = cells => cells.map((cell, i) => i < 2 ? String(cell).padEnd(i ? 26 : 24) : String(cell).padStart(9)).join(" ");

function printParts(parts) {
  console.log(row(["部品", "材質", "三角(前)", "三角(後)", "立ちmm", "曲げmm", "表情mm", "絵mm"]));
  for (const part of parts) console.log(row([part.name, part.material, part.trianglesBefore, part.trianglesAfter, millimeters(part.restMm), millimeters(part.posedMm), millimeters(part.morphMm), millimeters(part.textureMm)]));
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    output: { type: "string", short: "o" }, ratio: { type: "string" }, "max-error": { type: "string" }, "max-posed-error": { type: "string" }, "max-texture-shift": { type: "string" },
    part: { type: "string", multiple: true }, skip: { type: "string" }, "lock-bones": { type: "string" },
    "lock-morph": { type: "boolean" }, "reduce-fingers": { type: "boolean" }, force: { type: "boolean" }, help: { type: "boolean", short: "h" }
  }
});
const [command, input, second] = positionals;
if (values.help || !command || !input) { console.log(USAGE); process.exit(values.help ? 0 : 1); }
const number = (name, fallback) => { if (values[name] === undefined) return fallback; const value = Number(values[name]); if (!Number.isFinite(value)) fail(`--${name} は数で書いてください`); return value; };

if (command === "inspect") {
  const result = inspect(fs.readFileSync(input));
  console.log(row(["部品", "材質", "三角", "点", "表情で動く", "指", "ゆれもの", "骨2本以上"]));
  for (const part of result.parts) console.log(row([part.name, part.material, part.triangles, part.vertices, part.movedByMorph, part.onFingers, part.onSpringBones, part.onSeveralBones]));
  console.log(`三角の合計 ${result.triangles}`);
  for (const item of result.skipped) console.log(`扱えない部品: ${item.name}（${item.reason}）`);
} else if (command === "reduce") {
  if (!values.output) fail("出力のファイルを -o で指定してください");
  if (path.resolve(values.output) === path.resolve(input)) fail("元のファイルには上書きできません。別の名前を指定してください");
  if (fs.existsSync(values.output) && !values.force) fail(`${values.output} はすでにあります。上書きするなら --force を付けてください`);
  const parts = (values.part ?? []).map(text => { const at = text.lastIndexOf("="), ratio = Number(text.slice(at + 1)); if (at < 1 || !Number.isFinite(ratio)) fail("--part は「正規表現=割合」の形で書いてください: " + text); return [text.slice(0, at), ratio]; });
  const source = fs.readFileSync(input);
  const options = {
    ratio: number("ratio", defaults.ratio), maxErrorMm: number("max-error", defaults.maxErrorMm), maxPosedErrorMm: number("max-posed-error", defaults.maxPosedErrorMm), maxTextureShiftMm: number("max-texture-shift", defaults.maxTextureShiftMm),
    parts, skip: values.skip ?? null, lockBones: values["lock-bones"] ?? null, lockMorph: Boolean(values["lock-morph"]), lockFingers: !values["reduce-fingers"]
  };
  const { file, report } = await reduce(source, options);
  // 書き出す前に、別の道筋で確かめる。問題があれば書き出さない。
  const checked = verify(source, file, options);
  printParts(checked.parts);
  console.log(`三角 ${report.trianglesBefore} → ${report.trianglesAfter}（${(report.trianglesAfter / report.trianglesBefore * 100).toFixed(1)}%）  点 ${report.verticesBefore} → ${report.verticesAfter}  大きさ ${(report.bytesBefore / 1e6).toFixed(1)}MB → ${(report.bytesAfter / 1e6).toFixed(1)}MB`);
  for (const warning of checked.warnings) console.log("注意: " + warning);
  if (!checked.ok) fail("確かめで問題が見つかったので、書き出しませんでした:\n- " + checked.problems.join("\n- "));
  fs.writeFileSync(values.output, file);
  fs.writeFileSync(values.output + ".report.json", JSON.stringify({ input, output: values.output, ...report, verify: checked }, null, 1));
  console.log(`書き出しました: ${values.output}`);
} else if (command === "verify") {
  if (!second) fail(USAGE);
  const checked = verify(fs.readFileSync(input), fs.readFileSync(second), { maxErrorMm: number("max-error", defaults.maxErrorMm), maxPosedErrorMm: number("max-posed-error", defaults.maxPosedErrorMm), maxTextureShiftMm: number("max-texture-shift", defaults.maxTextureShiftMm) });
  printParts(checked.parts);
  for (const warning of checked.warnings) console.log("注意: " + warning);
  if (!checked.ok) fail("問題があります:\n- " + checked.problems.join("\n- "));
  console.log("問題は見つかりませんでした");
} else if (command === "compare") {
  if (!second || !values.output) fail(USAGE);
  const { compare } = await import("../src/compare.js");
  const summary = await compare(input, second, values.output);
  const worst = [...summary.shots].sort((a, b) => b.changedPercent - a.changedPercent).slice(0, 5);
  console.log(`${summary.shots.length} 枚を ${values.output} に書き出しました。変わった画素が多い順:`);
  for (const shot of worst) console.log(`  ${shot.changedPercent.toFixed(2)}%  ${shot.file}`);
} else fail(USAGE);
