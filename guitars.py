"""Модель, которая делит гитарную дорожку на главную и ритм-гитару.

Её веса не входят в репозиторий: программа один раз скачивает их со страницы
модели на Hugging Face и сверяет контрольную сумму. Сайт делает то же самое
в docs/worker.js.
"""
import hashlib
import urllib.request
from fractions import Fraction
from pathlib import Path

URL = ("https://huggingface.co/noblebarkrr/mvsepless_resources/resolve/"
       "426e5313ae90bec5840bbe9930217dee1235e36b/htdemucs/demucs4_lead_rhythm_guitar_drypaint.ckpt")
SHA256 = "946ffd50d7f2fd87e447d880525283e88bd9061e1b428d4f1d380e764d54d618"
SIZE = 109822623
FILE = Path.home() / ".stem-mixer" / "models" / "guitars.ckpt"
SOURCES = ("lead", "rhythm")          # порядок выходов модели


def fetch(on_progress=lambda share: None) -> Path:
    """Возвращает путь к весам, при первом вызове скачивает их."""
    if FILE.is_file() and FILE.stat().st_size == SIZE:
        return FILE
    FILE.parent.mkdir(parents=True, exist_ok=True)
    part, digest, size = FILE.with_suffix(".part"), hashlib.sha256(), 0
    try:
        with urllib.request.urlopen(URL, timeout=30) as res, open(part, "wb") as out:
            while chunk := res.read(1 << 20):
                out.write(chunk)
                digest.update(chunk)
                size += len(chunk)
                if size > SIZE:
                    break
                on_progress(size / SIZE)
        if digest.hexdigest() != SHA256:
            raise OSError("файл модели гитар скачался с ошибкой")
        part.replace(FILE)
    finally:
        part.unlink(missing_ok=True)
    return FILE


def load(path: Path):
    import torch
    from demucs.htdemucs import HTDemucs

    model = HTDemucs(sources=list(SOURCES), dconv_mode=3, segment=Fraction(39, 5))
    # weights_only не даёт файлу выполнить посторонний код при открытии.
    model.load_state_dict(torch.load(path, map_location="cpu", weights_only=True))
    return model.eval()
