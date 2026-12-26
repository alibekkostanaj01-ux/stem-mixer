"""Разделение песни на инструменты, потом гитары на две.

На инструменты делит Demucs (htdemucs_6s) или, в режиме «Высокое качество»,
более медленная BS-RoFormer SW из roformer.py.
"""
import subprocess
import threading
import types
from pathlib import Path

import numpy as np
import soundfile as sf

import guitars

# "guitar" есть у песен, где гитара осталась одной дорожкой, "rhythm" и "lead" – у остальных.
STEMS = ("vocals", "drums", "bass", "guitar", "rhythm", "lead", "piano", "other")
RATE = 44100
PEAKS = 1400          # столько столбиков в волне каждой дорожки
MAX_MINUTES = 15      # дальше браузеру не хватит памяти на все дорожки

_model = None
_guitars = None
_model_lock = threading.Lock()


class Cancelled(Exception):
    pass


class SongError(Exception):
    """Ошибка с текстом, который можно показать пользователю."""


def decode(path: Path) -> np.ndarray:
    """Любой аудиофайл -> float32 (2, n) на 44,1 кГц."""
    cmd = ["ffmpeg", "-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe",
           "-i", str(path), "-vn", "-t", str(MAX_MINUTES * 60 + 1),
           "-ac", "2", "-ar", str(RATE), "-f", "f32le", "-"]
    try:
        run = subprocess.run(cmd, capture_output=True)
    except FileNotFoundError:
        raise SongError("Не найден FFmpeg. Установите его командой: winget install Gyan.FFmpeg")
    audio = np.frombuffer(run.stdout, dtype=np.float32)
    if audio.size < RATE:  # меньше половины секунды
        raise SongError("В файле не удалось найти звук. Попробуйте MP3, WAV, FLAC или M4A.")
    if audio.size > MAX_MINUTES * 60 * RATE * 2:
        raise SongError(f"Запись длиннее {MAX_MINUTES} минут. Разрежьте её на части.")
    return audio.reshape(-1, 2).T.copy()


def _load_model():
    global _model
    with _model_lock:
        if _model is None:
            from demucs.pretrained import get_model
            _model = get_model("htdemucs_6s")
            _model.eval()
        return _model


def _load_guitars(on_note, cancelled):
    """Модель ритм- и главной гитары или None, если её не удалось скачать."""
    global _guitars

    def report(share):
        if cancelled.is_set():
            raise Cancelled
        on_note(f"Скачиваю модель для двух гитар, {round(share * 100)}%. Это нужно только в первый раз.")

    with _model_lock:
        if _guitars is None:
            try:
                _guitars = guitars.load(guitars.fetch(report))
            except OSError as exc:
                print(f"Модель гитар недоступна: {exc}", flush=True)
            finally:
                on_note(None)
        return _guitars


def _apply(model, mix, on_progress, cancelled):
    """Прогоняет запись (2, n) через модель -> (дорожки, 2, n)."""
    import torch
    import demucs.apply

    def track(chunks, **_):
        # Demucs считает кусок в момент, когда его результат запрашивают,
        # поэтому проход по списку и есть настоящий прогресс.
        for i, chunk in enumerate(chunks):
            if cancelled.is_set():
                raise Cancelled
            on_progress(i / len(chunks))
            yield chunk
        on_progress(1.0)

    demucs.apply.tqdm = types.SimpleNamespace(tqdm=track)

    ref = mix.mean(0)
    mean, std = ref.mean(), ref.std() + 1e-8
    device = "cuda" if torch.cuda.is_available() else "cpu"
    with torch.inference_mode():
        out = demucs.apply.apply_model(model, ((mix - mean) / std)[None], shifts=0,
                                       split=True, overlap=0.25, progress=True,
                                       device=device)[0]
    return (out * std + mean).cpu()


