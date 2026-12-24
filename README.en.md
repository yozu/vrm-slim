# vrm-slim

A command-line tool that reduces the triangle count of VRM / glTF models (`.vrm` / `.glb`) without visibly changing how they look or move.

[日本語の説明書き](README.md) is the full manual. This page is a summary.

- No vertex is moved. The tool only picks which vertices to keep and rebuilds the index buffer.
- Bones, weights, expressions (morph targets), spring bones, materials, textures and every VRM extension are left exactly as they were.
- After each reduction step the tool measures how far the surface moved. Areas that exceed the limit are restored and reduced again more gently.
- The source file is never written to.

## Status

Version 0.1, experimental. It has been tried on four anime-style humanoid VRM 1.0 models exported from Blender (VRM Add-on for Blender). Models from VRoid Studio or Unity (UniVRM), and VRM 0.x models, have not been tried yet.

## When it fits, and when it does not

It fits when you want to make a finished VRM a little lighter with little visible change (the four test models lost 11–28% of their triangles; file size shrank only 2–10% because textures dominate; rendering speed was not measured), keep every VRM setting, check the result with numbers, and run it from a script or CI.

It does not fit when you need to halve the triangle count or meet a mobile or VRChat performance rank. Because no vertex is moved, large reductions are out of reach. Rebuilding the mesh in Blender or Unity suits that better. The tool also does not merge materials or meshes, resize textures, or remove bones.

## What is measured

| Measured | Meaning | Option (default) |
| --- | --- | --- |
| Rest pose | Distance between the original and reduced surfaces, both directions | `--max-error` (0.5 mm) |
| Bent poses | Same points compared in 12 random poses, plus each humanoid bone turned 110° on each axis. The final check uses different poses and only warns, so this limit can be slightly exceeded (1.55 mm against 1.5 mm on one test model) | `--max-posed-error` (1.5 mm) |
| Expressions | Each morph target at full weight | same as `--max-error` |
| Texture | How far the image slid across the surface | `--max-texture-shift` (1 mm) |

Before writing the output, a separate check confirms that everything except triangles is byte-identical to the source, that no triangle is flipped or collapsed, and that the limits hold.

## Results on the test models

Target `--ratio 0.3`, models of 80–100k triangles, about 1.5 m tall.

| Limits (rest / bent / texture) | Triangles left | Changed pixels in a face close-up | Time per model |
| --- | --- | --- | --- |
| 0.5 / 1.5 / 1 mm (default) | 72–89% | 0.4–0.5% | 1–2 min |
| 1 / 2.5 / 2 mm | 56–82% | 1.1–1.6% | 2–5 min |

With the default limits the author could not tell the before and after renders apart side by side. This is one person's judgement on four models built the same way. At 1 mm, small changes appear around the eyes at 3× zoom.

## Install and use

Run on Node.js 22 (written for 20 or later, not tried on 20). Not on npm yet.

```
git clone https://github.com/yozu/vrm-slim.git
cd vrm-slim
npm install
node bin/vrm-slim.js inspect model.vrm
node bin/vrm-slim.js reduce  model.vrm -o model.slim.vrm --ratio 0.3
node bin/vrm-slim.js verify  model.vrm model.slim.vrm
node bin/vrm-slim.js compare model.vrm model.slim.vrm -o pictures
```

`compare` renders before / after / difference images and needs Playwright (`npm install playwright && npx playwright install chromium`). Run `node bin/vrm-slim.js --help` for all options. Command output is in Japanese.

## Not supported

Compressed vertex data (`KHR_draco_mesh_compression`, `EXT_meshopt_compression`, `KHR_mesh_quantization`), `.gltf` with external `.bin`, and non-triangle primitives (left untouched).

## How it works

Simplification uses `simplifyWithAttributes` from [meshoptimizer](https://github.com/zeux/meshoptimizer) (MIT). The GLB container is read and written directly, and only `accessors`, `bufferViews` and `buffers` are rewritten, which is why unknown extensions survive. meshoptimizer's reported error is an estimate, so the deviation is measured separately.

## License

MIT. See [LICENSE](LICENSE).
