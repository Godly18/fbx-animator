// Physics jobs: the package the phone sends to a server-side runner and the result that comes back.
// Pure JS (browser, WebView and Node). One binary container holds plain JSON plus the typed arrays (mesh points, poses, targets) that would be
// huge as JSON:   "FBXJ" | u32 header length | header JSON (utf-8) | padding to 8 | blobs (each aligned to 8 bytes)
// A typed array inside the JSON is replaced by {"$ta": "Float64Array", "o": byteOffset, "n": length}. gzip is optional on top (the container is detected by its magic).

export const JOB_FORMAT = 'fbx-animator-physics/1';
export const RESULT_FORMAT = 'fbx-animator-physics-result/1';

const TYPES = { Float32Array, Float64Array, Uint8Array, Uint16Array, Uint32Array, Int32Array, Int16Array, Int8Array };
const MAGIC = [0x46, 0x42, 0x58, 0x4a]; // "FBXJ"
const align8 = (n) => (n + 7) & ~7;

export function pack(obj) {
  const blobs = []; let size = 0;
  const walk = (v) => {
    if (v === null || typeof v !== 'object') return v;
    if (ArrayBuffer.isView(v) && !(v instanceof DataView)) {
      const name = v.constructor.name; if (!TYPES[name]) throw new Error(`pack: unsupported array type ${name}`);
      const off = align8(size); blobs.push({ off, v }); size = off + v.byteLength; return { $ta: name, o: off, n: v.length };
    }
    if (Array.isArray(v)) return v.map(walk);
    const out = {}; for (const k of Object.keys(v)) { if (v[k] !== undefined) out[k] = walk(v[k]); } return out;
  };
  const head = new TextEncoder().encode(JSON.stringify(walk(obj)));
  const start = align8(8 + head.length); const out = new Uint8Array(start + size);
  out.set(MAGIC, 0); new DataView(out.buffer).setUint32(4, head.length, true); out.set(head, 8);
  for (const b of blobs) out.set(new Uint8Array(b.v.buffer, b.v.byteOffset, b.v.byteLength), start + b.off);
  return out;
}

export function isContainer(bytes) { return bytes && bytes.length >= 8 && MAGIC.every((m, i) => bytes[i] === m); }

export function unpack(input) {
  let bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (!isContainer(bytes)) throw new Error('Not a physics package (bad header).');
  if (bytes.byteOffset % 8) bytes = bytes.slice(); // typed array views need an aligned buffer
  const hl = new DataView(bytes.buffer, bytes.byteOffset).getUint32(4, true);
  if (8 + hl > bytes.length) throw new Error('Physics package is cut short (header).');
  const head = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + hl))); const start = align8(8 + hl);
  const walk = (v) => {
    if (v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map(walk);
    if (typeof v.$ta === 'string') {
      const T = TYPES[v.$ta]; if (!T) throw new Error(`Unknown array type ${v.$ta}.`);
      const at = bytes.byteOffset + start + v.o; if (start + v.o + v.n * T.BYTES_PER_ELEMENT > bytes.length) throw new Error('Physics package is cut short (data).');
      return new T(bytes.buffer, at, v.n);
    }
    const out = {}; for (const k of Object.keys(v)) out[k] = walk(v[k]); return out;
  };
  return walk(head);
}

const hasStreams = () => typeof CompressionStream === 'function' && typeof DecompressionStream === 'function' && typeof Response === 'function' && typeof Blob === 'function';
async function through(bytes, stream) { return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer()); }
/** gzip when the platform can; otherwise the bytes unchanged (gunzip() tells them apart by the gzip magic). */
export async function gzip(bytes) { return hasStreams() ? through(bytes, new CompressionStream('gzip')) : bytes; }
export async function gunzip(bytes) {
  if (!(bytes[0] === 0x1f && bytes[1] === 0x8b)) return bytes;
  if (!hasStreams()) throw new Error('This device cannot unzip the physics result (no DecompressionStream).');
  return through(bytes, new DecompressionStream('gzip'));
}

/** The package for the runner. cfg is exactly what simulate() takes. */
export const packJob = (id, cfg) => pack({ format: JOB_FORMAT, id, cfg });
export function unpackJob(bytes) {
  const j = unpack(bytes); if (j.format !== JOB_FORMAT) throw new Error(`Unknown physics package format "${j.format}".`);
  return j;
}
/** The result: what simulate() returned (static bodies are left out, nothing reads them), or { error }. */
export function packResult(id, res, extra = {}) {
  if (res && res.error) return pack({ format: RESULT_FORMAT, id, error: String(res.error), ...extra });
  const bodies = {}; for (const [k, v] of Object.entries(res.bodies || {})) bodies[k] = v;
  return pack({ format: RESULT_FORMAT, id, frames: res.frames, bodies, contacts: res.contacts || [], ...extra });
}
export function unpackResult(bytes) {
  const r = unpack(bytes); if (r.format !== RESULT_FORMAT) throw new Error(`Unknown physics result format "${r.format}".`);
  if (r.error) throw new Error(r.error);
  return r;
}