def _separate_high(mix, on_progress, on_note, cancelled):
    """Делит запись (2, n) медленной моделью -> (дорожки, 2, n)."""
    import roformer

    def report(share):
        if cancelled.is_set():
            raise Cancelled
        on_note(f"Скачиваю модель высокого качества, {round(share * 100)}%. Это нужно только в первый раз.")

    def step(share):
        if cancelled.is_set():
            raise Cancelled
        on_progress(share)

    try:
        path = roformer.fetch(report)
    except OSError as exc:
        print(f"Модель высокого качества недоступна: {exc}", flush=True)
        raise SongError("Модель высокого качества не скачалась. Проверьте интернет и свободное место "
                        "на диске (нужно 353 МБ) или выберите «Быстро» и добавьте песню ещё раз.")
    finally:
        on_note(None)
    try:
        # Модель занимает 700 МБ, поэтому между песнями в памяти её не держим.
        return roformer.separate(roformer.load(path), mix, step)
    except (MemoryError, RuntimeError) as exc:
        if isinstance(exc, MemoryError) or "memory" in str(exc):
            raise SongError("Не хватило памяти для высокого качества. Закройте другие программы "
                            "или выберите «Быстро» и добавьте песню ещё раз.")
        raise


def separate(source: Path, out_dir: Path, on_progress, on_note, cancelled: threading.Event,
             high: bool = False) -> dict:
    """Пишет <дорожка>.flac в out_dir, возвращает длительность, волны и предупреждение."""
    import torch

    mix = torch.from_numpy(decode(source))
    if cancelled.is_set():
        raise Cancelled
    pair = _load_guitars(on_note, cancelled)
    # Какую часть времени занимает первая модель: быстрая считает столько же, сколько
    # модель гитар, а медленная намного дольше.
    share = (0.9 if high else 0.5) if pair else 1.0
    if high:
        import roformer
        out = _separate_high(mix, lambda v: on_progress(v * share), on_note, cancelled)
        names = list(roformer.SOURCES)
    else:
        model = _load_model()
        out = _apply(model, mix, lambda v: on_progress(v * share), cancelled)
        names = list(model.sources)
    warning = None
    if pair:
        at = names.index("guitar")
        both = _apply(pair, out[at], lambda v: on_progress(share + v * (1 - share)), cancelled)
        # Вместе две гитары должны звучать точно как исходная дорожка.
        both += (out[at] - both.sum(0)) / 2
        out = torch.cat([out[:at], out[at + 1:], both])
        names = names[:at] + names[at + 1:] + list(guitars.SOURCES)
    else:
        warning = ("Гитара осталась одной дорожкой: модель для двух гитар не скачалась. "
                   "Проверьте интернет и добавьте песню ещё раз.")
    out = out.numpy()

    # Одна дорожка может быть громче предела. Уменьшаем все одинаково,
    # чтобы баланс между инструментами не изменился.
    peak = float(np.abs(out).max())
    if peak > 0.999:
        out *= 0.999 / peak

    peaks = {}
    for name, stem in zip(names, out):
        sf.write(out_dir / f"{name}.flac", stem.T, RATE, subtype="PCM_16")
        env = np.abs(stem).max(0)
        edges = np.linspace(0, env.size, PEAKS, endpoint=False).astype(int)
        peaks[name] = [round(float(v), 3) for v in np.maximum.reduceat(env, edges)]
    return {"duration": out.shape[-1] / RATE, "peaks": peaks, "warning": warning}


def mixdown(folder: Path, gains: dict) -> np.ndarray:
    """Сводит дорожки песни в (n, 2). gains: громкость каждой её дорожки."""
    mix = None
    for name, gain in gains.items():
        if mix is not None and gain == 0:
            continue
        data, _ = sf.read(folder / f"{name}.flac", dtype="float32", always_2d=True)
        data *= gain
        mix = data if mix is None else mix + data
    peak = float(np.abs(mix).max())
    if peak > 0.999:
        mix *= 0.999 / peak
    return mix
