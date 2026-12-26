"""Модель, которая делит гитарную дорожку на главную и ритм-гитару.

Её веса не входят в репозиторий: программа один раз скачивает их со страницы
модели на Hugging Face и сверяет контрольную сумму. Сайт делает то же самое
в docs/worker.js.
"""
from fractions import Fraction
from pathlib import Path

import weights

URL = ("https://huggingface.co/noblebarkrr/mvsepless_resources/resolve/"
       "426e5313ae90bec5840bbe9930217dee1235e36b/htdemucs/demucs4_lead_rhythm_guitar_drypaint.ckpt")
SHA256 = "946ffd50d7f2fd87e447d880525283e88bd9061e1b428d4f1d380e764d54d618"
SIZE = 109822623
SOURCES = ("lead", "rhythm")          # порядок выходов модели


def fetch(on_progress=lambda share: None) -> Path:
    return weights.fetch(URL, SHA256, SIZE, "guitars.ckpt", on_progress)


def load(path: Path):
    import torch
    from demucs.htdemucs import HTDemucs

    model = HTDemucs(sources=list(SOURCES), dconv_mode=3, segment=Fraction(39, 5))
    # weights_only не даёт файлу выполнить посторонний код при открытии.
    model.load_state_dict(torch.load(path, map_location="cpu", weights_only=True))
    return model.eval()
