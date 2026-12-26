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
  /* Выбор качества есть только в программе: в браузере медленная модель считала бы слишком долго.
     Поэтому и разметка, и стили лежат здесь, а не в общих файлах страницы. */
  const HINTS = {
    fast: "Песня готова за несколько минут.",
    high: "Инструменты чище, но на минуту песни уходит от трёх минут.",
  };
  document.head.insertAdjacentHTML("beforeend", `<style>
    .quality { border: 0; margin: 0; padding: 0 2px; min-width: 0; }
    .quality legend { padding: 0 0 6px; font-size: 13px; color: var(--legend-soft); }
    .quality div { display: flex; padding: 3px; border-radius: 4px; background: var(--well); }
    .quality label { position: relative; flex: auto; padding: 5px 7px 6px; border-radius: 3px; font-size: 13px; text-align: center; white-space: nowrap; color: var(--legend-soft); cursor: pointer; }
    .quality label:hover { color: var(--legend); }
    .quality input { position: absolute; inset: 0; margin: 0; opacity: 0; cursor: pointer; }
    .quality label:has(:checked) { background: var(--legend); color: #22303b; }
    .quality label:has(:focus-visible) { outline: 2px solid #ffd479; outline-offset: 2px; }
    .quality p { margin: 7px 0 0; font-size: 13px; line-height: 1.4; color: var(--legend-soft); }
    /* Длинное название в списке обрезается, поэтому качество повторяем строкой ниже. */
    #songs .open[title$="(высокое качество)"] .state::after { content: "Высокое качество"; display: block; margin-top: 2px; }
  </style>`);
  document.getElementById("file").insertAdjacentHTML("afterend", `<fieldset class="quality">
    <legend>Как делить новые песни</legend>
    <div><label><input type="radio" name="quality" value="fast">Быстро</label>
      <label><input type="radio" name="quality" value="high">Высокое качество</label></div>
    <p></p></fieldset>`);
  const box = document.querySelector(".quality");
  const quality = () => box.querySelector(":checked").value;
  let saved = null;
  try { saved = localStorage.getItem("quality"); } catch { /* останется «Быстро» */ }
  box.querySelector(`[value=${saved === "high" ? "high" : "fast"}]`).checked = true;
  const explain = () => { box.querySelector("p").textContent = HINTS[quality()]; };
  box.addEventListener("change", () => {
    explain();
    try { localStorage.setItem("quality", quality()); } catch { /* не критично */ }
  });
  explain();

  return {
    formats: ["mp3", "wav"],
    list: async () => (await (await call("/api/songs")).json()).songs,
    add: async (file) => (await call("/api/songs", {
      method: "POST", body: file, headers: { "X-File-Name": encodeURIComponent(file.name), "X-Quality": quality() },
    })).json(),
    remove: (id) => call(`/api/songs/${id}`, { method: "DELETE" }),
    open: async (id) => (await call(`/api/songs/${id}`)).json(),
    stem: async (id, name) => (await call(`/api/songs/${id}/stem/${name}.flac`)).blob(),
    stemWav: async (id, name) => (await call(`/api/songs/${id}/stem/${name}.wav`)).blob(),
    mix: async (id, gains, format) =>
      (await call(`/api/songs/${id}/mix/mix.${format}?${new URLSearchParams(gains)}`)).blob(),
  };
})();
