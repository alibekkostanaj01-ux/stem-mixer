// Находит доли и аккорды по готовым дорожкам. Работает отдельным потоком, чтобы страница не замирала.
import { RATE, fft } from "./dsp.js";

const DOWN = 8, SLOW = RATE / DOWN;            // для нот хватает звука до 2,7 кГц
const N = 4096;
const STEP = 441, TICK = STEP / RATE;          // 10 мс: точность поиска долей
const LOW = 36, NOTES = 52, PER = 3, PARTIALS = 9;    // ноты от до большой октавы, по три полоски на полутон
const LANES = 70 * PER;

export const TYPES = {
  "": [0, 4, 7], m: [0, 3, 7], 7: [0, 4, 7, 10], m7: [0, 3, 7, 10], maj7: [0, 4, 7, 11], sus4: [0, 5, 7], 5: [0, 7],
};
// Редкие аккорды выбираем, только если они подходят заметно лучше обычных.
const CAUTION = { "": 0, m: 0, 7: 0.08, m7: 0.08, maj7: 0.09, sus4: 0.09, 5: 0.03 };
const CHANGE = 0.28, BASS = 0.24, FAINT = 0.5, IN_KEY = 0.03, HINT = 0.15;

/** Стерео -> левый и правый каналы с частотой SLOW. */
function slow([left, right]) {
  const half = 32, taps = new Float32Array(half * 2 + 1);
  let sum = 0;
  for (let i = -half; i <= half; i++) {
    const x = (Math.PI * i * 0.9) / DOWN;
    taps[i + half] = (i ? Math.sin(x) / x : 1) * (0.54 + 0.46 * Math.cos((Math.PI * i) / half));
    sum += taps[i + half];
  }
  const n = Math.floor(left.length / DOWN), out = [new Float32Array(n), new Float32Array(n)];
  [left, right].forEach((input, c) => {
    for (let k = 0; k < n; k++) {
      let v = 0;
      for (let i = Math.max(-half, -k * DOWN); i <= half && k * DOWN + i < input.length; i++) v += input[k * DOWN + i] * taps[i + half];
      out[c][k] = v / sum;
    }
  });
  return out;
}

/** Сила ударов каждые 10 мс: рост громкости внизу и вверху спектра. */
function attacks([left, right]) {
  const n = Math.floor(left.length / STEP), out = new Float32Array(n), smooth = 0.02;
  let low = 0, before = [0, 0];
  for (let k = 0; k < n; k++) {
    let a = 0, b = 0;
    for (let i = k * STEP; i < (k + 1) * STEP; i++) {
      const x = left[i] + right[i];
      low += (x - low) * smooth;
      a += low * low;
      b += (x - low) ** 2;
    }
    const now = [Math.log10(a / STEP + 1e-6), Math.log10(b / STEP + 1e-6)];
    if (k) out[k] = Math.max(0, now[0] - before[0]) + Math.max(0, now[1] - before[1]);
    before = now;
  }
  let mean = 0;
  for (const v of out) mean += v * v;
  mean = Math.sqrt(mean / Math.max(1, n)) + 1e-9;
  return out.map((v) => v / mean);
}

/** Доли: сначала темп по повторяемости ударов, потом лучшая цепочка долей с этим темпом. */
export function findBeats(a, b) {
  const n = a.length, hits = new Float32Array(n);
  for (let i = 0; i < n; i++) for (let d = -3; d <= 3; d++) hits[i] += ((a[i + d] || 0) + 0.4 * (b[i + d] || 0)) * Math.exp(-d * d / 4);
  const mean = hits.reduce((s, v) => s + v, 0) / n;
  for (let i = 0; i < n; i++) hits[i] -= mean;
  let period = 50, best = -Infinity;
  const again = (lag) => { let s = 0; for (let i = lag; i < n; i++) s += hits[i] * hits[i - lag]; return s / Math.max(1, n - lag); };
  for (let lag = 32; lag <= 100; lag++) {
    const score = (again(lag) + 0.25 * again(lag * 2) + 0.15 * again(lag * 4)) * Math.exp(-0.5 * (Math.log2(lag / 52) / 0.7) ** 2);
    if (score > best) { best = score; period = lag; }
  }
  const total = new Float32Array(n), from = new Int32Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    let top = 0;
    for (let j = i - Math.round(period * 1.5); j <= i - Math.round(period * 0.6); j++) {
      if (j < 0) continue;
      const score = total[j] - 60 * Math.log2((i - j) / period) ** 2;
      if (score > top) { top = score; from[i] = j; }
    }
    total[i] = hits[i] + top;
  }
  let at = n - 1;
  for (let i = Math.max(0, n - Math.round(period * 1.2)); i < n; i++) if (total[i] > total[at]) at = i;
  const beats = [];
  for (; at >= 0; at = from[at]) beats.unshift(at * TICK);
  while (beats.length && beats[0] > period * TICK * 0.7) beats.unshift(beats[0] - period * TICK);
  return { beats: beats.filter((t) => t >= 0), period: period * TICK };
}

