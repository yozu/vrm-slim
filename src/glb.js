// GLB（glTF のバイナリ形式。VRM も同じ形式）の読み書きと、accessor のデータの出し入れ。
// JSON は必要な所だけを書きかえ、ほかの項目（拡張を含む）には触らない。

const GLB_MAGIC = 0x46546c67, GLB_VERSION = 2, CHUNK_JSON = 0x4e4f534a, CHUNK_BIN = 0x004e4942;
const HEADER_BYTES = 12, CHUNK_HEADER_BYTES = 8, ALIGNMENT = 4, JSON_PADDING = 0x20;
export const TARGET_VERTICES = 34962, TARGET_INDICES = 34963;
export const COMPONENT = { BYTE: 5120, UBYTE: 5121, SHORT: 5122, USHORT: 5123, UINT: 5125, FLOAT: 5126 };
const COMPONENT_INFO = {
  [COMPONENT.BYTE]: { bytes: 1, read: "getInt8", write: "setInt8", scale: 127 },
  [COMPONENT.UBYTE]: { bytes: 1, read: "getUint8", write: "setUint8", scale: 255 },
  [COMPONENT.SHORT]: { bytes: 2, read: "getInt16", write: "setInt16", scale: 32767 },
  [COMPONENT.USHORT]: { bytes: 2, read: "getUint16", write: "setUint16", scale: 65535 },
  [COMPONENT.UINT]: { bytes: 4, read: "getUint32", write: "setUint32", scale: 1 },
  [COMPONENT.FLOAT]: { bytes: 4, read: "getFloat32", write: "setFloat32", scale: 1 }
};
const TYPE_COMPONENTS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };
// データを圧縮して持つ拡張。中身の並びが変わるので、この道具では扱わない。
const UNSUPPORTED_EXTENSIONS = ["KHR_draco_mesh_compression", "EXT_meshopt_compression", "KHR_mesh_quantization"];

const padded = n => Math.ceil(n / ALIGNMENT) * ALIGNMENT;
const view = buffer => new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);

const isCount = value => Number.isInteger(value) && value >= 0;
const isOffset = value => value === undefined || isCount(value);

// JSON に書かれた番号と長さが、データの中に収まっているかを確かめる。
// こわれたファイルや、わざと作られたファイルで、メモリを使い切ったり、データの外を読んだりしないため。
function checkLayout(json, bin) {
  if (!json || typeof json !== "object" || Array.isArray(json)) throw new Error("GLB の JSON が、決まった形ではありません");
  for (const key of ["accessors", "bufferViews", "meshes", "nodes", "skins", "images", "materials"]) if (json[key] !== undefined && !Array.isArray(json[key])) throw new Error(`GLB の JSON の ${key} が、一覧ではありません`);
  const views = json.bufferViews ?? [];
  views.forEach((bufferView, index) => {
    if (!bufferView || bufferView.buffer !== 0 || !isOffset(bufferView.byteOffset) || !isCount(bufferView.byteLength) || (bufferView.byteStride !== undefined && !(Number.isInteger(bufferView.byteStride) && bufferView.byteStride > 0))) throw new Error(`bufferView ${index} の書き方が正しくありません`);
    if ((bufferView.byteOffset ?? 0) + bufferView.byteLength > bin.length) throw new Error(`bufferView ${index} がデータの外を指しています`);
  });
  // range: bufferView の中の、start から length バイトが収まっているか。
  const inside = (viewIndex, start, length) => { const bufferView = views[viewIndex]; return Boolean(bufferView) && isOffset(start) && (start ?? 0) + length <= bufferView.byteLength; };
  (json.accessors ?? []).forEach((accessor, index) => {
    if (!accessor || !isCount(accessor.count) || !isOffset(accessor.byteOffset)) throw new Error(`accessor ${index} の書き方が正しくありません`);
    const { elementBytes } = accessorShape(accessor);
    if (accessor.bufferView !== undefined) {
      const stride = views[accessor.bufferView]?.byteStride ?? elementBytes;
      if (stride < elementBytes || !inside(accessor.bufferView, accessor.byteOffset, accessor.count ? (accessor.count - 1) * stride + elementBytes : 0)) throw new Error(`accessor ${index} がデータの外を指しています`);
    // データを持たない accessor は中身が全部 0。頂点 1 つには必ず 1 バイト以上のデータがあるので、データより多い数は受け付けない。
    } else if (accessor.count > bin.length) throw new Error(`accessor ${index} の数（${accessor.count}）が、ファイルの大きさに合いません`);
    if (accessor.sparse !== undefined) {
      const { count, indices, values } = accessor.sparse ?? {}, indexInfo = COMPONENT_INFO[indices?.componentType];
      if (!isCount(count) || count > accessor.count || !indexInfo || !values) throw new Error(`accessor ${index} の sparse の書き方が正しくありません`);
      if (!inside(indices.bufferView, indices.byteOffset, count * indexInfo.bytes) || !inside(values.bufferView, values.byteOffset, count * elementBytes)) throw new Error(`accessor ${index} の sparse がデータの外を指しています`);
    }
  });
  (json.meshes ?? []).forEach((mesh, index) => {
    if (!mesh || !Array.isArray(mesh.primitives)) throw new Error(`mesh ${index} に primitives がありません`);
    const known = value => value === undefined || (isCount(value) && value < (json.accessors ?? []).length);
    for (const primitive of mesh.primitives) {
      if (!primitive || typeof primitive !== "object") throw new Error(`mesh ${index} の primitive の書き方が正しくありません`);
      const used = [primitive.indices, ...Object.values(primitive.attributes ?? {}), ...(primitive.targets ?? []).flatMap(target => Object.values(target ?? {}))];
      if (!used.every(known)) throw new Error(`mesh ${index} が、無い accessor を指しています`);
    }
  });
}

