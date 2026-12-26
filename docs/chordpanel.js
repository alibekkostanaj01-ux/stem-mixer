"use strict";
/* Панель аккордов: текущий аккорд, лента, которая едет вместе с музыкой, и аппликатуры. */
const chordPanel = (() => {
  const SHARP = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
  const FLAT = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"];
  const SPEED = 72, NOW = 0.22;          // пикселей в секунде и место «сейчас» на ленте

  /* Лады от шестой струны к первой, x – струна не звучит. */
  const OPEN = {
    C: "x32010", C7: "x32310", Cmaj7: "x32000", Csus4: "x33011",
    D: "xx0232", Dm: "xx0231", D7: "xx0212", Dm7: "xx0211", Dmaj7: "xx0222", Dsus4: "xx0233",
    E: "022100", Em: "022000", E7: "020100", Em7: "020000", Emaj7: "021100", Esus4: "022200", E5: "022xxx",
    Fmaj7: "xx3210", G: "320003", G7: "320001", Gmaj7: "320002", Gsus4: "3x0013",
    A: "x02220", Am: "x02210", A7: "x02020", Am7: "x02010", Amaj7: "x02120", Asus4: "x02230", A5: "x022xx",
    B7: "x21202",
  };
  const ON_SIXTH = { "": "022100", m: "022000", 7: "020100", m7: "020000", maj7: "0x110x", sus4: "022200", 5: "022xxx" };
  const ON_FIFTH = { "": "x02220", m: "x02210", 7: "x02020", m7: "x02010", maj7: "x02120", sus4: "x02230", 5: "x022xx" };
  const read = (text, shift = 0) => [...text].map((c) => (c === "x" ? null : Number(c) + shift));

  function shapeOf(root, type) {
    const open = OPEN[SHARP[root] + type];
    if (open) return { frets: read(open), barre: 0 };
    const sixth = (root - 4 + 12) % 12 || 12, fifth = (root - 9 + 12) % 12 || 12;
    const fret = Math.min(sixth, fifth), frets = read((sixth <= fifth ? ON_SIXTH : ON_FIFTH)[type], fret);
    return { frets, barre: type === "5" || (type === "maj7" && sixth <= fifth) ? 0 : fret };
  }

  function diagram(root, type) {
    const { frets, barre } = shapeOf(root, type);
    const used = frets.filter((f) => f > 0), base = Math.max(...used) <= 4 ? 1 : Math.min(...used);
    const x = (s) => 20 + s * 12, y = (f) => 18 + (f - base + 0.5) * 17;
    let out = "";
    for (let f = 0; f <= 4; f++) out += `<path d="M20 ${18 + f * 17}H80" stroke-width="${f === 0 && base === 1 ? 4 : 1}"/>`;
    for (let s = 0; s < 6; s++) out += `<path d="M${x(s)} 18V86" stroke-width="1"/>`;
    if (barre) {
      const on = frets.flatMap((f, s) => (f === barre ? [s] : []));
      out += `<path class="barre" d="M${x(on[0])} ${y(barre)}H${x(on.at(-1))}"/>`;
    }
    frets.forEach((f, s) => {
      if (f === null) out += `<path d="M${x(s) - 3} 6l6 6m0 -6l-6 6" stroke-width="1.4"/>`;
      else if (f === 0) out += `<circle class="ring" cx="${x(s)}" cy="9" r="3"/>`;
      else out += `<circle class="dot" cx="${x(s)}" cy="${y(f)}" r="5"/>`;
    });
    if (base > 1) out += `<text x="13" y="${y(base) + 4}">${base}</text>`;
    const spoken = frets.map((f) => (f === null ? "не играть" : f)).join(", ");
    return `<svg viewBox="0 0 88 90" role="img" aria-label="Лады от шестой струны к первой: ${spoken}">${out}</svg>`;
  }

  const box = document.getElementById("chords"), lane = box.querySelector(".lane"), strip = box.querySelector(".strip");
  const nowName = box.querySelector(".chord-now"), hint = box.querySelector(".chord-hint");
  const [hereBox, nextBox] = box.querySelectorAll(".shape");
  const toggle = document.getElementById("chordtoggle");
  const ready = new Map();        // найденные аккорды песен, открытых в этом окне
  let song = null, blocks = [], active = -2, token = 0, wanted = true, seek = () => {}, width = 0;
  try { wanted = localStorage.getItem("chords") !== "off"; } catch { /* останется включённой */ }

  const nameOf = (c) => (c.root === null ? "–" : (song.flats ? FLAT : SHARP)[c.root] + c.type);
  const label = (c) => {
    if (c.root === null) return "–";
    const root = (song.flats ? FLAT : SHARP)[c.root], minor = c.type.startsWith("m") && !c.type.startsWith("maj");
    const rest = minor ? c.type.slice(1) : c.type;
    return root + (minor ? "m" : "") + (rest ? `<sup>${rest}</sup>` : "");
  };

  function layout() {
    toggle.setAttribute("aria-pressed", wanted);
    box.hidden = !wanted || !token;
    width = lane.clientWidth;
  }
  toggle.onclick = () => {
    wanted = !wanted;
    try { localStorage.setItem("chords", wanted ? "on" : "off"); } catch { /* не критично */ }
    active = -2;
    layout();
    api.onshow();
  };

  function message(text) {
    song = null;
    strip.replaceChildren();
    blocks = [];
    active = -2;
    nowName.textContent = "";
    hint.textContent = text;
    hereBox.innerHTML = nextBox.innerHTML = "";
  }

  function build(found) {
    song = found;
    hint.textContent = "";
    active = -2;
    const beats = document.createElementNS("http://www.w3.org/2000/svg", "svg"), end = found.chords.at(-1).end;
    beats.setAttribute("class", "beats");
    beats.setAttribute("width", end * SPEED);
    beats.setAttribute("height", 8);
    beats.setAttribute("aria-hidden", "true");
    beats.innerHTML = `<path d="${found.beats.map((t) => `M${(t * SPEED).toFixed(1)} 0v8`).join("")}"/>`;
    blocks = found.chords.map((c) => {
      const b = document.createElement("button"), long = c.end - c.start;
      b.className = "chord" + (c.root === null ? " rest" : c.quiet ? " quiet" : "");
      b.style.left = `${c.start * SPEED}px`;
      b.style.width = `${long * SPEED - 2}px`;
      b.innerHTML = `<span>${label(c)}</span>`;
      b.tabIndex = -1;                 // по ленте удобнее ходить стрелками влево и вправо
      b.title = c.root === null ? "Гитары и клавиши здесь молчат" : c.quiet ? "Ритм-гитары здесь почти не слышно, аккорд подсказали другие инструменты" : "Перейти к этому аккорду";
      b.onclick = () => seek(c.start);
      return b;
    });
    strip.replaceChildren(beats, ...blocks);
  }

  function draw(position) {
    if (box.hidden || !song) return;
    strip.style.transform = `translateX(${width * NOW - position * SPEED}px)`;
    const list = song.chords;
    let i = active >= 0 && list[active]?.start <= position + 0.005 ? active : 0;
    while (i + 1 < list.length && list[i + 1].start <= position + 0.005) i++;
    // Название длинного аккорда не уезжает за левый край, пока аккорд звучит.
    const hidden = position * SPEED - width * NOW - list[i].start * SPEED, text = blocks[i].firstChild;
    text.style.transform = `translateX(${Math.max(0, Math.min(hidden, blocks[i].clientWidth - text.offsetWidth - 20))}px)`;
    if (i === active) return;
    active = i;
    blocks.forEach((b, k) => { b.classList.toggle("now", k === i); b.classList.toggle("past", k < i); if (k !== i) b.firstChild.style.transform = ""; });
    const here = list[i], next = list.slice(i + 1).find((c) => c.root !== null && (c.root !== here.root || c.type !== here.type));
    nowName.innerHTML = label(here);
    hereBox.innerHTML = here.root === null ? "" : `<b>${label(here)}</b>${diagram(here.root, here.type)}`;
    nextBox.innerHTML = next ? `<b><i>дальше</i> ${label(next)}</b>${diagram(next.root, next.type)}` : "";
  }

  /** Отдаёт дорожки анализатору по одной, чтобы не держать в памяти вторую копию всей песни. */
  async function analyse(buffers, alive) {
    const worker = new Worker("chords.js", { type: "module" });
    const ask = (message, move = []) => new Promise((ok, no) => {
      worker.onmessage = ({ data }) => (data.error ? no(new Error(data.error)) : ok(data));
      worker.onerror = () => no(new Error("Анализ аккордов не запустился"));
      worker.postMessage(message, move);
    });
    try {
      const main = buffers.rhythm ? "rhythm" : "guitar";
      const roles = [["rhythm", main], ["bass", "bass"], ["drums", "drums"], ["rest", "lead"], ["rest", "piano"], ["rest", "other"]];
      for (const [role, name] of roles) {
        const buffer = buffers[name];
        if (!buffer) continue;
        if (!alive()) return null;
        const left = buffer.getChannelData(0).slice(), right = buffer.getChannelData(Math.min(1, buffer.numberOfChannels - 1)).slice();
        await ask({ role, channels: [left, right] }, [left.buffer, right.buffer]);
      }
      return alive() ? (await ask({})).found : null;
    } finally { worker.terminate(); }
  }

  const api = {
    shapeOf, nameOf, draw, onshow() {},
    onseek(fn) { seek = fn; },
    resize() { width = lane.clientWidth; },
    clear() { token = 0; message(""); layout(); },
    async open(id, buffers) {
      const mine = token = ++api.count;
      layout();
      if (!ready.has(id)) {
        message("Подбираю аккорды…");
        try {
          const found = await analyse(buffers, () => mine === token);
          if (!found) return;
          ready.set(id, found);
        } catch (e) {
          console.warn("Аккорды:", e);
          if (mine === token) message("Аккорды подобрать не удалось.");
          return;
        }
      }
      if (mine !== token) return;
      build(ready.get(id));
      api.onshow();
    },
    count: 0,
  };
  layout();
  return api;
})();