/** Спектр по нотам для каждого отрезка между долями. */
function perBeat(sound, edges, tune, window) {
  const [left, right] = sound, re = new Float32Array(N), im = new Float32Array(N);
  const lanes = Float32Array.from({ length: LANES }, (_, i) => (440 * 2 ** ((LOW - 69 + (i - 1) / PER + tune) / 12) * N) / SLOW);
  return edges.slice(0, -1).map((start, e) => {
    const end = edges[e + 1], out = new Float32Array(LANES), shots = Math.max(1, Math.round((end - start) / 0.12));
    for (let s = 0; s < shots; s++) {
      const middle = Math.round((start + ((s + 0.5) / shots) * (end - start)) * SLOW) - (window >> 1);
      re.fill(0); im.fill(0);
      for (let i = 0; i < window; i++) {
        const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / window);
        re[i] = (left[middle + i] || 0) * w;
        im[i] = (right[middle + i] || 0) * w;
      }
      fft(re, im, -1);
      const loud = (k) => Math.sqrt(re[k] ** 2 + im[k] ** 2 + re[N - k] ** 2 + im[N - k] ** 2);
      for (let i = 0; i < LANES; i++) {
        const k = Math.floor(lanes[i]), f = lanes[i] - k;
        if (k + 1 < N / 2) out[i] += (loud(k) * (1 - f) + loud(k + 1) * f) / shots;
      }
    }
    return out;
  });
}

/** На сколько полутонов гитара настроена выше или ниже нормы. */
function detune(sound, edges, window) {
  let x = 0, y = 0;
  const every = Math.max(1, Math.floor(edges.length / 60));
  for (let e = 0; e + 1 < edges.length; e += every) {
    const [s] = perBeat(sound, [edges[e], edges[e + 1]], 0, window);
    for (let i = 13 * PER; i + PER <= 50 * PER; i += PER) {
      for (let k = 0; k < PER; k++) {
        const angle = (2 * Math.PI * (k - 1)) / PER, v = s[i + k] ** 2;
        x += v * Math.cos(angle); y += v * Math.sin(angle);
      }
    }
  }
  return Math.atan2(y, x) / (2 * Math.PI);
}

/** Какие ноты звучат: подбирает смесь нот с обертонами, похожую на спектр. */
const shapes = Array.from({ length: NOTES }, (_, note) => {
  const shape = new Float32Array(LANES);
  for (let h = 1; h <= PARTIALS; h++) {
    const at = (note + 12 * Math.log2(h)) * PER + 1;
    for (let i = Math.max(0, Math.floor(at) - 2); i <= Math.min(LANES - 1, at + 3); i++) shape[i] += 0.75 ** (h - 1) * Math.exp(-((i - at) ** 2) / 1.1);
  }
  return shape;
});
function notesIn(spectrum) {
  const flat = new Float32Array(LANES), reach = 9 * PER;
  for (let i = 0; i < LANES; i++) {           // убираем окраску звука: важны пики, а не громкость баса
    let sum = 0, count = 0;
    for (let j = Math.max(0, i - reach); j <= Math.min(LANES - 1, i + reach); j++) { sum += spectrum[j]; count++; }
    flat[i] = Math.max(0, spectrum[i] - sum / count) / (sum / count + 1e-7) ** 0.7;
  }
  const amount = new Float32Array(NOTES).fill(0.1), guess = new Float32Array(LANES);
  for (let round = 0; round < 40; round++) {
    guess.fill(1e-6);
    for (let k = 0; k < NOTES; k++) for (let i = 0; i < LANES; i++) guess[i] += amount[k] * shapes[k][i];
    for (let k = 0; k < NOTES; k++) {
      let up = 0, down = 1e-6;
      for (let i = 0; i < LANES; i++) { up += shapes[k][i] * flat[i]; down += shapes[k][i] * guess[i]; }
      amount[k] *= up / down;
    }
  }
  return amount;
}

function chroma(notes, from, to) {
  const out = new Float32Array(12);
  for (let k = from; k < to; k++) out[(k + LOW) % 12] += notes[k];
  const top = Math.hypot(...out) + 1e-9;
  return out.map((v) => v / top);
}

const choices = [];
for (const type of Object.keys(TYPES)) for (let root = 0; root < 12; root++) {
  const want = new Float32Array(12);
  TYPES[type].forEach((step, i) => { want[(root + step) % 12] = i > 2 ? 0.7 : 1; });
  const size = Math.hypot(...want);
  choices.push({ root, type, want: want.map((v) => v / size) });
}

const SCALE = [0, 2, 4, 5, 7, 9, 11];
/** Мажорная гамма, в которую укладывается больше всего звука. По ней же выбираем диезы или бемоли. */
function keyOf(weight) {
  const inside = (k) => SCALE.reduce((s, i) => s + weight[(k + i) % 12], 0);
  let key = 0;
  for (let k = 1; k < 12; k++) if (inside(k) > inside(key)) key = k;
  return key;
}

/** Сжимает дорожку до того, что нужно для аккордов, чтобы не держать в памяти весь звук. */
export function reduce(channels, withHits) {
  return { sound: slow(channels), hits: withHits ? attacks(channels) : null };
}

