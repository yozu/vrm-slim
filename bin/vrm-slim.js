#!/usr/bin/env node
// コマンドの入口。引数を読み、ファイルを読み書きする。減らす・確かめる処理そのものは src にある。
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { reduce, verify, inspect, defaults } from "../src/index.js";

const USAGE = `使い方:
  vrm-slim inspect <入力.vrm>
  vrm-slim reduce  <入力.vrm> -o <出力.vrm> [設定]
  vrm-slim verify  <元.vrm> <減らした後.vrm> [ずれの上限]
  vrm-slim compare <元.vrm> <減らした後.vrm> -o <画像を書き出すフォルダ>

reduce の設定（かっこの中は既定の値）:
  --ratio <0〜1>            残すポリゴンの割合の目標 (${defaults.ratio})
  --max-error <mm>          立った姿勢での、元の面からのずれの上限 (${defaults.maxErrorMm})
  --max-posed-error <mm>    ボーンを曲げた姿勢での、ずれの上限 (${defaults.maxPosedErrorMm})
  --max-texture-shift <mm>  テクスチャが面の上でずれる量の上限 (${defaults.maxTextureShiftMm})
  --part <正規表現=割合>     名前かマテリアル名が合うプリミティブだけ、割合を変える（何回でも書ける）
  --skip <正規表現>         名前かマテリアル名が合うプリミティブは触らない（何回でも書ける）
  --lock-bones <正規表現>   名前が合うボーンに付く頂点は固定する
  --lock-morph              表情で動く頂点を固定する（既定は、表情を付けた形でもずれを測って守る）
  --reduce-fingers          指の頂点も減らす対象にする（既定は固定）
  --force                   出力のファイルがすでにあっても上書きする
元のファイルには書きこみません。
verify は、<減らした後.vrm>.report.json があれば、そこに書かれた上限で確かめます（上限を書けば、そちらを使います）。`;

// 使う人に見せるエラー。文だけを出して終わる（プログラムの中の場所は出さない）。
class UserError extends Error {}
const fail = message => { throw new UserError(message); };
const REPORT_SUFFIX = ".report.json";
const LIMIT_OPTIONS = { "max-error": "maxErrorMm", "max-posed-error": "maxPosedErrorMm", "max-texture-shift": "maxTextureShiftMm" };
const BYTES_PER_MEGABYTE = 1e6;

const millimeters = value => value === undefined ? "-" : value.toFixed(2);
const row = cells => cells.map((cell, i) => i < 2 ? String(cell).padEnd(i ? 26 : 24) : String(cell).padStart(9)).join(" ");

function printParts(parts) {
  console.log(row(["プリミティブ", "マテリアル", "ポリゴン(前)", "ポリゴン(後)", "立ちmm", "曲げmm", "表情mm", "テクスチャmm"]));
  for (const part of parts) console.log(row([part.name, part.material, part.trianglesBefore, part.trianglesAfter, millimeters(part.restMm), millimeters(part.posedMm), millimeters(part.morphMm), millimeters(part.textureMm)]));
}

function readModel(file) {
  try { return fs.readFileSync(file); } catch (error) { fail(`${file} を読めません（${error.code ?? error.message}）`); }
}

// 2 つの名前が、同じファイルを指しているか。大文字と小文字のちがい、リンク、別の名前で付けたファイル（ハードリンク）も同じと見る。
function sameFile(a, b) {
  if (!fs.existsSync(a) || !fs.existsSync(b)) return false;
  const one = fs.statSync(a, { bigint: true }), other = fs.statSync(b, { bigint: true });
  if (one.dev === other.dev && one.ino === other.ino && one.ino !== 0n) return true;
  return fs.realpathSync.native(a) === fs.realpathSync.native(b);
}

// 書き出す先を確かめる。元のファイルと同じなら止め、すでにあるファイルは --force が無ければ止める。
function checkWritable(target, sources, force) {
  const folder = path.dirname(path.resolve(target));
  if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) fail(`書き出す先のフォルダがありません: ${folder}`);
  for (const source of sources) if (sameFile(target, source)) fail(`${target} は元のファイルと同じです。元のファイルには上書きできません。別の名前を指定してください`);
  if (!fs.existsSync(target)) return;
  if (!fs.statSync(target).isFile()) fail(`${target} はファイルではありません`);
  if (!force) fail(`${target} はすでにあります。上書きするなら --force を付けてください`);
}

function readLimits(values, start = {}) {
  const limits = { ...start };
  for (const [name, key] of Object.entries(LIMIT_OPTIONS)) {
    if (values[name] === undefined) continue;
    const value = Number(values[name]);
    if (!Number.isFinite(value)) fail(`--${name} は数で書いてください`);
    limits[key] = value;
  }
  return limits;
}

// 減らしたときの報告から、確かめに使う設定（ずれの上限と、姿勢の数・角度）を取り出す。数でないものは使わない。
function limitsFromReport(file) {
  if (!fs.existsSync(file)) return {};
  let options;
  try { options = JSON.parse(fs.readFileSync(file, "utf8")).options ?? {}; } catch { return {}; }
  const limits = {}, positive = value => typeof value === "number" && Number.isFinite(value) && value > 0;
  for (const key of ["maxErrorMm", "maxPosedErrorMm", "maxTextureShiftMm", "poses", "bendDegrees"]) if (positive(options[key])) limits[key] = options[key];
  if (Array.isArray(options.poseDegrees) && options.poseDegrees.length === 2 && options.poseDegrees.every(positive)) limits.poseDegrees = options.poseDegrees;
  return limits;
}

