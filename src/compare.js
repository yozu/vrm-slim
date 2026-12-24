// 元のモデルと減らした後のモデルを、ブラウザーで同じ姿勢・表情・向きで描いて比べる。
// 画像を描くのに three と @pixiv/three-vrm、ブラウザーを動かすのに playwright を使う（どれも比べるときだけ要る）。
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".vrm": "model/gltf-binary", ".glb": "model/gltf-binary" };
const VIEWPORT = { width: 1720, height: 800 };
const require = createRequire(import.meta.url);

// プリミティブ（npm のパッケージ）が入っているフォルダを探す。この道具がほかのプロジェクトの node_modules に入っていても見つかるように、
// 場所を決め打ちにせず、Node の探し方に任せる。
function packageFolder(name) {
  let folder;
  try { folder = path.dirname(require.resolve(name)); } catch { throw new Error(`画像を比べるには ${name} が要ります（npm install ${name}）`); }
  for (;;) {
    const manifest = path.join(folder, "package.json");
    if (fs.existsSync(manifest) && JSON.parse(fs.readFileSync(manifest, "utf8")).name === name) return folder;
    const parent = path.dirname(folder);
    if (parent === folder) throw new Error(`${name} のフォルダが見つかりません`);
    folder = parent;
  }
}

// 画像を描くページと、ページが使うプリミティブと、比べる 2 つのモデルだけを返す小さなサーバー。自分の PC の中からしか開けない。
function serve(models) {
  // アドレスの先頭 → 中身を返してよいフォルダ。
  const folders = { "/compare/": path.join(ROOT, "compare"), "/modules/three/": packageFolder("three"), "/modules/three-vrm/": packageFolder("@pixiv/three-vrm") };
  const locate = name => {
    if (models[name]) return models[name];
    for (const [prefix, folder] of Object.entries(folders)) {
      if (!name.startsWith(prefix)) continue;
      const file = path.resolve(folder, name.slice(prefix.length));
      // フォルダの外（.. でさかのぼった先）は返さない。
      return file.startsWith(folder + path.sep) ? file : null;
    }
    return null;
  };
  const server = http.createServer((request, response) => {
    const refuse = status => { response.writeHead(status).end(); };
    // ほかのサイトのページが、名前を付けかえてこのサーバーを読むのを防ぐため、自分のアドレスあての要求だけに答える。
    if (request.headers.host !== `127.0.0.1:${server.address().port}`) return refuse(403);
    let name;
    try { name = decodeURIComponent(new URL(request.url, "http://127.0.0.1").pathname); } catch { return refuse(400); }
    const file = name.includes("\0") ? null : locate(name);
    if (!file) return refuse(403);
    fs.readFile(file, (error, data) => {
      if (error) return refuse(404);
      response.writeHead(200, { "content-type": TYPES[path.extname(file)] ?? "application/octet-stream" }).end(data);
    });
  });
  return new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve(server)));
}

// 撮る画像の一覧。人型のボーンや表情が無いモデルでは、向きだけを変えて撮る。
function shots({ humanoid, expressions }) {
  const list = [];
  const add = (title, spec) => list.push({ title, file: String(list.length + 1).padStart(2, "0") + "_" + title.replace(/[^\p{L}\p{N}]+/gu, "_"), ...spec });
  for (const [name, turn] of [["正面", 0], ["ななめ", 40], ["横", 90], ["後ろ", 180], ["後ろななめ", 220]]) add("全身 " + name, { view: { turn } });
  add("全身 上から", { view: { turn: 20, tilt: 50 } });
  add("全身 下から", { view: { turn: 20, tilt: -40 } });
  add("網の目 正面", { view: { turn: 0 }, wireframe: true });
  add("網の目 後ろ", { view: { turn: 180 }, wireframe: true });
  if (!humanoid) return list;
  for (const [name, turn] of [["正面", 0], ["ななめ", 35], ["横", 90], ["後ろ", 180]]) add("顔 " + name, { view: { turn, target: "顔" } });
  add("網の目 顔", { view: { target: "顔" }, wireframe: true });
  for (const pose of ["腕を下ろす", "ばんざい", "ひじとひざを曲げる", "ねじる", "前にかがむ"]) for (const [name, turn] of [["正面", 0], ["横", 90], ["後ろ", 180]]) add(`${pose} ${name}`, { pose, view: { turn } });
  for (const pose of ["腕を下ろす", "ばんざい", "ねじる"]) add(`${pose} 上半身`, { pose, view: { turn: 25, target: "上半身" } });
  add("ひじとひざを曲げる 足", { pose: "ひじとひざを曲げる", view: { turn: 60, target: "足" } });
  for (const pose of ["そのまま", "手をにぎる"]) for (const hand of ["左手", "右手"]) for (const [name, turn, tilt] of [["上", 0, 80], ["前", 0, 0], ["下", 0, -80]]) add(`${pose} ${hand} ${name}`, { pose, view: { turn, tilt, target: hand } });
  for (const expression of expressions) add("表情 " + expression, { expression, view: { target: "顔" } });
  return list;
}

export async function compare(beforePath, afterPath, outDir) {
  let chromium;
  // require で探す（NODE_PATH に入れた playwright も見つかるように）。
  try { ({ chromium } = require("playwright")); } catch { throw new Error("画像を比べるには playwright が要ります（npm install playwright）"); }
  fs.mkdirSync(outDir, { recursive: true });
  const server = await serve({ "/before.vrm": path.resolve(beforePath), "/after.vrm": path.resolve(afterPath) }), origin = `http://127.0.0.1:${server.address().port}`;
  // Windows では、画面の無いブラウザーでも GPU で描けるように、描き方を指定する。ほかの OS はブラウザーに任せる。
  const browser = await chromium.launch({ args: process.platform === "win32" ? ["--use-angle=d3d11", "--enable-gpu", "--ignore-gpu-blocklist"] : [] });
  try {
    const page = await browser.newPage({ viewport: VIEWPORT }), errors = [];
    page.on("pageerror", error => errors.push(String(error)));
    await page.goto(origin + "/compare/page.html");
    await page.waitForFunction(() => typeof window.ready === "function");
    // モデルを読めなかったときは、ページの中のエラーの文を付けて知らせる。
    const info = await page.evaluate(() => window.ready("/before.vrm", "/after.vrm")).catch(error => { throw new Error("モデルを描く用意ができませんでした: " + [String(error.message).split("\n")[0], ...errors].join(" / ")); }), results = [];
    for (const { title, file, ...spec } of shots(info)) {
      const { png, ...stats } = await page.evaluate(input => window.shot(input), { title, ...spec });
      fs.writeFileSync(path.join(outDir, file + ".png"), Buffer.from(png.split(",")[1], "base64"));
      results.push({ title, file: file + ".png", ...stats });
    }
    if (errors.length) throw new Error("画像を描くページでエラーが出ました: " + errors.join(" / "));
    const summary = { before: path.basename(beforePath), after: path.basename(afterPath), triangles: info.triangles, shots: results };
    fs.writeFileSync(path.join(outDir, "compare.json"), JSON.stringify(summary, null, 1));
    return summary;
  } finally { await browser.close(); server.close(); }
}
