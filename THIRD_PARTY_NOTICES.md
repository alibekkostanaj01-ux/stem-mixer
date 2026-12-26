# Сторонние компоненты

В репозиторий включены:

- `docs/model/htdemucs_6s.onnx` – модель htdemucs_6s из [Demucs](https://github.com/facebookresearch/demucs), переведённая в ONNX. Код Demucs распространяется по MIT License, Copyright (c) Meta Platforms, Inc. and affiliates. Для самих весов модели лицензия точно не определена: автор Demucs [пишет](https://github.com/adefossez/demucs#license), что к `htdemucs_6s`, вероятно, применима CC BY-NC (только некоммерческое использование).
- `docs/vendor/` – [ONNX Runtime Web](https://github.com/microsoft/onnxruntime) 1.31.1. MIT License, Copyright (c) Microsoft Corporation.

Скачивается при первом использовании, в репозиторий не входит:

- Веса модели HTDemucs4 Lead-Rhythm Guitar, автор Dry Paint Dealer Undr, [со страницы на Hugging Face](https://huggingface.co/noblebarkrr/mvsepless_resources). Лицензия для них не указана. В `docs/model/guitars.onnx` лежит только схема вычислений без весов, она построена из кода Demucs.
- Веса модели BS-RoFormer SW для режима «Высокое качество» в программе, [со страницы на Hugging Face](https://huggingface.co/elicwhite/bs-roformer-sw-6stem-onnx). Метка MIT на этой странице относится к коду и переводу в ONNX. Для самих весов лицензия не указана, и кто их обучил, неизвестно. Устройство модели в `roformer.py` повторяет [BS-RoFormer](https://github.com/lucidrains/BS-RoFormer), MIT License, Copyright (c) 2023 Phil Wang.

Текст MIT License для кода Demucs, BS-RoFormer и ONNX Runtime Web:

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