async function runReduce(input, values) {
  if (!values.output) fail("出力のファイルを -o で指定してください");
  const reportFile = values.output + REPORT_SUFFIX;
  checkWritable(values.output, [input], values.force);
  checkWritable(reportFile, [input], values.force);
  const parts = (values.part ?? []).map(text => { const at = text.lastIndexOf("="), ratio = Number(text.slice(at + 1)); if (at < 1 || !Number.isFinite(ratio)) fail("--part は「正規表現=割合」の形で書いてください: " + text); return [text.slice(0, at), ratio]; });
  const source = readModel(input);
  if (fs.existsSync(input + REPORT_SUFFIX)) console.error(`注意: ${path.basename(input)} は、すでに減らしたファイルのようです。もう一度減らすと、最初のモデルからのずれは、前の分と今回の分の足し算になります`);
  const ratio = values.ratio === undefined ? defaults.ratio : Number(values.ratio);
  if (!Number.isFinite(ratio)) fail("--ratio は数で書いてください");
  const options = {
    ...readLimits(values, { maxErrorMm: defaults.maxErrorMm, maxPosedErrorMm: defaults.maxPosedErrorMm, maxTextureShiftMm: defaults.maxTextureShiftMm }), ratio,
    parts, skip: values.skip ?? null, lockBones: values["lock-bones"] ?? null, lockMorph: Boolean(values["lock-morph"]), lockFingers: !values["reduce-fingers"]
  };
  // 進み具合は、結果の表とまざらないように、標準エラーへ出す。
  const onProgress = ({ part, triangles }) => console.error(`減らしています: ${part}（ポリゴン ${triangles}）`);
  const { file, report } = await reduce(source, { ...options, onProgress });
  // 書き出す前に、別の道筋で確かめる。問題があれば書き出さない。
  console.error("確かめています");
  const checked = verify(source, file, options);
  printParts(checked.parts);
  console.log(`ポリゴン ${report.trianglesBefore} → ${report.trianglesAfter}（${(report.trianglesAfter / report.trianglesBefore * 100).toFixed(1)}%）  頂点 ${report.verticesBefore} → ${report.verticesAfter}  大きさ ${(report.bytesBefore / BYTES_PER_MEGABYTE).toFixed(1)}MB → ${(report.bytesAfter / BYTES_PER_MEGABYTE).toFixed(1)}MB`);
  for (const warning of checked.warnings) console.log("注意: " + warning);
  if (!checked.ok) fail("確かめで問題が見つかったので、書き出しませんでした:\n- " + checked.problems.join("\n- "));
  fs.writeFileSync(values.output, file);
  // 報告には、ファイルの名前だけを書く（フォルダの名前は、人に渡したときに余計な情報になるため）。
  fs.writeFileSync(reportFile, JSON.stringify({ input: path.basename(input), output: path.basename(values.output), ...report, verify: checked }, null, 1));
  console.log(`書き出しました: ${values.output}`);
}

function runInspect(input) {
  const result = inspect(readModel(input));
  console.log(row(["プリミティブ", "マテリアル", "ポリゴン", "頂点", "表情で動く", "指", "スプリングボーン", "ボーン2本以上"]));
  for (const part of result.parts) console.log(row([part.name, part.material, part.triangles, part.vertices, part.movedByMorph, part.onFingers, part.onSpringBones, part.onSeveralBones]));
  console.log(`ポリゴンの合計 ${result.triangles}`);
  for (const item of result.skipped) console.log(`扱えないプリミティブ: ${item.name}（${item.reason}）`);
}

function runVerify(input, second, values) {
  const checked = verify(readModel(input), readModel(second), readLimits(values, limitsFromReport(second + REPORT_SUFFIX)));
  printParts(checked.parts);
  for (const warning of checked.warnings) console.log("注意: " + warning);
  if (!checked.ok) fail("問題があります:\n- " + checked.problems.join("\n- "));
  console.log("問題は見つかりませんでした");
}

async function runCompare(input, second, values) {
  if (!values.output) fail("画像を書き出すフォルダを -o で指定してください");
  for (const file of [input, second]) if (!fs.existsSync(file)) fail(`${file} がありません`);
  const { compare } = await import("../src/compare.js");
  const summary = await compare(input, second, values.output);
  const worst = [...summary.shots].sort((a, b) => b.changedPercent - a.changedPercent).slice(0, 5);
  console.log(`${summary.shots.length} 枚を ${values.output} に書き出しました。変わった画素が多い順:`);
  for (const shot of worst) console.log(`  ${shot.changedPercent.toFixed(2)}%  ${shot.file}`);
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        output: { type: "string", short: "o" }, ratio: { type: "string" }, "max-error": { type: "string" }, "max-posed-error": { type: "string" }, "max-texture-shift": { type: "string" },
        part: { type: "string", multiple: true }, skip: { type: "string", multiple: true }, "lock-bones": { type: "string" },
        "lock-morph": { type: "boolean" }, "reduce-fingers": { type: "boolean" }, force: { type: "boolean" }, help: { type: "boolean", short: "h" }
      }
    });
  } catch (error) { fail(error.message + "\n\n" + USAGE); }
  const { values, positionals: [command, input, second] } = parsed;
  if (values.help) { console.log(USAGE); return; }
  if (!command || !input) fail(USAGE);
  if (command === "inspect") runInspect(input);
  else if (command === "reduce") await runReduce(input, values);
  else if (command === "verify" && second) runVerify(input, second, values);
  else if (command === "compare" && second) await runCompare(input, second, values);
  else fail(USAGE);
}

// ファイルの中身がおかしいときのエラーも、文だけを出す。調べるときは VRM_SLIM_DEBUG=1 で、プログラムの中の場所も出る。
main().catch(error => {
  console.error(process.env.VRM_SLIM_DEBUG ? error : error instanceof UserError ? error.message : "エラー: " + error.message);
  process.exitCode = 1;
});
