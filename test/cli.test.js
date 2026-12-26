import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { grid, buildGlb } from "./helpers.js";

const CLI = fileURLToPath(new URL("../bin/vrm-slim.js", import.meta.url));
const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });

test("コマンドは、元のファイルに書きこまず、あるファイルも勝手に上書きしない", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vrm-slim-")), input = path.join(dir, "in.glb"), output = path.join(dir, "out.glb");
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const source = buildGlb(grid(20, 1));
  fs.writeFileSync(input, source);

  assert.notEqual(run("reduce", input, "-o", input).status, 0);
  assert.ok(fs.readFileSync(input).equals(source));

  const first = run("reduce", input, "-o", output, "--ratio", "0.25");
  assert.equal(first.status, 0, first.stderr);
  assert.ok(fs.existsSync(output) && fs.existsSync(output + ".report.json"));
  assert.ok(fs.readFileSync(input).equals(source));

  assert.notEqual(run("reduce", input, "-o", output).status, 0);
  assert.equal(run("reduce", input, "-o", output, "--force").status, 0);
  assert.equal(run("verify", input, output).status, 0);
  assert.match(run("inspect", input).stdout, /800/);
});

const BUMPS = (x, z) => Math.sin(x * 8) * Math.sin(z * 8) * 0.05;
function workFolder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vrm-slim-"));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  return dir;
}

test("元のファイルを別の名前で指しても、--force を付けても、上書きしない", t => {
  const dir = workFolder(t), input = path.join(dir, "in.glb"), source = buildGlb(grid(20, 1));
  fs.writeFileSync(input, source);
  // 同じファイルに付けた、もう 1 つの名前（ハードリンク）。
  const link = path.join(dir, "link.glb");
  fs.linkSync(input, link);
  const targets = [link, path.join(dir, "sub", "..", "in.glb")];
  fs.mkdirSync(path.join(dir, "sub"));
  // Windows は、大文字と小文字がちがっても同じファイル。
  if (process.platform === "win32") targets.push(path.join(dir, "IN.GLB"));
  for (const target of targets) {
    const result = run("reduce", input, "-o", target, "--force", "--ratio", "0.25");
    assert.notEqual(result.status, 0, target);
    assert.match(result.stderr, /元のファイル/);
    assert.ok(fs.readFileSync(input).equals(source), target);
  }
});

test("報告のファイルも、勝手に上書きしない", t => {
  const dir = workFolder(t), input = path.join(dir, "in.glb"), output = path.join(dir, "out.glb"), report = output + ".report.json";
  fs.writeFileSync(input, buildGlb(grid(20, 1)));
  fs.writeFileSync(report, "前の報告");
  assert.notEqual(run("reduce", input, "-o", output, "--ratio", "0.25").status, 0);
  assert.equal(fs.readFileSync(report, "utf8"), "前の報告");
  assert.ok(!fs.existsSync(output));
  // 元のファイルが、報告のファイルと同じ名前になるとき。
  const clash = path.join(dir, "x.glb.report.json");
  fs.copyFileSync(input, clash);
  assert.notEqual(run("reduce", clash, "-o", path.join(dir, "x.glb"), "--force", "--ratio", "0.25").status, 0);
  assert.ok(fs.readFileSync(clash).equals(fs.readFileSync(input)));
});

test("報告には、フォルダの名前を書かない", t => {
  const dir = workFolder(t), input = path.join(dir, "in.glb"), output = path.join(dir, "out.glb");
  fs.writeFileSync(input, buildGlb(grid(20, 1)));
  assert.equal(run("reduce", input, "-o", output, "--ratio", "0.25").status, 0);
  const report = fs.readFileSync(output + ".report.json", "utf8");
  assert.ok(!report.includes(path.basename(dir)));
  assert.equal(JSON.parse(report).input, "in.glb");
});

test("verify は、減らしたときの上限を報告から読む。上限を書けば、そちらを使う", t => {
  const dir = workFolder(t), input = path.join(dir, "in.glb"), output = path.join(dir, "out.glb");
  fs.writeFileSync(input, buildGlb(grid(40, 1, BUMPS)));
  assert.equal(run("reduce", input, "-o", output, "--ratio", "0.05", "--max-error", "5", "--max-texture-shift", "10").status, 0);
  assert.equal(run("verify", input, output).status, 0);
  const strict = run("verify", input, output, "--max-error", "0.5");
  assert.notEqual(strict.status, 0);
  assert.match(strict.stderr, /元の姿勢でのずれ/);
});

