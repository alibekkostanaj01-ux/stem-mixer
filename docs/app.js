"use strict";
const TRACKS = [
  { id: "vocals", name: "Вокал", color: "#f0ebdd" },
  { id: "drums", name: "Ударные", color: "#ee6a50" },
  { id: "bass", name: "Бас", color: "#f4b942" },
  { id: "guitar", name: "Гитара", color: "#79bfe6" },     // если гитара осталась одной дорожкой
  { id: "rhythm", name: "Ритм-гитара", color: "#79bfe6" },
  { id: "lead", name: "Главная гитара", color: "#a9b4f5" },
  { id: "piano", name: "Пианино", color: "#8fce9c" },
  { id: "other", name: "Синтезатор и\u00a0остальное", color: "#dc9acb" },
];
const $ = (id) => document.getElementById(id);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

let songs = [];
let current = null;      // id выбранной песни
let loaded = null;       // {id, duration, peaks, top} — волны выбранной песни
let loadToken = 0;       // отсекает ответы для уже закрытой песни
let mix = freshMix();
let polling = 0;
let uploads = 0;

// Дорожки открытой песни. Пока песни нет, показываем полный набор с двумя гитарами.
const shown = () => TRACKS.filter((t) => (loaded ? t.id in loaded.peaks : t.id !== "guitar"));

function freshMix() {
  return Object.fromEntries(TRACKS.map((t) => [t.id, { volume: 100, mute: false, solo: false }]));
}

/* ---------- Звук ---------- */
const audio = {
  ctx: null, master: null, gains: {}, buffers: null, sources: [],
  playing: false, offset: 0, startedAt: 0,

  init() {
    if (this.ctx) return;
    this.ctx = new AudioContext({ sampleRate: 44100 });
    this.master = this.ctx.createGain();
    this.master.connect(this.ctx.destination);
    for (const t of TRACKS) {
      this.gains[t.id] = this.ctx.createGain();
      this.gains[t.id].connect(this.master);
    }
    this.apply(true);
  },
  get position() {
    if (!loaded) return 0;
    const at = this.playing ? this.offset + this.ctx.currentTime - this.startedAt : this.offset;
    return clamp(at, 0, loaded.duration);
  },
  // Все дорожки стартуют в один момент по часам звуковой карты, поэтому не расходятся.
  async play() {
    if (!this.buffers || this.playing) return;
    const buffers = this.buffers;
    await this.ctx.resume();
    if (this.buffers !== buffers || this.playing) return;
    if (this.offset >= loaded.duration - 0.05) this.offset = 0;
    this.startedAt = this.ctx.currentTime + 0.03;
    this.sources = shown().map((t) => {
      const source = this.ctx.createBufferSource();
      source.buffer = this.buffers[t.id];
      source.connect(this.gains[t.id]);
      source.start(this.startedAt, this.offset);
      return source;
    });
    this.playing = true;
    showPlaying();
  },
  pause() {
    if (!this.playing) return;
    this.offset = this.position;
    this.playing = false;
    for (const s of this.sources) { s.stop(); s.disconnect(); }
    this.sources = [];
    showPlaying();
  },
  seek(seconds) {
    if (!loaded) return;
    const resume = this.playing;
    this.pause();
    this.offset = clamp(seconds, 0, loaded.duration);
    if (resume) this.play();
    draw();
  },
  unload() {
    this.pause();
    this.buffers = null;
    this.offset = 0;
  },
  apply(instantly) {
    if (!this.ctx) return;
    const set = (node, value) => instantly
      ? node.gain.setValueAtTime(value, this.ctx.currentTime)
      : node.gain.setTargetAtTime(value, this.ctx.currentTime, 0.015);
    for (const t of TRACKS) set(this.gains[t.id], gainOf(t.id));
    set(this.master, $("master").value / 100);
  },
};

function gainOf(id) {
  const anySolo = shown().some((t) => mix[t.id].solo);
  const m = mix[id];
  return m.mute || (anySolo && !m.solo) ? 0 : m.volume / 100;
}