/** Громкость каждого отрезка между долями. */
const loudness = ([left, right], edges) => edges.slice(0, -1).map((start, e) => {
  const from = Math.floor(start * SLOW), to = Math.min(left.length, Math.floor(edges[e + 1] * SLOW));
  let sum = 0;
  for (let i = from; i < to; i++) sum += left[i] ** 2 + right[i] ** 2;
  return Math.sqrt(sum / Math.max(1, to - from));
});

/**
 * parts: { rhythm, bass, drums, rest } после reduce().
 * rest – остальные инструменты: они негромко подсказывают аккорд там, где ритм-гитара молчит.
 * Возвращает доли и аккорды. quiet – ритм-гитара здесь почти не слышна, root = null – тишина.
 */
export function findChords(parts, window = 2048) {
  const guitar = parts.rhythm.sound, seconds = guitar[0].length / SLOW;
  const sound = guitar.map((channel, c) => {
    const out = channel.slice();
    for (const other of parts.rest || []) for (let i = 0; i < out.length; i++) out[i] += HINT * other.sound[c][i];
    return out;
  });
  const { beats, period } = findBeats(parts.drums.hits, parts.rhythm.hits);
  const edges = [0, ...beats.filter((t) => t > period * 0.35 && t < seconds - period * 0.35), seconds];
  const low = parts.bass.sound;
  const tune = detune(sound, edges, window);
  const heard = perBeat(sound, edges, tune, window), under = perBeat(low, edges, tune, window);
  const playing = loudness(guitar, edges), all = loudness(sound, edges);
  const usual = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length * 0.8)] || 0;
  const audible = Math.max(usual(playing) * 0.06, 1e-4), present = Math.max(usual(all) * 0.02, 1e-4);
  const quiet = playing.map((v) => v < audible), silent = all.map((v) => v < present);

  const whole = new Float32Array(12);
  const fits = heard.map((spectrum, e) => {
    const notes = notesIn(spectrum), all = chroma(notes, 0, NOTES), bottom = chroma(notes, 0, 20);
    const bass = chroma(notesIn(under[e]), 0, 24);
    all.forEach((v, i) => { whole[i] += v; });
    return choices.map(({ root, type, want }) => {
      let same = 0;
      for (let i = 0; i < 12; i++) same += all[i] ** FAINT * want[i];
      const size = Math.hypot(...all.map((v) => v ** FAINT)) + 1e-9;
      return same / size - CAUTION[type] + BASS * (0.6 * bass[root] + 0.4 * bottom[root]);
    });
  });
  // Аккорды из нот тональности песни встречаются чаще прочих.
  const key = keyOf(whole);
  choices.forEach(({ root, type }, c) => {
    if (TYPES[type].every((step) => SCALE.includes((root + step - key + 24) % 12))) for (const fit of fits) fit[c] += IN_KEY;
  });
  // Лучшая цепочка: аккорд меняется, только если это окупается.
  const back = [];
  let score = [...fits[0]];
  for (let e = 1; e < fits.length; e++) {
    let top = 0;
    for (let c = 1; c < score.length; c++) if (score[c] > score[top]) top = c;
    const link = new Uint8Array(score.length), next = new Array(score.length);
    for (let c = 0; c < score.length; c++) {
      const stay = score[c] >= score[top] - CHANGE;
      link[c] = stay ? c : top;
      next[c] = (stay ? score[c] : score[top] - CHANGE) + fits[e][c];
    }
    back.push(link);
    score = next;
  }
  let at = score.indexOf(Math.max(...score));
  const path = [at];
  for (let e = back.length - 1; e >= 0; e--) path.unshift(at = back[e][at]);

  // G5 рядом с Gm – тот же аккорд, в котором терции почти не слышно: называем их одинаково.
  const twin = (c, near) => near !== undefined && choices[c].type === "5" && choices[near].root === choices[c].root && ["", "m"].includes(choices[near].type);
  for (let e = 1; e < path.length; e++) if (twin(path[e], path[e - 1])) path[e] = path[e - 1];
  for (let e = path.length - 2; e >= 0; e--) if (twin(path[e], path[e + 1])) path[e] = path[e + 1];

  const chords = [];
  path.forEach((c, e) => {
    const { root, type } = silent[e] ? { root: null, type: "" } : choices[c], last = chords.at(-1);
    if (last && last.root === root && last.type === type && (root === null || last.quiet === quiet[e])) last.end = edges[e + 1];
    else chords.push({ start: edges[e], end: edges[e + 1], root, type, quiet: quiet[e] });
  });
  return { chords, beats, flats: [5, 10, 3, 8, 1].includes(key), tune };
}

// Страница присылает дорожки по одной, а в конце просит посчитать аккорды.
if (typeof WorkerGlobalScope !== "undefined") {
  const parts = { rest: [] };
  self.onmessage = ({ data }) => {
    try {
      if (data.role === "rest") parts.rest.push(reduce(data.channels, false));
      else if (data.role) parts[data.role] = reduce(data.channels, data.role !== "bass");
      postMessage(data.role ? {} : { found: findChords(parts) });
    } catch (e) { postMessage({ error: e?.message || String(e) }); }
  };
}