test("verify は、報告のファイルがあるのに読み取れないとき、許容値を書いていても、確かめずに失敗で終わる", t => {
  const dir = workFolder(t), input = path.join(dir, "in.glb"), output = path.join(dir, "out.glb"), report = output + ".report.json";
  fs.writeFileSync(input, buildGlb(grid(40, 1, BUMPS)));
  assert.equal(run("reduce", input, "-o", output, "--ratio", "0.05", "--max-error", "5", "--max-texture-shift", "10").status, 0);
  const whole = fs.readFileSync(report, "utf8");
  const brokenReports = { "途中で切れている": whole.slice(0, whole.length / 2), "一番外側が配列": "[]", "options が無い": "{}", "options が null": '{"options":null}', "options が配列": '{"options":[]}' };
  const check = label => {
    for (const extra of [[], ["--max-error", "5", "--max-texture-shift", "10"]]) {
      const result = run("verify", input, output, ...extra), name = `${label} ${extra.join(" ")}`;
      assert.equal(result.status, 1, name);
      assert.ok(result.stderr.includes(path.basename(report)), name);
      assert.match(result.stderr, /どければ、許容値のオプションか既定値で検証できます/, name);
      assert.doesNotMatch(result.stderr, /\n\s+at /, name);
      assert.doesNotMatch(result.stderr, /問題があります/, name);
      assert.doesNotMatch(result.stdout, /問題は見つかりませんでした/, name);
    }
  };
  for (const [label, text] of Object.entries(brokenReports)) { fs.writeFileSync(report, text); check(label); }
  // ファイルとして読めないとき（同じ名前のフォルダ）。
  fs.rmSync(report);
  fs.mkdirSync(report);
  check("フォルダ");
  // 報告をどければ、許容値のオプションで確かめられる。
  fs.rmSync(report, { recursive: true });
  const moved = run("verify", input, output, "--max-error", "5", "--max-texture-shift", "10");
  assert.equal(moved.status, 0, moved.stderr);
});

test("verify は、ずれの上限が 0 以下なら、確かめずに失敗で終わる", t => {
  const dir = workFolder(t), input = path.join(dir, "in.glb");
  fs.writeFileSync(input, buildGlb(grid(4, 1)));
  for (const name of ["max-error", "max-posed-error", "max-texture-shift"]) for (const value of ["-1", "0"]) {
    const result = run("verify", input, input, `--${name}=${value}`), label = `--${name}=${value}`;
    assert.equal(result.status, 1, label);
    assert.match(result.stderr, /ずれの上限は 0 より大きい数にしてください/, label);
    assert.doesNotMatch(result.stderr, /\n\s+at /, label);
    assert.doesNotMatch(result.stdout, /問題は見つかりませんでした/, label);
  }
});

test("まちがった使い方やこわれたファイルでは、文だけを出して、失敗で終わる", t => {
  const dir = workFolder(t), broken = path.join(dir, "broken.glb"), input = path.join(dir, "in.glb");
  fs.writeFileSync(broken, "GLB ではない中身。GLB ではない中身。");
  fs.writeFileSync(input, buildGlb(grid(4, 1)));
  const cases = [["inspect", broken], ["inspect", path.join(dir, "nai.glb")], ["reduce", input, "-o", path.join(dir, "nai", "out.glb")], ["reduce", input, "-o", path.join(dir, "o.glb"), "--skip", "("], ["reduce", input, "-o", path.join(dir, "o.glb"), "--ratio", "abc"], ["reduce", input], ["verify", input], ["nanika", input], ["reduce", input, "--shiranai"]];
  for (const args of cases) {
    const result = run(...args);
    assert.equal(result.status, 1, args.join(" "));
    assert.ok(result.stderr.length > 0, args.join(" "));
    // プログラムの中の場所（スタックトレース）を出さない。
    assert.doesNotMatch(result.stderr, /\n\s+at /, args.join(" "));
  }
});

test("当てはまる名前が無い --skip・--part・--lock-bones は、標準エラーで知らせ、削減は成功で終わる", t => {
  const dir = workFolder(t), input = path.join(dir, "in.glb"), output = path.join(dir, "out.glb");
  fs.writeFileSync(input, buildGlb(grid(20, 1)));
  const missing = run("reduce", input, "-o", output, "--ratio", "0.25", "--skip", "sonzaishinai", "--part", "sonzaishinai=0.2", "--lock-bones", "sonzaishinai");
  assert.equal(missing.status, 0, missing.stderr);
  for (const option of ["--skip", "--part", "--lock-bones"]) assert.match(missing.stderr, new RegExp(`注意: ${option} の「sonzaishinai」`), option);
  assert.doesNotMatch(missing.stdout, /sonzaishinai/);
  // 当てはまる名前がある指定では、知らせない。
  const matched = run("reduce", input, "-o", output, "--force", "--ratio", "0.25", "--skip", "^body$", "--part", "skin=0.5");
  assert.equal(matched.status, 0, matched.stderr);
  assert.doesNotMatch(matched.stderr, /注意/);
});

test("進み具合は標準エラーに出し、結果の表とまぜない", t => {
  const dir = workFolder(t), input = path.join(dir, "in.glb");
  fs.writeFileSync(input, buildGlb(grid(20, 1)));
  const result = run("reduce", input, "-o", path.join(dir, "out.glb"), "--ratio", "0.25");
  assert.match(result.stderr, /削減中: body\[0\]/);
  assert.doesNotMatch(result.stdout, /削減中/);
});