/* ---------- Дорожки ---------- */
for (const t of TRACKS) {
  const row = document.createElement("div");
  row.className = "track";
  row.style.setProperty("--cap", t.color);
  row.innerHTML = `
    <div><h2>${t.name}</h2><div class="switches">
      <button class="mute" aria-pressed="false">Выкл</button>
      <button class="solo" aria-pressed="false">Соло</button></div></div>
    <canvas class="wave"></canvas>
    <div class="level">
      <input class="fader" type="range" min="0" max="150" value="100" title="Двойной щелчок вернёт 100%">
      <output>100%</output>
      <button class="get"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v11m-5-5 5 5 5-5M5 20h14"/></svg></button>
    </div>`;
  $("tracks").append(row);
  const plain = t.name.replace("\u00a0", " ");
  Object.assign(t, {
    mute: row.querySelector(".mute"), solo: row.querySelector(".solo"),
    row, canvas: row.querySelector("canvas"), fader: row.querySelector(".fader"),
    out: row.querySelector("output"), link: row.querySelector(".get"),
  });
  t.fader.setAttribute("aria-label", `Громкость: ${plain}`);
  t.mute.setAttribute("aria-label", `Выключить: ${plain}`);
  t.solo.setAttribute("aria-label", `Слушать только: ${plain}`);
  t.link.title = "Скачать дорожку в WAV";
  t.link.setAttribute("aria-label", `Скачать дорожку: ${plain}`);

  t.link.addEventListener("click", async () => {
    const { id } = loaded, { name } = songs.find((s) => s.id === id);
    try { save(await backend.stemWav(id, t.id), `${name} - ${plain.toLowerCase()}.wav`); }
    catch (e) { toast(`Дорожка не сохранилась. ${e.message}`); }
  });

  t.fader.addEventListener("input", () => {
    let v = Number(t.fader.value);
    if (Math.abs(v - 100) <= 2 && !t.byKey) v = 100;     // лёгкая «защёлка» на 100%
    change(t.id, { volume: v });
  });
  t.fader.addEventListener("keydown", () => { t.byKey = true; });
  t.fader.addEventListener("pointerdown", () => { t.byKey = false; });
  t.fader.addEventListener("dblclick", () => change(t.id, { volume: 100 }));
  t.mute.addEventListener("click", () => change(t.id, { mute: !mix[t.id].mute }));
  t.solo.addEventListener("click", () => change(t.id, { solo: !mix[t.id].solo }));

  const seekTo = (e) => {
    const box = t.canvas.getBoundingClientRect();
    audio.seek(((e.clientX - box.left) / box.width) * loaded.duration);
  };
  t.canvas.addEventListener("pointerdown", (e) => {
    if (!loaded || e.button) return;
    t.canvas.setPointerCapture(e.pointerId);
    seekTo(e);
  });
  t.canvas.addEventListener("pointermove", (e) => {
    if (loaded && t.canvas.hasPointerCapture(e.pointerId)) seekTo(e);
  });
}

function change(id, patch) {
  Object.assign(mix[id], patch);
  if (current) {
    try { localStorage.setItem(`mix:${current}`, JSON.stringify(mix)); } catch { /* не критично */ }
  }
  showMix();
}

function showMix() {
  const visible = shown();
  for (const t of TRACKS) {
    t.row.hidden = !visible.includes(t);
    const m = mix[t.id];
    if (Number(t.fader.value) !== m.volume) t.fader.value = m.volume;
    t.out.textContent = `${m.volume}%`;
    t.mute.setAttribute("aria-pressed", m.mute);
    t.solo.setAttribute("aria-pressed", m.solo);
  }
  audio.apply();
  draw();
}

