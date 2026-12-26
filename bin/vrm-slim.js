#!/usr/bin/env node
// コマンドの入口。引数を読み、ファイルを読み書きする。減らす・確かめる処理そのものは src にある。
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { reduce, verify, inspect, defaults } from "../src/index.js";

const USAGE = `使い方:
  vrm-slim inspect <入力.vrm>
  vrm-slim reduce  <入力.vrm> -o <出力.vrm> [オプション]
  vrm-slim verify  <元.vrm> <削減後.vrm> [許容値のオプション]
  vrm-slim compare <元.vrm> <削減後.vrm> -o <出力フォルダ>

reduce のオプション（かっこ内は既定値）:
  --ratio <0〜1>            残すポリゴンの割合の目標 (${defaults.ratio})
  --max-error <mm>          レストポーズとブレンドシェイプでの、形状のずれの許容値 (${defaults.maxErrorMm})
  --max-posed-error <mm>    ポーズを付けた状態での、形状のずれの許容値 (${defaults.maxPosedErrorMm})
  --max-texture-shift <mm>  テクスチャのずれの許容値 (${defaults.maxTextureShiftMm})
  --part <正規表現=割合>     メッシュ名かマテリアル名が一致するプリミティブだけ、割合を変える（複数指定可）
  --skip <正規表現>         メッシュ名かマテリアル名が一致するプリミティブを対象から外す（複数指定可）
  --lock-bones <正規表現>   名前が一致するボーンにウェイトがある頂点をロックする
  --lock-morph              ブレンドシェイプで動く頂点をすべてロックする
  --reduce-fingers          指の頂点も削減の対象にする（既定ではロック）
  --force                   出力先のファイルが既にあっても上書きする
元のファイルは変更しません。
verify は、<削減後.vrm>.report.json があれば、そこに書かれた許容値で検証します（オプションを指定すれば、そちらを優先します）。
`;

// 使う人に見せるエラー。文だけを出して終わる（プログラムの中の場所は出さない）。
class UserError extends Error {}
const fail = message => { throw new UserError(message); };
const REPORT_SUFFIX = ".report.json";
const LIMIT_OPTIONS = { "max-error": "maxErrorMm", "max-posed-error": "maxPosedErrorMm", "max-texture-shift": "maxTextureShiftMm" };
const BYTES_PER_MEGABYTE = 1e6;
// 名前に当てる正規表現の設定と、それを書くオプションの名前。
const PATTERN_OPTIONS = { skip: "--skip", parts: "--part", lockBones: "--lock-bones" };

const millimeters = value => value === undefined ? "-" : value.toFixed(2);
const row = cells => cells.map((cell, i) => i < 2 ? String(cell).padEnd(i ? 26 : 24) : String(cell).padStart(9)).join(" ");

function printParts(parts) {
  console.log(row(["プリミティブ", "マテリアル", "ポリゴン(前)", "ポリゴン(後)", "レストmm", "ポーズmm", "シェイプmm", "テクスチャmm"]));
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

const isPlainObject = value => typeof value === "object" && value !== null && !Array.isArray(value);

// 減らしたときの報告から、確かめに使う設定（ずれの上限と、姿勢の数・角度）を取り出す。数でないものは使わない。
// 報告があるのに読み取れないときは、許容値のオプションがあっても止める（報告には姿勢の設定も入っていて、黙って既定値で確かめると原因が分からなくなるため）。
function limitsFromReport(file) {
  if (!fs.existsSync(file)) return {};
  const unreadable = reason => fail(`報告のファイル ${file} を読めません（${reason}）。このファイルをほかの場所へどければ、許容値のオプションか既定値で検証できます`);
  let text, report;
  try { text = fs.readFileSync(file, "utf8"); } catch (error) { unreadable(error.code ?? error.message); }
  try { report = JSON.parse(text); } catch { unreadable("JSON として正しくありません"); }
  if (!isPlainObject(report) || !isPlainObject(report.options)) unreadable("options の項目が無いか、形がちがいます");
  const { options } = report;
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
  const onProgress = ({ part, triangles }) => console.error(`削減中: ${part}（ポリゴン ${triangles}）`);
  const { file, report, unmatched } = await reduce(source, { ...options, onProgress });
  // 当てはまる名前が無い指定は、打ち間違いに気づけるように知らせる。同じ指定を何体かに使うこともあるので、止めない。
  for (const { option, text } of unmatched) console.error(`注意: ${PATTERN_OPTIONS[option]} の「${text}」に当てはまる名前がモデルにありません`);
  // 書き出す前に、別の道筋で確かめる。問題があれば書き出さない。
  console.error("検証中");
  const checked = verify(source, file, options);
  printParts(checked.parts);
  console.log(`ポリゴン ${report.trianglesBefore} → ${report.trianglesAfter}（${(report.trianglesAfter / report.trianglesBefore * 100).toFixed(1)}%）  頂点 ${report.verticesBefore} → ${report.verticesAfter}  大きさ ${(report.bytesBefore / BYTES_PER_MEGABYTE).toFixed(1)}MB → ${(report.bytesAfter / BYTES_PER_MEGABYTE).toFixed(1)}MB`);
  for (const warning of checked.warnings) console.log("注意: " + warning);
  if (!checked.ok) fail("検証で問題が見つかったため、書き出しませんでした:\n- " + checked.problems.join("\n- "));
  fs.writeFileSync(values.output, file);
  // 報告には、ファイルの名前だけを書く（フォルダの名前は、人に渡したときに余計な情報になるため）。
  fs.writeFileSync(reportFile, JSON.stringify({ input: path.basename(input), output: path.basename(values.output), ...report, verify: checked }, null, 1));
  console.log(`書き出しました: ${values.output}`);
}

function runInspect(input) {
  const result = inspect(readModel(input));
  console.log(row(["プリミティブ", "マテリアル", "ポリゴン", "頂点", "シェイプで動く", "指", "スプリングボーン", "ボーン2本以上"]));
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