export function parseGlb(file) {
  if (file.length < HEADER_BYTES + CHUNK_HEADER_BYTES || file.readUInt32LE(0) !== GLB_MAGIC) throw new Error("GLB（.glb / .vrm）ではありません");
  if (file.readUInt32LE(4) !== GLB_VERSION) throw new Error("glTF 2.0 の GLB だけ扱えます");
  const jsonLength = file.readUInt32LE(HEADER_BYTES);
  if (file.readUInt32LE(HEADER_BYTES + 4) !== CHUNK_JSON) throw new Error("GLB の先頭が JSON ではありません");
  const jsonStart = HEADER_BYTES + CHUNK_HEADER_BYTES, binHeader = jsonStart + jsonLength;
  if (binHeader + CHUNK_HEADER_BYTES > file.length || file.readUInt32LE(binHeader + 4) !== CHUNK_BIN) throw new Error("GLB にデータの部分がありません");
  const binLength = file.readUInt32LE(binHeader), binStart = binHeader + CHUNK_HEADER_BYTES;
  if (binStart + binLength > file.length) throw new Error("GLB のデータの長さが、ファイルの大きさを超えています");
  // データの後ろに別のかたまりがあると、書き出すときに失われるので、扱わない。
  if (file.length - (binStart + binLength) >= CHUNK_HEADER_BYTES) throw new Error("GLB のデータの後ろに、知らないかたまりがあります。このファイルは扱えません");
  let json;
  try { json = JSON.parse(file.toString("utf8", jsonStart, binHeader)); } catch (error) { throw new Error("GLB の JSON を読めません: " + error.message); }
  const blocked = (json?.extensionsUsed ?? []).filter(name => UNSUPPORTED_EXTENSIONS.includes(name));
  if (blocked.length) throw new Error("データを圧縮する拡張を使ったファイルは扱えません: " + blocked.join(", "));
  if (json?.buffers?.length !== 1 || json.buffers[0].uri) throw new Error("データが 1 つにまとまった GLB だけ扱えます");
  const bin = file.subarray(binStart, binStart + binLength);
  checkLayout(json, bin);
  return { json, bin };
}

export function packGlb(json, bin) {
  const text = Buffer.from(JSON.stringify(json), "utf8");
  const jsonLength = padded(text.length), binLength = padded(bin.length);
  const out = Buffer.alloc(HEADER_BYTES + CHUNK_HEADER_BYTES * 2 + jsonLength + binLength);
  out.writeUInt32LE(GLB_MAGIC, 0); out.writeUInt32LE(GLB_VERSION, 4); out.writeUInt32LE(out.length, 8);
  out.writeUInt32LE(jsonLength, HEADER_BYTES); out.writeUInt32LE(CHUNK_JSON, HEADER_BYTES + 4);
  // JSON の余りは空白、データの余りは 0 で埋める決まり。
  out.fill(JSON_PADDING, HEADER_BYTES + CHUNK_HEADER_BYTES, HEADER_BYTES + CHUNK_HEADER_BYTES + jsonLength);
  text.copy(out, HEADER_BYTES + CHUNK_HEADER_BYTES);
  const binHeader = HEADER_BYTES + CHUNK_HEADER_BYTES + jsonLength;
  out.writeUInt32LE(binLength, binHeader); out.writeUInt32LE(CHUNK_BIN, binHeader + 4);
  bin.copy(out, binHeader + CHUNK_HEADER_BYTES);
  return out;
}