/* Высота волны повторяет громкость: сдвинули фейдер — волна стала ниже или выше. */
function draw() {
  const song = songs.find((s) => s.id === current);
  const at = loaded ? audio.position / loaded.duration : 0;
  for (const t of shown()) {
    const c = t.canvas, ratio = devicePixelRatio || 1;
    const w = c.clientWidth, h = c.clientHeight;
    if (!w || !h) continue;
    if (c.width !== Math.round(w * ratio) || c.height !== Math.round(h * ratio)) {
      c.width = Math.round(w * ratio);
      c.height = Math.round(h * ratio);
    }
    const g = c.getContext("2d");
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, c.width, c.height);
    g.setTransform(ratio, 0, 0, ratio, 0, 0);
    const mid = h / 2;
    if (!loaded) {
      g.fillStyle = "#4d6070";
      g.fillRect(0, mid - 1, w, 2);
      if (song && song.status === "working") {
        g.fillStyle = t.color;
        g.fillRect(0, mid - 1.5, w * song.progress, 3);
      }
      continue;
    }
    const peaks = loaded.peaks[t.id], gain = gainOf(t.id);
    const silent = gain === 0;
    const scale = silent ? mix[t.id].volume / 100 : gain;
    const step = 3, bars = Math.floor(w / step);
    for (let i = 0; i < bars; i++) {
      const a = Math.floor((i / bars) * peaks.length);
      const b = Math.max(a + 1, Math.floor(((i + 1) / bars) * peaks.length));
      let peak = 0;
      for (let k = a; k < b; k++) peak = Math.max(peak, peaks[k]);
      const half = clamp((peak / loaded.top) * scale * (mid - 4) / 1.15, 0.75, mid - 2);
      g.globalAlpha = silent ? 1 : i / bars < at ? 1 : 0.5;
      g.fillStyle = silent ? "#4d6070" : t.color;
      g.fillRect(i * step, mid - half, 2, half * 2);
    }
    g.globalAlpha = 1;
    g.fillStyle = "#fff";
    g.fillRect(clamp(at * w - 1, 0, w - 2), 0, 2, h);
  }
  if (loaded) chordPanel.draw(audio.position);
  $("time").textContent = loaded ? `${clock(audio.position)} / ${clock(loaded.duration)}` : "0:00 / 0:00";
}

function frame() {
  if (!audio.playing) return;
  if (audio.position >= loaded.duration) {
    audio.pause();
    audio.offset = 0;
    draw();
    return;
  }
  draw();
  requestAnimationFrame(frame);
}

function showPlaying() {
  $("playicon").setAttribute("d", audio.playing ? "M6 4h4v16H6zM14 4h4v16h-4z" : "M7 4l13 8-13 8z");
  $("play").setAttribute("aria-label", audio.playing ? "Пауза" : "Играть");
  if (audio.playing) requestAnimationFrame(frame);
}

/* ---------- Песни ---------- */
async function refresh() {
  clearTimeout(polling);
  try {
    songs = await backend.list();
  } catch (e) {
    toast(e.message);
    polling = setTimeout(refresh, 4000);
    return;
  }
  if (current && !songs.some((s) => s.id === current)) select(null);
  if (!current && songs.length) select(songs[0].id);
  else show();
  if (songs.some((s) => s.status === "queued" || s.status === "working")) polling = setTimeout(refresh, 700);
}

function stateText(s) {
  if (s.status === "ready") return clock(s.duration);
  if (s.status === "error") return "Не получилось";
  if (s.status === "working") return `Делю, ${Math.round(s.progress * 100)}%`;
  return "В очереди";
}

const rows = new Map();
function showSongs() {
  for (const [id, li] of rows) if (!songs.some((s) => s.id === id)) { li.remove(); rows.delete(id); }
  songs.forEach((s, i) => {
    let li = rows.get(s.id);
    if (!li) {
      li = document.createElement("li");
      li.innerHTML = `<button class="open"><span class="name"></span><span class="state"></span></button><button class="remove">×</button>`;
      li.querySelector(".open").onclick = () => select(s.id);
      li.querySelector(".remove").onclick = () => remove(s.id);
      li.querySelector(".name").textContent = li.querySelector(".open").title = s.name;
      li.querySelector(".remove").setAttribute("aria-label", `Удалить: ${s.name}`);
      li.querySelector(".remove").title = "Удалить";
      rows.set(s.id, li);
    }
    if ($("songs").children[i] !== li) $("songs").insertBefore(li, $("songs").children[i] || null);
    li.classList.toggle("current", s.id === current);
    li.querySelector(".state").textContent = stateText(s);
    li.querySelector(".state").classList.toggle("bad", s.status === "error");
  });
}

