"""Режим «Высокое качество»: модель BS-RoFormer SW, шесть инструментов.

Она делит чище, чем htdemucs_6s, но считает в несколько раз дольше. Веса не входят
в репозиторий: программа один раз скачивает их с Hugging Face. Там они лежат в формате
ONNX с половинной точностью. На процессоре PyTorch считает эту модель быстрее, чем
ONNX Runtime, поэтому из файла берутся только веса, а сама модель собрана ниже.
"""
import mmap
import re
from pathlib import Path

import numpy as np
import torch
import torch.nn.functional as F
from torch import nn

import weights

URL = ("https://huggingface.co/elicwhite/bs-roformer-sw-6stem-onnx/resolve/"
       "a744f80957374e1735ad70fa122670b7961da8cc/bs_roformer_sw_6stem_fp16.onnx")
SHA256 = "d3d2bac77a7023282cb5f35a5807179e34076b60589867b572275f1a8ec36444"
SIZE = 352778874
SOURCES = ("bass", "drums", "other", "vocals", "guitar", "piano")     # порядок выходов модели

SEGMENT = 588800            # 13,35 секунды: на таких отрезках модель учили
OVERLAP = 0.25
FFT, HOP, BINS = 2048, 512, 1025
BANDS = [2] * 24 + [4] * 12 + [12] * 8 + [24] * 8 + [48] * 8 + [128, 129]
WIDTH, HEADS, HEAD, LAYERS = 256, 8, 64, 12
PORTION = 4096              # столько шагов слой считает за раз, чтобы хватало памяти


def fetch(on_progress=lambda share: None) -> Path:
    return weights.fetch(URL, SHA256, SIZE, "bs_roformer_sw.onnx", on_progress)


# --- модель ---
class Norm(nn.Module):
    def __init__(self, dim):
        super().__init__()
        self.scale = dim ** 0.5
        self.gamma = nn.Parameter(torch.ones(dim))

    def forward(self, x):
        return F.normalize(x, dim=-1) * self.scale * self.gamma


def rotate(x, cos, sin):
    """Поворотные позиционные метки."""
    half = torch.stack((-x[..., 1::2], x[..., ::2]), -1).flatten(-2)
    return x * cos + half * sin


class Attention(nn.Module):
    def __init__(self):
        super().__init__()
        self.norm = Norm(WIDTH)
        self.to_qkv = nn.Linear(WIDTH, HEADS * HEAD * 3, bias=False)
        self.to_gates = nn.Linear(WIDTH, HEADS)
        self.to_out = nn.Sequential(nn.Linear(HEADS * HEAD, WIDTH, bias=False))

    def forward(self, x, cos, sin):
        x = self.norm(x)
        batch, steps, _ = x.shape
        q, k, v = self.to_qkv(x).view(batch, steps, 3, HEADS, HEAD).permute(2, 0, 3, 1, 4)
        out = F.scaled_dot_product_attention(rotate(q, cos, sin), rotate(k, cos, sin), v)
        out = out * self.to_gates(x).transpose(1, 2)[..., None].sigmoid()
        return self.to_out(out.transpose(1, 2).reshape(batch, steps, -1))


class Feed(nn.Module):
    def __init__(self):
        super().__init__()
        self.net = nn.Sequential(Norm(WIDTH), nn.Linear(WIDTH, WIDTH * 4), nn.GELU(),
                                 nn.Identity(), nn.Linear(WIDTH * 4, WIDTH))

    def forward(self, x):
        return self.net(x)