export function accessorShape(accessor) {
  const info = COMPONENT_INFO[accessor?.componentType], components = TYPE_COMPONENTS[accessor?.type];
  if (!info || !components) throw new Error(`accessor の型が分かりません: ${accessor?.componentType} ${accessor?.type}`);
  return { info, components, elementBytes: info.bytes * components };
}

// accessor の中身を、すき間なく並んだバイト列（1 要素 = elementBytes）にして返す。sparse も展開する。
export function readElements({ json, bin }, index) {
  const accessor = json.accessors[index];
  if (!accessor) throw new Error("accessor がありません: " + index);
  const { elementBytes } = accessorShape(accessor);
  const out = Buffer.alloc(accessor.count * elementBytes);
  if (accessor.bufferView !== undefined) {
    const bufferView = json.bufferViews[accessor.bufferView];
    const start = (bufferView.byteOffset ?? 0) + (accessor.byteOffset ?? 0), stride = bufferView.byteStride ?? elementBytes;
    for (let i = 0; i < accessor.count; i++) bin.copy(out, i * elementBytes, start + i * stride, start + i * stride + elementBytes);
  }
  if (accessor.sparse) {
    const { count, indices, values } = accessor.sparse;
    const indexView = json.bufferViews[indices.bufferView], valueView = json.bufferViews[values.bufferView];
    const indexInfo = COMPONENT_INFO[indices.componentType];
    const indexStart = (indexView.byteOffset ?? 0) + (indices.byteOffset ?? 0), valueStart = (valueView.byteOffset ?? 0) + (values.byteOffset ?? 0);
    const data = view(bin);
    for (let i = 0; i < count; i++) {
      const target = data[indexInfo.read](indexStart + i * indexInfo.bytes, true);
      if (target >= accessor.count) throw new Error(`accessor ${index} の sparse が範囲の外を指しています`);
      bin.copy(out, target * elementBytes, valueStart + i * elementBytes, valueStart + (i + 1) * elementBytes);
    }
  }
  return out;
}

// 数として読む。normalized の整数は 0〜1（符号つきは -1〜1）に直す。
export function readNumbers(glb, index) {
  const accessor = glb.json.accessors[index], { info, components } = accessorShape(accessor);
  const bytes = readElements(glb, index), data = view(bytes), total = accessor.count * components;
  const out = accessor.componentType === COMPONENT.FLOAT ? new Float32Array(total) : accessor.normalized ? new Float32Array(total) : new Uint32Array(total);
  for (let i = 0; i < total; i++) {
    const value = data[info.read](i * info.bytes, true);
    out[i] = accessor.normalized ? Math.max(value / info.scale, -1) : value;
  }
  return out;
}

// 要素を order の順に抜き出す（order[i] = 元の要素の番号）。
export function pickElements(bytes, elementBytes, order) {
  const out = Buffer.alloc(order.length * elementBytes);
  for (let i = 0; i < order.length; i++) bytes.copy(out, i * elementBytes, order[i] * elementBytes, (order[i] + 1) * elementBytes);
  return out;
}

export function indexBytes(indices, vertexCount) {
  const wide = vertexCount > 0xffff, typed = wide ? Uint32Array.from(indices) : Uint16Array.from(indices);
  return { componentType: wide ? COMPONENT.UINT : COMPONENT.USHORT, bytes: Buffer.from(typed.buffer, typed.byteOffset, typed.byteLength) };
}

function bounds(accessor, bytes) {
  const { info, components } = accessorShape(accessor), data = view(bytes);
  const min = new Array(components).fill(Infinity), max = new Array(components).fill(-Infinity);
  for (let i = 0; i < accessor.count; i++) for (let c = 0; c < components; c++) {
    const value = data[info.read]((i * components + c) * info.bytes, true);
    if (value < min[c]) min[c] = value;
    if (value > max[c]) max[c] = value;
  }
  return { min, max };
}