function show() {
  showSongs();
  const song = songs.find((s) => s.id === current);
  $("title").textContent = $("title").title = song ? song.name : "Микшер инструментов";
  document.title = song ? `${song.name} – Микшер` : "Микшер инструментов";
  const playable = Boolean(loaded && audio.buffers);
  $("tracks").classList.toggle("ready", Boolean(loaded));
  $("play").disabled = !playable;
  $("reset").disabled = !loaded;
  document.querySelectorAll("[data-mix]").forEach((b) => { b.disabled = !loaded || Boolean(b.dataset.busy); });
  for (const t of TRACKS) {
    t.fader.disabled = t.mute.disabled = t.solo.disabled = !loaded;
  }

  if (uploads && !song) notice("Загружаю файл", "Сейчас начну делить песню на инструменты.");
  else if (!song) notice("Перетащите сюда песню", "Программа разделит её на вокал и инструменты, и громкость каждого можно будет менять отдельно. Подойдут MP3, WAV, FLAC, M4A.", ["Выбрать файл", pick]);
  else if (song.status === "queued") notice("Песня в очереди", "Начну делить, как только закончу предыдущую.");
  else if (song.status === "working") {
    const left = song.note ? song.note : song.eta == null ? "Готовлю модель, это займёт несколько секунд."
      : song.eta < 60 ? "Осталось меньше минуты." : `Осталось около ${Math.ceil(song.eta / 60)} мин.`;
    notice(`Делю на инструменты, ${Math.round(song.progress * 100)}%`, left, ["Отменить", () => remove(song.id, true)]);
  } else if (song.status === "error") notice("Песню не удалось разделить", song.error, ["Выбрать другой файл", pick]);
  else if (!playable) notice("Открываю дорожки", "");
  else notice();

  if (song && song.status === "ready" && loadToken === 0) load(song);
  draw();
}

let noticeKey = "";
function notice(title = "", text = "", action) {
  const key = title + text + (action ? action[0] + current : "");
  if (key === noticeKey) return;
  noticeKey = key;
  const box = $("notice");
  // Кнопку не пересоздаём при каждом обновлении процентов, иначе клик может не сработать.
  const old = box.querySelector("button");
  const keep = old && action && old.textContent === action[0] ? old : null;
  const parts = [];
  if (title) { const s = document.createElement("strong"); s.textContent = title; parts.push(s); }
  if (text) { const p = document.createElement("div"); p.textContent = text; parts.push(p); }
  if (keep) {
    [...box.children].forEach((c) => { if (c !== keep) c.remove(); });
    box.prepend(...parts);
  } else box.replaceChildren(...parts);
  if (action) {
    const b = keep || document.createElement("button");
    b.textContent = action[0];
    b.onclick = action[1];
    if (!keep) box.append(b);
  }
}

let tokens = 0;
function select(id) {
  if (id === current && id !== null) return;
  audio.unload();
  chordPanel.clear();
  current = id;
  loaded = null;
  loadToken = 0;
  mix = freshMix();
  if (id) {
    try {
      const saved = JSON.parse(localStorage.getItem(`mix:${id}`));
      for (const t of TRACKS) if (saved && saved[t.id]) Object.assign(mix[t.id], saved[t.id]);
    } catch { /* останутся исходные значения */ }
  }
  showMix();
  show();
}

async function load(song) {
  const token = loadToken = ++tokens;
  try {
    const data = await backend.open(song.id);
    if (token !== loadToken) return;
    const top = Math.max(0.05, ...Object.values(data.peaks).map((p) => Math.max(...p)));
    loaded = { id: song.id, duration: data.duration, peaks: data.peaks, top };
    showMix();
    show();
    if (song.warning) toast(song.warning);
    audio.init();
    const buffers = {};
    await Promise.all(shown().map(async (t) => {
      const file = await backend.stem(song.id, t.id);
      if (!file) throw new Error("Файлы песни не открылись. Удалите её и добавьте заново.");
      buffers[t.id] = await audio.ctx.decodeAudioData(await file.arrayBuffer());
    }));
    if (token !== loadToken) return;
    audio.buffers = buffers;
    show();
    chordPanel.open(song.id, buffers);
  } catch (e) {
    if (token === loadToken) toast(e.message);
  }
}

