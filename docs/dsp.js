// Преобразование Фурье и нарезка песни точно так же, как это делает Demucs.
export const RATE = 44100;
export const SEGMENT = 343980;           // 7,8 секунды: такой отрезок ждёт модель
const N = 4096, HOP = 1024, BINS = 2048, PAD = 1536;
export const FRAMES = Math.ceil(SEGMENT / HOP);

const windowed = new Float32Array(N), cos = new Float32Array(N / 2), sin = new Float32Array(N / 2);
const reversed = new Uint16Array(N);
for (let i = 0; i < N; i++) {
  windowed[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N);
  let r = 0;
  for (let b = 0; b < 12; b++) r |= ((i >> b) & 1) << (11 - b);
  reversed[i] = r;
}
for (let i = 0; i < N / 2; i++) {
  cos[i] = Math.cos((2 * Math.PI * i) / N);
  sin[i] = Math.sin((2 * Math.PI * i) / N);
}

// Комплексное БПФ на месте для 4096 отсчётов; sign = -1 прямое, +1 обратное без деления на N.
export function fft(re, im, sign) {
  for (let i = 0; i < N; i++) {
    const j = reversed[i];
    if (j > i) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let half = 1; half < N; half *= 2) {
    const step = N / 2 / half;
    for (let start = 0; start < N; start += half * 2) {
      for (let k = 0; k < half; k++) {
        const c = cos[k * step], s = sign * sin[k * step];
        const a = start + k, b = a + half;
        const x = re[b] * c - im[b] * s, y = re[b] * s + im[b] * c;
        re[b] = re[a] - x; im[b] = im[a] - y;
        re[a] += x; im[a] += y;
      }
    }
  }
}

const re = new Float32Array(N), im = new Float32Array(N);

/** mix: [левый | правый] по SEGMENT отсчётов -> спектр [4, BINS, FRAMES]. */
export function toSpectrum(mix) {
  const plane = BINS * FRAMES, out = new Float32Array(4 * plane);
  for (let f = 0; f < FRAMES; f++) {
    for (let i = 0; i < N; i++) {
      let p = f * HOP - PAD + i;
      if (p < 0) p = -p;
      else if (p >= SEGMENT) p = 2 * SEGMENT - 2 - p;
      re[i] = mix[p] * windowed[i];
      im[i] = mix[SEGMENT + p] * windowed[i];
    }
    fft(re, im, -1);              // два вещественных канала за одно преобразование
    for (let k = 0; k < BINS; k++) {
      const m = (N - k) % N, at = k * FRAMES + f;
      out[at] = (re[k] + re[m]) / 128;
      out[plane + at] = (im[k] - im[m]) / 128;
      out[2 * plane + at] = (im[k] + im[m]) / 128;
      out[3 * plane + at] = (re[m] - re[k]) / 128;
    }
  }
  return out;
}

/** Прибавляет к out ([левый | правый]) звук из спектра одного инструмента. */
export function addFromSpectrum(spec, base, out) {
  const plane = BINS * FRAMES, gain = 64 / (1.5 * N);
  for (let f = 0; f < FRAMES; f++) {
    re[BINS] = im[BINS] = 0;
    re[0] = spec[base + f];
    im[0] = spec[base + 2 * plane + f];
    for (let k = 1; k < BINS; k++) {
      const at = base + k * FRAMES + f;
      const ar = spec[at], ai = spec[at + plane], br = spec[at + 2 * plane], bi = spec[at + 3 * plane];
      re[k] = ar - bi; im[k] = ai + br;
      re[N - k] = ar + bi; im[N - k] = br - ai;
    }
    fft(re, im, 1);
    const start = f * HOP - PAD;
    const from = Math.max(0, -start), to = Math.min(N, SEGMENT - start);
    for (let i = from; i < to; i++) {
      const w = windowed[i] * gain;
      out[start + i] += re[i] * w;
      out[SEGMENT + start + i] += im[i] * w;
    }
  }
}

/**
 * Делит песню на отрезки с перекрытием и склеивает результат.
 * run(mix) возвращает массив из sources стереодорожек [левый | правый].
 */
export async function separate(left, right, sources, run, onProgress) {
  const total = left.length;
  let mean = 0, square = 0;
  for (let i = 0; i < total; i++) mean += (left[i] + right[i]) / 2;
  mean /= total;
  for (let i = 0; i < total; i++) square += ((left[i] + right[i]) / 2 - mean) ** 2;
  const std = Math.sqrt(square / Math.max(1, total - 1)) + 1e-8;

  const stems = Array.from({ length: sources }, () => [new Float32Array(total), new Float32Array(total)]);
  const weights = new Float32Array(total);
  const stride = Math.floor(SEGMENT * 0.75), count = Math.ceil(total / stride);
  for (let n = 0; n < count; n++) {
    onProgress(n / count);
    const offset = n * stride, length = Math.min(SEGMENT, total - offset);
    const shift = Math.floor((SEGMENT - length) / 2);     // короткий хвост дополняем соседним звуком
    const mix = new Float32Array(SEGMENT * 2);
    for (let i = 0; i < SEGMENT; i++) {
      const p = offset - shift + i;
      if (p < 0 || p >= total) continue;
      mix[i] = (left[p] - mean) / std;
      mix[SEGMENT + i] = (right[p] - mean) / std;
    }
    const parts = await run(mix);
    for (let i = 0; i < length; i++) {
      const w = Math.min(i + 1, SEGMENT - i) / (SEGMENT / 2);
      weights[offset + i] += w;
      for (let s = 0; s < sources; s++) {
        stems[s][0][offset + i] += w * parts[s][shift + i];
        stems[s][1][offset + i] += w * parts[s][SEGMENT + shift + i];
      }
    }
  }
  for (const stem of stems) for (const channel of stem) {
    for (let i = 0; i < total; i++) channel[i] = (channel[i] / weights[i]) * std + mean;
  }
  onProgress(1);
  return stems;
}

/** Делит остаток поровну, чтобы части вместе звучали точно как целая дорожка. */
export function settle(whole, parts) {
  for (let c = 0; c < whole.length; c++) {
    for (let i = 0; i < whole[c].length; i++) {
      let rest = whole[c][i];
      for (const p of parts) rest -= p[c][i];
      for (const p of parts) p[c][i] += rest / parts.length;
    }
  }
}

/** Стерео 16 бит в файл WAV. */
export function toWav(left, right, scale = 1) {
  const n = left.length, buffer = new ArrayBuffer(44 + n * 4), view = new DataView(buffer);
  const text = (at, s) => { for (let i = 0; i < 4; i++) view.setUint8(at + i, s.charCodeAt(i)); };
  text(0, "RIFF"); view.setUint32(4, 36 + n * 4, true); text(8, "WAVE");
  text(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 2, true);
  view.setUint32(24, RATE, true); view.setUint32(28, RATE * 4, true); view.setUint16(32, 4, true); view.setUint16(34, 16, true);
  text(36, "data"); view.setUint32(40, n * 4, true);
  const pcm = new Int16Array(buffer, 44);
  for (let i = 0; i < n; i++) {
    pcm[2 * i] = Math.max(-32768, Math.min(32767, Math.round(left[i] * scale * 32767)));
    pcm[2 * i + 1] = Math.max(-32768, Math.min(32767, Math.round(right[i] * scale * 32767)));
  }
  return new Blob([buffer], { type: "audio/wav" });
}