// JSON の中の bufferView への参照を全部集める。知らない場所にあれば、番号の付け直しができないので止める。
function bufferViewReferences(json) {
  const known = [];
  json.accessors?.forEach(accessor => {
    if (accessor.bufferView !== undefined) known.push([accessor, "bufferView"]);
    if (accessor.sparse) known.push([accessor.sparse.indices, "bufferView"], [accessor.sparse.values, "bufferView"]);
  });
  json.images?.forEach(image => { if (image.bufferView !== undefined) known.push([image, "bufferView"]); });
  const owners = new Set(known.map(([owner]) => owner));
  (function scan(value, path) {
    if (!value || typeof value !== "object") return;
    if (!Array.isArray(value) && typeof value.bufferView === "number" && !owners.has(value)) throw new Error("知らない場所に bufferView への参照があります: " + path);
    for (const key of Object.keys(value)) if (path !== "/bufferViews") scan(value[key], path + "/" + key);
  })(json, "");
  return known;
}

// 書きかえた accessor を受け取り、使われなくなった bufferView を捨てて、データを詰め直す。
// rewrites: Map(accessor の番号 → { bytes, count, componentType?, target })。glb.json はこの場で書きかわる。
export function rebuild(glb, rewrites) {
  const { json, bin } = glb, payloads = new Map();
  // 元のファイルで、どこからも使われていない bufferView があれば止める。
  // 知らない拡張が、別の名前の項目から使っているかもしれず、その場合は詰め直しで番号がずれてこわれるため。
  const usedBefore = new Set(bufferViewReferences(json).map(([owner, key]) => owner[key]));
  const orphans = json.bufferViews.map((_, index) => index).filter(index => !usedBefore.has(index));
  if (orphans.length) throw new Error(`どこから使われているか分からない bufferView があるので、このファイルは扱えません（番号: ${orphans.slice(0, 8).join(", ")}）`);
  const add = (bytes, extra = {}) => { json.bufferViews.push({ buffer: 0, byteLength: bytes.length, ...extra }); payloads.set(json.bufferViews.length - 1, bytes); return json.bufferViews.length - 1; };
  for (const [index, rewrite] of rewrites) {
    const accessor = json.accessors[index], wasSparse = Boolean(accessor.sparse) && accessor.bufferView === undefined;
    if (rewrite.componentType) accessor.componentType = rewrite.componentType;
    accessor.count = rewrite.count;
    delete accessor.byteOffset; delete accessor.sparse; delete accessor.bufferView;
    const { elementBytes } = accessorShape(accessor);
    if (rewrite.bytes.length !== rewrite.count * elementBytes) throw new Error(`accessor ${index} の長さが合いません`);
    if (accessor.min || accessor.max) Object.assign(accessor, bounds(accessor, rewrite.bytes));
    // 元が「0 でない所だけを持つ」形（sparse）なら、同じ形で持ち直す。
    const filled = [];
    if (wasSparse) for (let i = 0; i < rewrite.count; i++) if (rewrite.bytes.subarray(i * elementBytes, (i + 1) * elementBytes).some(Boolean)) filled.push(i);
    if (wasSparse && filled.length < rewrite.count / 2) {
      if (!filled.length) continue;
      const indices = indexBytes(filled, rewrite.count);
      accessor.sparse = {
        count: filled.length,
        indices: { bufferView: add(indices.bytes), componentType: indices.componentType },
        values: { bufferView: add(pickElements(rewrite.bytes, elementBytes, filled)) }
      };
    } else accessor.bufferView = add(rewrite.bytes, { target: rewrite.target });
  }
  const references = bufferViewReferences(json), used = new Set(references.map(([owner, key]) => owner[key]));
  const renumber = new Map(), kept = [], parts = [];
  let offset = 0;
  json.bufferViews.forEach((bufferView, old) => {
    if (!used.has(old)) return;
    const bytes = payloads.get(old) ?? bin.subarray(bufferView.byteOffset ?? 0, (bufferView.byteOffset ?? 0) + bufferView.byteLength);
    renumber.set(old, kept.length);
    kept.push({ ...bufferView, byteOffset: offset });
    parts.push(bytes, Buffer.alloc(padded(bytes.length) - bytes.length));
    offset += padded(bytes.length);
  });
  for (const [owner, key] of references) owner[key] = renumber.get(owner[key]);
  json.bufferViews = kept;
  json.buffers[0].byteLength = offset;
  return { json, bin: Buffer.concat(parts) };
}