async function remove(id, cancelling = false) {
  const song = songs.find((s) => s.id === id);
  if (!song) return;
  if (!cancelling && song.status === "ready" && !confirm(`Удалить «${song.name}» и все её дорожки?`)) return;
  try {
    await backend.remove(id);
    localStorage.removeItem(`mix:${id}`);
  } catch (e) { toast(e.message); }
  refresh();
}

async function add(files) {
  for (const file of files) {
    if (!file.size || file.size > 1024 ** 3) {
      toast(`${file.name}: файл пустой или больше 1 ГБ.`);
      continue;
    }
    uploads++;
    show();
    try {
      const song = await backend.add(file);
      uploads--;
      songs.unshift(song);
      select(song.id);
    } catch (e) {
      uploads--;
      toast(`${file.name}: ${e.message}`);
      show();
    }
  }
  refresh();
}

let toastTimer;
function toast(text) {
  $("toast").textContent = text;
  $("toast").hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $("toast").hidden = true; }, 7000);
}

/* ---------- Управление ---------- */
const pick = () => $("file").click();
$("add").onclick = pick;
$("file").onchange = (e) => { add([...e.target.files]); e.target.value = ""; };
$("play").onclick = () => (audio.playing ? audio.pause() : audio.play());
$("master").oninput = () => audio.apply();
$("reset").onclick = () => {
  mix = freshMix();
  change("vocals", {});
};

function save(blob, name) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = name.replace(/[\\/:*?"<>|\x00-\x1f]/g, "_");
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}

document.querySelectorAll("[data-mix]").forEach((button) => {
  const format = button.dataset.mix;
  button.hidden = !backend.formats.includes(format);
  button.onclick = async () => {
    const { id } = loaded, { name } = songs.find((s) => s.id === id), label = button.textContent;
    const gains = Object.fromEntries(shown().map((t) => [t.id, Number(gainOf(t.id).toFixed(2))]));
    button.dataset.busy = "1";
    button.disabled = true;
    button.textContent = "Свожу…";
    try {
      save(await backend.mix(id, gains, format), `${name} - микс.${format}`);
    } catch (e) {
      toast(`Микс не сохранился. ${e.message}`);
    }
    delete button.dataset.busy;
    button.textContent = label;
    show();
  };
});

if (backend.about) { $("about").innerHTML = backend.about; $("about").hidden = false; }
addEventListener("beforeunload", (e) => {
  if (backend.fragile && songs.some((s) => s.status === "queued" || s.status === "working")) e.preventDefault();
});

let byTab = false;
addEventListener("pointerdown", () => { byTab = false; }, true);
addEventListener("keydown", (e) => {
  if (e.key === "Tab") byTab = true;
  if (e.ctrlKey || e.altKey || e.metaKey) return;
  // Пробел нажимает кнопку, только если до неё дошли клавишей Tab, а не щёлкнули мышью.
  if (e.code === "Space" && !(e.target.matches("button, a") && byTab)) {
    e.preventDefault();
    if (e.target.matches("button, a")) e.target.blur();
    if (!e.repeat && !$("play").disabled) $("play").click();
  } else if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && !e.target.closest("input")) {
    audio.seek(audio.position + (e.key === "ArrowLeft" ? -5 : 5));
  }
});

let dragDepth = 0;
const hasFiles = (e) => [...e.dataTransfer.types].includes("Files");
addEventListener("dragenter", (e) => { if (hasFiles(e)) { dragDepth++; document.body.classList.add("drop"); } });
addEventListener("dragleave", (e) => { if (hasFiles(e) && --dragDepth <= 0) { dragDepth = 0; document.body.classList.remove("drop"); } });
addEventListener("dragover", (e) => e.preventDefault());
addEventListener("drop", (e) => {
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove("drop");
  if (e.dataTransfer.files.length) add([...e.dataTransfer.files]);
});
chordPanel.onseek((seconds) => audio.seek(seconds));
chordPanel.onshow = draw;
new ResizeObserver(() => { chordPanel.resize(); draw(); }).observe($("tracks"));

showMix();
refresh();
