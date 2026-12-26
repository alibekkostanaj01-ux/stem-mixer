"""Разделение песни на инструменты моделью Demucs (htdemucs_6s)."""
import subprocess
import threading
import types
from pathlib import Path

import numpy as np
import soundfile as sf

STEMS = ("vocals", "drums", "bass", "guitar", "piano", "other")
RATE = 44100
PEAKS = 1400          # столько столбиков в волне каждой дорожки
MAX_MINUTES = 15      # дальше браузеру не хватит памяти на шесть дорожек

_model = None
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


def separate(source: Path, out_dir: Path, on_progress, cancelled: threading.Event) -> dict:
    """Пишет <дорожка>.flac в out_dir, возвращает длительность и волны."""
    import torch
    import demucs.apply

    mix = torch.from_numpy(decode(source))
    if cancelled.is_set():
        raise Cancelled
    model = _load_model()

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
    out = (out * std + mean).cpu().numpy()

    # Одна дорожка может быть громче предела. Уменьшаем все одинаково,
    # чтобы баланс между инструментами не изменился.
    peak = float(np.abs(out).max())
    if peak > 0.999:
        out *= 0.999 / peak

    peaks = {}
    for name in STEMS:
        stem = out[model.sources.index(name)]
        sf.write(out_dir / f"{name}.flac", stem.T, RATE, subtype="PCM_16")
        env = np.abs(stem).max(0)
        edges = np.linspace(0, env.size, PEAKS, endpoint=False).astype(int)
        peaks[name] = [round(float(v), 3) for v in np.maximum.reduceat(env, edges)]
    return {"duration": out.shape[-1] / RATE, "peaks": peaks}


def mixdown(folder: Path, gains: dict) -> np.ndarray:
    """Сводит дорожки с заданной громкостью в (n, 2)."""
    mix = None
    for name in STEMS:
        gain = gains.get(name, 1.0)
        if mix is not None and gain == 0:
            continue
        data, _ = sf.read(folder / f"{name}.flac", dtype="float32", always_2d=True)
        data *= gain
        mix = data if mix is None else mix + data
    peak = float(np.abs(mix).max())
    if peak > 0.999:
        mix *= 0.999 / peak
    return mix