class Block(nn.Module):
    def __init__(self):
        super().__init__()
        self.layers = nn.ModuleList([nn.ModuleList([Attention(), Feed()])])

    def forward(self, x, freqs):
        angle = torch.arange(x.shape[1], device=x.device)[:, None] * freqs
        angle = angle.repeat_interleave(2, -1)
        cos, sin = angle.cos(), angle.sin()
        attend, feed = self.layers[0]
        done = []
        for part in x.split(max(1, PORTION // x.shape[1])):
            part = part + attend(part, cos, sin)
            done.append(part + feed(part))
        return torch.cat(done)


class Roformer(nn.Module):
    def __init__(self):
        super().__init__()
        self.dims = [band * 4 for band in BANDS]        # два канала, комплексные числа
        self.register_buffer("freqs", torch.empty(HEAD // 2))
        self.layers = nn.ModuleList([nn.ModuleList([Block(), Block()]) for _ in range(LAYERS)])
        self.final_norm = Norm(WIDTH)
        self.band_split = nn.Module()
        self.band_split.to_features = nn.ModuleList(
            [nn.Sequential(Norm(d), nn.Linear(d, WIDTH)) for d in self.dims])
        self.mask_estimators = nn.ModuleList()
        for _ in SOURCES:
            mask = nn.Module()
            mask.to_freqs = nn.ModuleList([nn.Sequential(nn.Sequential(
                nn.Linear(WIDTH, WIDTH * 4), nn.Tanh(), nn.Linear(WIDTH * 4, d * 2)), nn.GLU(-1))
                for d in self.dims])
            self.mask_estimators.append(mask)

    def masked(self, spec, step=lambda share: None):
        """Спектр песни (2, BINS, кадры) -> спектры инструментов (6, 2, BINS, кадры)."""
        frames = spec.shape[-1]
        x = torch.view_as_real(spec.permute(2, 1, 0)).reshape(frames, -1)
        x = torch.stack([f(p) for f, p in zip(self.band_split.to_features, x.split(self.dims, -1))])
        for i, (time, freq) in enumerate(self.layers):          # x: полосы, кадры, признаки
            x = time(x, self.freqs)
            step((i + 0.5) / LAYERS)
            x = freq(x.transpose(0, 1), self.freqs).transpose(0, 1)
            step((i + 1) / LAYERS)
        x = self.final_norm(x)
        out = []
        for estimator in self.mask_estimators:
            mask = torch.cat([f(band) for f, band in zip(estimator.to_freqs, x)], -1)
            mask = torch.view_as_complex(mask.view(frames, BINS, 2, 2).contiguous())
            out.append(mask.permute(2, 1, 0) * spec)
        out = torch.stack(out)
        out[..., 0, :] = 0          # постоянную составляющую модель не выдаёт
        return out

    def forward(self, audio, step=lambda share: None):
        """Звук (2, n) -> инструменты (6, 2, n)."""
        window = torch.hann_window(FFT, device=audio.device)
        spec = torch.stft(audio, FFT, HOP, window=window, return_complex=True)
        out = self.masked(spec, step)
        out = torch.istft(out.flatten(0, 1), FFT, HOP, window=window, length=audio.shape[-1])
        return out.view(len(SOURCES), 2, -1)


def separate(model, mix, step=lambda share: None):
    """Делит песню (2, n) на отрезки с перекрытием и склеивает результат."""
    device = "cuda" if torch.cuda.is_available() else "cpu"
    model.to(device)
    total = mix.shape[1]
    size = min(SEGMENT, total)
    starts = list(range(0, max(1, total - size), int(size * (1 - OVERLAP))))
    if starts[-1] + size < total:
        starts.append(total - size)             # последний отрезок прижат к концу песни
    ramp = torch.arange(1, size + 1, dtype=torch.float32)
    ramp = torch.minimum(ramp, ramp.flip(0))
    out, weight = torch.zeros(len(SOURCES), 2, total), torch.zeros(total)
    with torch.inference_mode():
        for i, at in enumerate(starts):
            part = model(mix[:, at:at + size].to(device), lambda v: step((i + v) / len(starts)))
            out[..., at:at + size] += part.cpu() * ramp
            weight[at:at + size] += ramp
    return out / weight


# --- чтение весов ---
def _fields(data, at, end):
    """Поля сообщения protobuf: (номер, число) или (номер, (начало, конец))."""
    def number():
        nonlocal at
        value = shift = 0
        while True:
            byte = data[at]
            at += 1
            value |= (byte & 127) << shift
            if byte < 128:
                return value
            shift += 7

    while at < end:
        key = number()
        kind = key & 7
        if kind == 0:
            yield key >> 3, number()
        elif kind in (1, 5):
            at += 8 if kind == 1 else 4
        elif kind == 2:
            length = number()
            yield key >> 3, (at, at + length)
            at += length
        else:
            raise ValueError("неизвестный формат файла модели")


def _tensor(data, span):
    dims, dtype, name, raw = [], None, None, None
    for field, value in _fields(data, *span):
        if field == 1:              # размеры лежат по одному или упакованы вместе
            dims += [value] if isinstance(value, int) else _packed(data, value)
        elif field == 2:
            dtype = {1: "<f4", 10: "<f2"}.get(value)
        elif field == 8:
            name = data[slice(*value)].decode()
        elif field == 9:
            raw = value
    if raw is None or dtype is None:
        return name, None
    array = np.frombuffer(data[slice(*raw)], dtype).astype(np.float32).reshape(dims)
    return name, torch.from_numpy(array)


def _packed(data, span):
    out, value, shift = [], 0, 0
    for byte in data[slice(*span)]:
        value |= (byte & 127) << shift
        shift += 7
        if byte < 128:
            out.append(value)
            value = shift = 0
    return out


def _module(node):
    """'/layers.0.0/layers.0.1/net/net.1/MatMul' -> 'layers.0.0.layers.0.1.net.1'"""
    parts = []
    for part in node.strip("/").split("/")[:-1]:
        if parts and part.startswith(parts[-1] + "."):
            parts[-1] = part
        else:
            parts.append(part)
    return ".".join(parts)


def load(path: Path):
    tensors, casts, products = {}, {}, []
    with open(path, "rb") as file, mmap.mmap(file.fileno(), 0, access=mmap.ACCESS_READ) as data:
        graph = next(value for field, value in _fields(data, 0, len(data)) if field == 7)
        for field, span in _fields(data, *graph):
            if field == 5:
                name, tensor = _tensor(data, span)
                tensors[name] = tensor
            elif field == 1:
                node = {1: [], 2: [], 3: [], 4: []}
                for key, value in _fields(data, *span):
                    if key in node:
                        node[key].append(data[slice(*value)].decode())
                kind = node[4][0]
                if kind == "Cast":
                    casts[node[2][0]] = node[1][0]
                elif kind in ("MatMul", "Gemm"):
                    products.append((node[3][0], node[1]))
    # Смещения и нормировки названы своими именами, а матрицы – только номерами,
    # поэтому место матрицы берём из имени умножения, в котором она участвует.
    state = {re.sub(r"^model\.", "", name): t for name, t in tensors.items() if name.startswith("model.")}
    state["freqs"] = state.pop("layers.0.0.layers.0.0.rotary_embed.freqs")
    for name, inputs in products:
        for source in (casts.get(i, i) for i in inputs):
            if "MatMul" in source and source in tensors:
                state[_module(name) + ".weight"] = tensors[source].T.contiguous()
    with torch.device("meta"):
        model = Roformer()
    model.load_state_dict(state, assign=True)
    return model.eval()
