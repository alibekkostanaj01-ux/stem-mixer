"use strict";
/* Программа для Windows: песни делит server.py на этом же компьютере. */
const backend = (() => {
  async function call(path, options = {}) {
    let res;
    try {
      res = await fetch(path, { ...options, headers: { "X-Stem-Mixer": "1", ...options.headers } });
    } catch {
      throw new Error("Программа не отвечает. Запустите start.bat ещё раз.");
    }
    if (!res.ok) throw new Error((await res.json()).error);
    return res;
  }
  return {
    formats: ["mp3", "wav"],
    list: async () => (await (await call("/api/songs")).json()).songs,
    add: async (file) => (await call("/api/songs", {
      method: "POST", body: file, headers: { "X-File-Name": encodeURIComponent(file.name) },
    })).json(),
    remove: (id) => call(`/api/songs/${id}`, { method: "DELETE" }),
    open: async (id) => (await call(`/api/songs/${id}`)).json(),
    stem: async (id, name) => (await call(`/api/songs/${id}/stem/${name}.flac`)).blob(),
    stemWav: async (id, name) => (await call(`/api/songs/${id}/stem/${name}.wav`)).blob(),
    mix: async (id, gains, format) =>
      (await call(`/api/songs/${id}/mix/mix.${format}?${new URLSearchParams(gains)}`)).blob(),
  };
})();
