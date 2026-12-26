// Запускает нейросеть в отдельном потоке, чтобы страница не зависала.
import * as ort from "./vendor/ort.webgpu.min.mjs";
import { FRAMES, SEGMENT, addFromSpectrum, separate, toSpectrum, toWav } from "./dsp.js";

const ORDER = ["drums", "bass", "other", "vocals", "guitar", "piano"];   // порядок выходов модели
const MODEL = new URL("./model/htdemucs_6s.onnx", import.meta.url).href;
const MODEL_BYTES = 61400000;
const PEAKS = 1400;
let session = null, engine = null;

ort.env.wasm.wasmPaths = new URL("./vendor/", import.meta.url).href;
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(8, Math.max(1, (navigator.hardwareConcurrency || 2) >> 1)) : 1;
ort.env.logLevel = "error";

async function loadModel(report) {
  let cache = null;
  try {
    cache = await caches.open("stem-mixer-model-1");
    const hit = await cache.match(MODEL);
    if (hit) return new Uint8Array(await hit.arrayBuffer());
  } catch { /* хранилище запрещено: просто скачаем */ }
  const res = await fetch(MODEL);
  if (!res.ok) throw new Error("Не удалось скачать модель. Проверьте интернет и попробуйте ещё раз.");
  const total = Number(res.headers.get("Content-Length")) || MODEL_BYTES;
  const chunks = [];
  let size = 0;
  for (const reader = res.body.getReader(); ;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
    report(Math.min(1, size / total));
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) { bytes.set(c, at); at += c.length; }
  try { await cache?.put(MODEL, new Response(bytes)); } catch { /* нет места: не страшно */ }
  return bytes;
}

async function start(kind, bytes) {
  session = await ort.InferenceSession.create(bytes, { executionProviders: [kind], graphOptimizationLevel: "all" });
  engine = kind;
}

async function infer(mix) {
  const feeds = {
    mix: new ort.Tensor("float32", mix, [1, 2, SEGMENT]),
    spec: new ort.Tensor("float32", toSpectrum(mix), [1, 4, 2048, FRAMES]),
  };
  const { freq, time } = await session.run(feeds);
  const f = await freq.getData(), t = await time.getData();
  freq.dispose(); time.dispose();
  const plane = 4 * 2048 * FRAMES;
  return ORDER.map((_, s) => {
    const out = t.slice(s * 2 * SEGMENT, (s + 1) * 2 * SEGMENT);
    addFromSpectrum(f, s * plane, out);
    return out;
  });
}

const broken = (parts) => parts.some((p) => { for (let i = 0; i < p.length; i += 97) if (!Number.isFinite(p[i])) return true; return false; });

async function run(mix) {
  try {
    const parts = await infer(mix);
    if (engine !== "webgpu" || !broken(parts)) return parts;
  } catch (e) {
    if (engine !== "webgpu") throw e;
    console.warn("Видеокарта не справилась, считаю на процессоре:", e);
  }
  // Видеокарта ошиблась или ей не хватило памяти: продолжаем на процессоре.
  try { await session.release(); } catch { /* уже закрыта */ }
  await start("wasm", await loadModel(() => {}));
  return infer(mix);
}

async function prepare(report, prefer) {
  if (session) return;
  const bytes = await loadModel(report);
  report(null);
  let gpu = null;
  try { if (prefer !== "wasm") gpu = await navigator.gpu?.requestAdapter({ powerPreference: "high-performance" }); } catch { /* нет WebGPU */ }
  if (gpu) {
    try { return await start("webgpu", bytes); } catch (e) { console.warn("WebGPU недоступен:", e); }
  }
  await start("wasm", bytes);
}

self.onmessage = async ({ data }) => {
  try {
    await prepare((value) => postMessage({ type: "download", value }), data.prefer);
    const stems = await separate(data.left, data.right, ORDER.length, run,
      (value) => postMessage({ type: "progress", value, engine }));
    let top = 0;
    for (const stem of stems) for (const c of stem) for (let i = 0; i < c.length; i++) top = Math.max(top, Math.abs(c[i]));
    const scale = top > 0.999 ? 0.999 / top : 1;
    const peaks = {}, files = {};
    ORDER.forEach((name, s) => {
      const [l, r] = stems[s], n = l.length;
      peaks[name] = Array.from({ length: PEAKS }, (_, i) => {
        let peak = 0;
        const to = Math.floor(((i + 1) * n) / PEAKS);
        for (let k = Math.floor((i * n) / PEAKS); k < to; k++) peak = Math.max(peak, Math.abs(l[k]), Math.abs(r[k]));
        return Math.round(peak * scale * 1000) / 1000;
      });
      files[name] = toWav(l, r, scale);
      stems[s] = null;
    });
    postMessage({ type: "done", peaks, files });
  } catch (e) {
    postMessage({ type: "error", message: e?.message || String(e) });
  }
};
