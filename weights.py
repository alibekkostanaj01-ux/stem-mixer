"""Скачивание весов моделей: один раз, с проверкой контрольной суммы."""
import hashlib
import urllib.request
from pathlib import Path

FOLDER = Path.home() / ".stem-mixer" / "models"


def fetch(url: str, sha256: str, size: int, name: str, on_progress=lambda share: None) -> Path:
    """Возвращает путь к файлу name, при первом вызове скачивает его."""
    file = FOLDER / name
    if file.is_file() and file.stat().st_size == size:
        return file
    FOLDER.mkdir(parents=True, exist_ok=True)
    part, digest, got = file.with_suffix(".part"), hashlib.sha256(), 0
    try:
        with urllib.request.urlopen(url, timeout=30) as res, open(part, "wb") as out:
            while chunk := res.read(1 << 20):
                out.write(chunk)
                digest.update(chunk)
                got += len(chunk)
                if got > size:
                    break
                on_progress(got / size)
        if digest.hexdigest() != sha256:
            raise OSError(f"файл {name} скачался с ошибкой")
        part.replace(file)
    finally:
        part.unlink(missing_ok=True)
    return file
