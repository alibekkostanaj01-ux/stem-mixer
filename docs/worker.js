// Запускает нейросеть в отдельном потоке, чтобы страница не зависала.
import * as ort from "./vendor/ort.webgpu.min.mjs";
import { FRAMES, SEGMENT, addFromSpectrum, separate, settle, toSpectrum, toWav } from "./dsp.js";

const here = (path) => new URL(path, import.meta.url).href;
const SONG = {
  url: here("./model/htdemucs_6s.onnx"), size: 61400000,
  outputs: ["drums", "bass", "other", "vocals", "guitar", "piano"],      // порядок выходов модели
};
// В репозитории лежит только схема этой модели. Веса браузер берёт у источника и сверяет
// контрольную сумму. То же самое делает guitars.py.
const GUITARS = {
  url: here("./model/guitars.onnx"), size: 6600000,
  outputs: ["lead", "rhythm"],
  weights: {
    url: "https://huggingface.co/noblebarkrr/mvsepless_resources/resolve/426e5313ae90bec5840bbe9930217dee1235e36b/htdemucs/demucs4_lead_rhythm_guitar_drypaint.ckpt",
    size: 109822623, sha256: "946ffd50d7f2fd87e447d880525283e88bd9061e1b428d4f1d380e764d54d618",
  },
};
const RUNTIME = { url: here("./vendor/ort-wasm-simd-threaded.asyncify.wasm?v=1.31.1"), size: 28750000 };
const PEAKS = 1400;
let session = null, opened = null, engine = null;

ort.env.wasm.wasmPaths = here("./vendor/");
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(8, Math.max(1, (navigator.hardwareConcurrency || 2) >> 1)) : 1;
ort.env.logLevel = "error";

// Скачивает файл один раз и хранит его в браузере; onBytes получает число скачанных байт.
const kept = new Map();    // то, что не удалось положить в хранилище браузера
async function fetchOnce({ url, sha256 }, onBytes = () => {}) {
  if (kept.has(url)) return kept.get(url);
  let cache = null;
  try {
    cache = await caches.open("stem-mixer-1");
    const hit = await cache.match(url);
    if (hit) return new Uint8Array(await hit.arrayBuffer());
  } catch { /* хранилище запрещено: просто скачаем */ }
  const failed = "Не удалось скачать модель. Проверьте интернет и добавьте песню ещё раз.";
  const chunks = [];
  let size = 0;
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(res.status);
    for (const reader = res.body.getReader(); ;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.length;
      onBytes(size);
    }
  } catch { throw new Error(failed); }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) { bytes.set(c, at); at += c.length; }
  if (sha256) {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    if ([...digest].map((b) => b.toString(16).padStart(2, "0")).join("") !== sha256) throw new Error("Файл модели повреждён.");
  }
  try { await cache.put(url, new Response(bytes)); } catch { kept.set(url, bytes); }
  return bytes;
}

async function start(kind, model) {
  const [bytes, weights] = await Promise.all([fetchOnce(model), model.weights && fetchOnce(model.weights)]);
  session = await ort.InferenceSession.create(bytes, {
    executionProviders: [kind], graphOptimizationLevel: "all",
    externalData: weights ? [{ path: "guitars.ckpt", data: weights }] : [],
  });
  opened = model;
  engine = kind;
}

// Держим открытой одну модель: две сразу могут не поместиться в память видеокарты.
async function close() {
  const old = session;
  session = opened = null;
  try { await old?.release(); } catch { /* уже закрыта */ }
}

async function open(model) {
  if (opened === model) return;
  await close();
  if (engine === "webgpu") {
    try { return await start("webgpu", model); } catch (e) { console.warn("WebGPU недоступен:", e); await close(); }
  }
  await start("wasm", model);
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
  return opened.outputs.map((_, s) => {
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
  const model = opened;
  await close();
  await start("wasm", model);
  return infer(mix);
}

let guitars = false;       // удалось ли скачать модель гитар
/** Скачивает всё нужное с общим процентом. */
async function prepare(report, prefer) {
  if (guitars) return;
  const parts = [RUNTIME, SONG, GUITARS, GUITARS.weights], got = parts.map(() => 0);
  const total = parts.reduce((sum, p) => sum + p.size, 0);
  const get = (i) => fetchOnce(parts[i], (size) => {
    got[i] = size;
    report(Math.min(1, got.reduce((a, b) => a + b) / total));
  });
  const pair = Promise.all([get(2), get(3)]).then(() => true, (e) => { console.warn("Модель гитар недоступна:", e); return false; });
  const [runtime] = await Promise.all([get(0), get(1)]);
  guitars = await pair;
  report(null);
  if (engine) return;
  ort.env.wasm.wasmBinary = runtime;
  let gpu = null;
  try { if (prefer !== "wasm") gpu = await navigator.gpu?.requestAdapter({ powerPreference: "high-performance" }); } catch { /* нет WebGPU */ }
  // Эмуляция видеокарты медленнее обычного процессора.
  engine = gpu && !(gpu.info?.isFallbackAdapter ?? gpu.isFallbackAdapter) ? "webgpu" : "wasm";
}

self.onmessage = async ({ data }) => {
  try {
    await prepare((value) => postMessage({ type: "download", value }), data.prefer);
    const share = guitars ? 0.5 : 1;        // обе модели считают примерно одинаково долго
    const step = (from) => (value) => postMessage({ type: "progress", value: from + value * share, engine });
    await open(SONG);
    const found = await separate(data.left, data.right, SONG.outputs.length, run, step(0));
    const stems = Object.fromEntries(SONG.outputs.map((name, s) => [name, found[s]]));
    let warning = "Гитара осталась одной дорожкой: модель для двух гитар не скачалась. Проверьте интернет и добавьте песню ещё раз.";
    if (guitars) {
      try {
        const whole = stems.guitar;
        await open(GUITARS);
        const both = await separate(...whole, 2, run, step(share));
        settle(whole, both);
        delete stems.guitar;
        GUITARS.outputs.forEach((name, s) => { stems[name] = both[s]; });
        warning = null;
      } catch (e) {
        console.warn("Гитары не разделились:", e);
        warning = "Гитара осталась одной дорожкой: браузеру не хватило памяти, чтобы разделить её на две.";
      }
    }
    let top = 0;
    for (const stem of Object.values(stems)) for (const c of stem) for (let i = 0; i < c.length; i++) top = Math.max(top, Math.abs(c[i]));
    const scale = top > 0.999 ? 0.999 / top : 1;
    const peaks = {}, files = {};
    for (const name of Object.keys(stems)) {
      const [l, r] = stems[name], n = l.length;
      peaks[name] = Array.from({ length: PEAKS }, (_, i) => {
        let peak = 0;
        const to = Math.floor(((i + 1) * n) / PEAKS);
        for (let k = Math.floor((i * n) / PEAKS); k < to; k++) peak = Math.max(peak, Math.abs(l[k]), Math.abs(r[k]));
        return Math.round(peak * scale * 1000) / 1000;
      });
      files[name] = toWav(l, r, scale);
      delete stems[name];
    }
    postMessage({ type: "done", peaks, files, warning });
  } catch (e) {
    postMessage({ type: "error", message: e?.message || String(e) });
  }
};
