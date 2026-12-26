"use strict";
/* Сайт: всё считается в браузере посетителя, песни никуда не отправляются.
   В программе для Windows вместо этого файла отдаётся backend-local.js. */
const backend = (() => {
  const MAX_MINUTES = 10;
  const songs = new Map();        // id -> {id, name, created, status, progress, ...}
  const memory = new Map();       // запасное хранилище, если IndexedDB недоступна
  const queue = [];
  let worker = null, active = null;

  /* --- хранилище --- */
  const db = new Promise((resolve) => {
    let req;
    try { req = indexedDB.open("stem-mixer", 1); } catch { return resolve(null); }
    req.onupgradeneeded = () => { req.result.createObjectStore("songs"); req.result.createObjectStore("stems"); };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
  });
  const wait = (req) => new Promise((ok, no) => { req.onsuccess = () => ok(req.result); req.onerror = () => no(req.error); });
  async function read(store, key) {
    if (memory.has(`${store}/${key}`)) return memory.get(`${store}/${key}`);
    const base = await db;
    return base ? wait(base.transaction(store).objectStore(store).get(key)) : undefined;
  }
  async function write(id, record, files) {
    const base = await db;
    if (base) {
      try {
        await new Promise((ok, no) => {
          const t = base.transaction(["songs", "stems"], "readwrite");
          t.oncomplete = ok;
          t.onerror = t.onabort = () => no(t.error);
          for (const name in files) t.objectStore("stems").put(files[name], `${id}/${name}`);
          t.objectStore("songs").put(record, id);
        });
        return;
      } catch { /* не хватило места: оставим в памяти до закрытия вкладки */ }
    }
    memory.set(`songs/${id}`, record);
    for (const name in files) memory.set(`stems/${id}/${name}`, files[name]);
  }
  async function erase(id) {
    for (const key of [...memory.keys()]) if (key.includes(id)) memory.delete(key);
    const base = await db;
    if (!base) return;
    await new Promise((ok) => {
      const t = base.transaction(["songs", "stems"], "readwrite");
      t.oncomplete = t.onerror = t.onabort = ok;
      t.objectStore("songs").delete(id);
      t.objectStore("stems").delete(IDBKeyRange.bound(`${id}/`, `${id}/\uffff`));
    });
  }
  const loaded = db.then(async (base) => {
    if (!base) return;
    for (const r of await wait(base.transaction("songs").objectStore("songs").getAll())) {
      songs.set(r.id, { id: r.id, name: r.name, created: r.created, duration: r.duration, status: "ready", progress: 1 });
    }
  }).catch(() => {});

  /* --- разделение --- */
  async function decode(file) {
    const ctx = new OfflineAudioContext(2, 1, 44100);
    let audio;
    try { audio = await ctx.decodeAudioData(await file.arrayBuffer()); }
    catch { throw new Error("Браузер не смог прочитать этот файл. Попробуйте MP3, WAV, FLAC или M4A."); }
    if (audio.duration < 0.5) throw new Error("Запись слишком короткая.");
    if (audio.duration > MAX_MINUTES * 60) throw new Error(`Запись длиннее ${MAX_MINUTES} минут. Разрежьте её на части.`);
    const left = audio.getChannelData(0).slice();
    const right = audio.numberOfChannels > 1 ? audio.getChannelData(1).slice() : left.slice();
    return { left, right, duration: audio.duration };
  }

  async function next() {
    if (active || !queue.length) return;
    const song = active = queue.shift();
    song.status = "working";
    try {
      const { left, right, duration } = await decode(song.file);
      song.file = null;
      if (active !== song) return;
      const result = await new Promise((ok, no) => {
        song.stop = no;
        worker ||= new Worker("worker.js", { type: "module" });
        worker.onerror = () => { worker = null; no(new Error("Браузеру не хватило памяти или он слишком старый. Попробуйте свежий Chrome или Edge на компьютере.")); };
        worker.onmessage = ({ data }) => {
          if (data.type === "download") {
            song.note = data.value === null ? "Запускаю модель." : `Скачиваю модели, ${Math.round(data.value * 100)}%. Это нужно только в первый раз.`;
          } else if (data.type === "progress") {
            song.note = null;
            song.started ??= Date.now();
            song.engine = data.engine;
            song.progress = data.value;
          } else if (data.type === "done") ok(data);
          else no(new Error(data.message));
        };
        worker.postMessage({ left, right, prefer: new URLSearchParams(location.search).get("engine") }, [left.buffer, right.buffer]);
      });
      song.note = "Сохраняю дорожки.";
      await write(song.id, { id: song.id, name: song.name, created: song.created, duration, peaks: result.peaks }, result.files);
      if (songs.has(song.id)) Object.assign(song, { duration, status: "ready", warning: result.warning, note: null, took: Date.now() - song.started });
      else await erase(song.id);
    } catch (e) {
      song.status = "error";
      song.error = e.message;
    }
    if (active === song) active = null;
    next();
  }

  const view = (s) => {
    const eta = s.status === "working" && s.started && s.progress > 0.03
      ? ((Date.now() - s.started) / 1000) * (1 - s.progress) / s.progress : null;
    return { id: s.id, name: s.name, status: s.status, progress: s.progress, error: s.error, duration: s.duration, note: s.note, warning: s.warning, eta };
  };

  /* --- страница и потоки ---
     Для многопоточного счёта нужны особые заголовки. GitHub Pages их не ставит,
     поэтому их добавляет sw.js, после чего страницу надо один раз перезагрузить. */
  if ("serviceWorker" in navigator && !crossOriginIsolated && isSecureContext) {
    navigator.serviceWorker.register("sw.js").then(() => navigator.serviceWorker.ready).then(() => {
      if (sessionStorage.getItem("isolated") || songs.size && [...songs.values()].some((s) => s.status !== "ready")) return;
      sessionStorage.setItem("isolated", "1");
      location.reload();
    }).catch(() => {});
  }

  return {
    formats: ["wav"],
    fragile: true,       // закроют вкладку — разделение прервётся
    about: 'Песни обрабатываются прямо в вашем браузере и никуда не отправляются. <a href="https://github.com/alibekkostanaj01-ux/stem-mixer">Исходный код и программа для Windows</a>',
    async list() {
      await loaded;
      return [...songs.values()].sort((a, b) => b.created - a.created).map(view);
    },
    async add(file) {
      const song = { id: crypto.randomUUID(), name: file.name.replace(/\.[^.]+$/, "").slice(0, 150) || "Без названия", created: Date.now(), status: "queued", progress: 0, file };
      songs.set(song.id, song);
      queue.push(song);
      next();
      return view(song);
    },
    async remove(id) {
      const song = songs.get(id);
      songs.delete(id);
      const at = queue.indexOf(song);
      if (at >= 0) queue.splice(at, 1);
      if (active === song) {
        worker?.terminate();
        worker = null;
        active = null;
        song.stop?.(new Error("Отменено"));
        next();
      }
      await erase(id);
    },
    async open(id) {
      const { duration, peaks } = await read("songs", id);
      return { duration, peaks };
    },
    async stem(id, name) { return read("stems", `${id}/${name}`); },
    async stemWav(id, name) { return read("stems", `${id}/${name}`); },
    async mix(id, gains) {
      const { toWav } = await import("./dsp.js");
      let left, right;
      for (const [name, gain] of Object.entries(gains)) {
        if (!gain && left) continue;
        const pcm = new Int16Array(await (await read("stems", `${id}/${name}`)).arrayBuffer(), 44);
        left ||= new Float32Array(pcm.length / 2);
        right ||= new Float32Array(pcm.length / 2);
        for (let i = 0; i < left.length; i++) {
          left[i] += (pcm[2 * i] / 32767) * gain;
          right[i] += (pcm[2 * i + 1] / 32767) * gain;
        }
      }
      let top = 0;
      for (let i = 0; i < left.length; i++) top = Math.max(top, Math.abs(left[i]), Math.abs(right[i]));
      return toWav(left, right, top > 0.999 ? 0.999 / top : 1);
    },
  };
})();
