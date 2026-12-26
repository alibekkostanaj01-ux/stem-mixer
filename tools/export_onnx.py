"""Готовит модель htdemucs_6s для сайта: docs/model/htdemucs_6s.onnx

    uv run --with onnx --with onnxruntime python tools/export_onnx.py

Преобразование Фурье остаётся снаружи (его делает docs/dsp.js), потому что
комплексные числа в ONNX не поддерживаются. Веса хранятся в float16, как и
в исходном файле Demucs, поэтому модель занимает около 55 МБ.
"""
import sys
import types
from pathlib import Path

import numpy as np
import onnx
import onnxruntime as ort
import torch
from demucs.pretrained import get_model
from onnx import TensorProto, helper, numpy_helper

OUT = Path(__file__).resolve().parent.parent / "docs" / "model" / "htdemucs_6s.onnx"


class Core(torch.nn.Module):
    """HTDemucs без прямого и обратного преобразования Фурье."""

    def __init__(self, model):
        super().__init__()
        self.model = model
        model.use_train_segment = False
        model._spec = lambda mix: self.spec
        model._magnitude = lambda z: z
        model._mask = lambda z, m: m

        def keep(m, length):
            self.freq = m
            return torch.zeros(1, 1, 1, length)
        model._ispec = keep

    def forward(self, mix, spec):
        self.spec = spec
        time = self.model(mix)
        return self.freq, time


def halve_weights(proto):
    """float32-веса -> float16 + Cast. Считает модель по-прежнему в float32."""
    graph, casts = proto.graph, []
    for i, init in enumerate(list(graph.initializer)):
        if init.data_type != TensorProto.FLOAT:
            continue
        data = numpy_helper.to_array(init)
        if data.size < 1024:
            continue
        small = numpy_helper.from_array(data.astype(np.float16), init.name + "_f16")
        casts.append(helper.make_node("Cast", [small.name], [init.name], to=TensorProto.FLOAT,
                                      name=f"weight_cast_{i}"))
        graph.initializer.remove(init)
        graph.initializer.append(small)
    for node in reversed(casts):
        graph.node.insert(0, node)


def main():
    model = get_model("htdemucs_6s").models[0].eval()
    length = int(model.segment * model.samplerate)
    torch.manual_seed(0)
    mix = torch.randn(1, 2, length) * 0.1
    with torch.no_grad():
        expected = model(mix)
        z = model._spec(mix)
        spec = model._magnitude(z).contiguous()
    restore = types.SimpleNamespace(mask=model._mask, ispec=model._ispec)
    core = Core(model)
    with torch.no_grad():
        freq, time = core(mix, spec)
        joined = restore.ispec(restore.mask(None, freq), length) + time
    print("отрезок", length, "спектр", tuple(spec.shape), "ошибка обёртки",
          float((joined - expected).abs().max()))

    OUT.parent.mkdir(parents=True, exist_ok=True)
    torch.onnx.export(core, (mix, spec), str(OUT), input_names=["mix", "spec"],
                      output_names=["freq", "time"], opset_version=17, dynamo=False)
    proto = onnx.load(str(OUT))
    halve_weights(proto)
    onnx.checker.check_model(proto)
    onnx.save(proto, str(OUT))

    session = ort.InferenceSession(str(OUT), providers=["CPUExecutionProvider"])
    f, t = session.run(None, {"mix": mix.numpy(), "spec": spec.numpy()})
    got = restore.ispec(restore.mask(None, torch.from_numpy(f)), length) + torch.from_numpy(t)
    error = float((got - expected).abs().max())
    print("ошибка ONNX", error, "громкость", float(expected.abs().max()),
          "МБ", round(OUT.stat().st_size / 1e6, 1))
    if error > 0.01:
        sys.exit("Результат ONNX не совпал с Demucs")


if __name__ == "__main__":
    main()
