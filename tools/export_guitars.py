"""Готовит схему модели гитар для сайта: docs/model/guitars.onnx

    uv run --with onnx --with onnxruntime python tools/export_guitars.py

В файл попадает только схема. Вместо весов в ней записано, в каком месте
исходного файла с Hugging Face они лежат, и браузер берёт их оттуда.
"""
import sys
import tempfile
import types
import zipfile
from pathlib import Path

import numpy as np
import onnx
import onnxruntime as ort
import torch
from onnx import TensorProto, numpy_helper

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import guitars  # noqa: E402
from export_onnx import OUT, Core  # noqa: E402

SCHEME = OUT.with_name("guitars.onnx")
WEIGHTS = "guitars.ckpt"            # под этим именем веса передаёт docs/worker.js


def places(path):
    """Содержимое каждого тензора -> (смещение в файле, длина)."""
    found = {}
    with zipfile.ZipFile(path) as z, open(path, "rb") as f:
        for item in z.infolist():
            if "/data/" not in item.filename:
                continue
            if item.compress_type != zipfile.ZIP_STORED:
                sys.exit("Веса сжаты, прочитать их по смещению нельзя")
            f.seek(item.header_offset)
            head = f.read(30)
            start = item.header_offset + 30 + int.from_bytes(head[26:28], "little") + int.from_bytes(head[28:30], "little")
            f.seek(start)
            found[f.read(item.file_size)] = (start, item.file_size)
    return found


def point_outside(proto, path):
    """Заменяет веса в схеме ссылками на исходный файл."""
    where, inside = places(path), 0
    for init in proto.graph.initializer:
        raw = numpy_helper.to_array(init).tobytes()
        if init.data_type != TensorProto.FLOAT or raw not in where:
            inside += len(raw)
            continue
        offset, length = where[raw]
        for field in ("raw_data", "float_data"):
            init.ClearField(field)
        init.data_location = TensorProto.EXTERNAL
        for key, value in (("location", WEIGHTS), ("offset", offset), ("length", length)):
            init.external_data.add(key=key, value=str(value))
    print("осталось в схеме, КБ:", round(inside / 1000, 1))


def main():
    path = guitars.fetch()
    model = guitars.load(path)
    length = int(model.segment * model.samplerate)
    torch.manual_seed(0)
    mix = torch.randn(1, 2, length) * 0.1
    with torch.no_grad():
        expected = model(mix)
        spec = model._magnitude(model._spec(mix)).contiguous()
    restore = types.SimpleNamespace(mask=model._mask, ispec=model._ispec)
    torch.onnx.export(Core(model), (mix, spec), str(SCHEME), input_names=["mix", "spec"],
                      output_names=["freq", "time"], opset_version=17, dynamo=False,
                      do_constant_folding=False)      # иначе веса сольются и не найдутся в файле
    proto = onnx.load(str(SCHEME))
    point_outside(proto, path)
    onnx.save(proto, str(SCHEME))

    with tempfile.TemporaryDirectory() as folder:
        (Path(folder) / "m.onnx").write_bytes(SCHEME.read_bytes())
        (Path(folder) / WEIGHTS).write_bytes(path.read_bytes())
        session = ort.InferenceSession(str(Path(folder) / "m.onnx"), providers=["CPUExecutionProvider"])
        f, t = session.run(None, {"mix": mix.numpy(), "spec": spec.numpy()})
        del session
    got = restore.ispec(restore.mask(None, torch.from_numpy(f)), length) + torch.from_numpy(t)
    error = float((got - expected).abs().max())
    print("отрезок", length, "ошибка ONNX", error, "громкость", float(expected.abs().max()),
          "МБ", round(SCHEME.stat().st_size / 1e6, 2))
    if not np.isfinite(error) or error > 0.01:
        sys.exit("Результат ONNX не совпал с исходной моделью")


if __name__ == "__main__":
    main()
