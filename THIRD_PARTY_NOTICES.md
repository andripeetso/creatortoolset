# Third-party notices

Creator Toolset's own code is MIT (see [LICENSE](LICENSE)). It uses, downloads or ships the third-party parts
below. Most direct dependencies are MIT, ISC, BSD or Apache-2.0; this file lists the ones under other licences,
and the programs the Docker image or the setup scripts download. Each part keeps its own licence.

## FFmpeg (GPL), downloaded by the Docker image

The Docker image does not use the distribution's FFmpeg package. While the image builds,
`apps/captions/scripts/install-ffmpeg-runtime.sh` downloads a checksum-pinned static FFmpeg 7.1 build and
installs it as `/app/runtime/ffmpeg`. FFmpeg is not in this repository.

- The build: the `linux64-gpl` build `ffmpeg-n7.1.5-1-g7d0e842004` from release `autobuild-2026-06-30-13-34` of
  https://github.com/BtbN/FFmpeg-Builds (the exact URL and SHA-256 are in the script).
- Its licence: the GPL, because the build enables GPL components. `ffmpeg -L` prints the exact terms, and the
  archive carries its `LICENSE.txt`.
- Its source: FFmpeg at commit `7d0e842004` of the `release/7.1` branch, https://github.com/FFmpeg/FFmpeg. The
  scripts that make the build, with the versions of the libraries it links, are in the FFmpeg-Builds repository
  at that release.

If you publish an image you built, you distribute that FFmpeg binary: make its source available with it, as
the GPL asks (pointing at the two repositories above at those versions is the usual way).

## FFmpeg (GPL), bundled in the Mac app

The Mac app carries `ffmpeg` and `ffprobe` in `Contents/Resources/server/runtime/`. While the app builds,
`apps/captions/scripts/install-ffmpeg-runtime-mac.sh` downloads them from a checksum-pinned static build.

- The build: FFmpeg 7.1.1 for macOS arm64 from https://ffmpeg.martin-riedl.de (the exact URLs and SHA-256 are in
  the script). It is configured with `--enable-gpl`; `ffmpeg -version` prints the full configuration.
- Its licence: the GPL. `ffmpeg -L` prints the exact terms.
- Its source: every GitHub release of the app carries `ffmpeg-<version>.tar.xz`, FFmpeg's source for the version
  inside it, as published at https://ffmpeg.org/releases/. The scripts that make the build, with the libraries it
  links, are at https://git.martin-riedl.de/ffmpeg/build-script.

The app also bundles Node.js (its licence is `server/NODE-LICENSE` inside the app). This file, `LICENSE`, and
`TRADEMARK.md` are in `Contents/Resources/`.

## npm dependencies

| Package | Licence | How it is used |
|---|---|---|
| `mediabunny` | MPL-2.0 | Direct dependency of `apps/captions`: reads and writes video in the browser (story splitting, local exports). Unmodified; its source is on npm and at https://github.com/Vanilagy/mediabunny. |
| `sharp` | Apache-2.0 | Not a direct dependency: `@huggingface/transformers` pulls it in. |
| `@img/sharp-libvips-*` | LGPL-3.0-or-later | sharp's prebuilt libvips binaries for each platform, installed by npm alongside sharp. Unmodified; libvips' source is at https://github.com/libvips/libvips, the build scripts at https://github.com/lovell/sharp-libvips. |
| `playwright-chromium` | Apache-2.0 | Direct dependency; the Docker image downloads Playwright's Chromium headless shell (BSD-3-Clause, with Chromium's own third-party notices inside the browser's folder). |
| `type-fest` (one copy), `victory-vendor` | (MIT OR CC0-1.0), MIT AND ISC | Pulled in by other packages; listed only because their licence fields name two licences. |

`pnpm licenses list --prod` in `apps/captions` prints every package's licence.

## FilmCraft native editor and loudness maths (MIT / Apache-2.0)

Creator Toolset bundles the native FilmCraft video editor (`apps/editor-native/`, shipped inside the Mac app as
`Contents/Frameworks/libfilmcraft_embed.dylib`), adapted from FilmCraft, https://github.com/storytold/filmcraft.
FilmCraft is dual-licensed under the MIT License or the Apache License 2.0; Creator Toolset uses it under the MIT
License (full source notices are in `apps/editor-native/LICENSE-MIT`, `apps/editor-native/LICENSE-APACHE`,
`apps/editor-native/NOTICE` and `apps/editor-native/ATTRIBUTION.md`, and the Mac app ships `LICENSE-MIT`, `NOTICE`,
`ATTRIBUTION.md` and the editor's bundled font licences `OFL-*.txt` in `Contents/Resources/filmcraft/`).

```
MIT License

Copyright (c) 2026 ArtCraft Team and the FilmCraft contributors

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
```

- `craft-libs` (workspace crates inside `apps/editor-native/`): dual-licensed MIT OR Apache-2.0.

The Designer in the Mac app (`Contents/Frameworks/libdesigner_embed.dylib`, built by `apps/designer-native/`) is
FigCraft, https://github.com/storytold/figcraft, at the commit `apps/designer-native/Cargo.toml` names: dual-licensed
under the MIT License or the Apache License 2.0, used here under the MIT License ("Copyright (c) 2026 ArtCraft Team and
the FigCraft contributors", the same terms as above). Its source is not copied into this repository; the Mac app ships
its `LICENSE-MIT`, `NOTICE` and `ATTRIBUTION.md` in `Contents/Resources/figcraft/`, taken from that commit when the app
is built.
- `symphonia` (audio demuxing/decoding crates linked into `libfilmcraft_embed.dylib`): MPL-2.0, unmodified; its source
  is on crates.io and at https://github.com/pdeljanov/Symphonia.
- Bundled editor fonts (`Inter`, `Noto Serif`, `JetBrains Mono`, OFL-1.1) and egui fallback fonts (`egui-icons` MIT,
  `Noto Emoji` OFL-1.1, `Ubuntu Light` Ubuntu Font Licence 1.0, `Hack` MIT / Bitstream Vera License): their full
  copyright notices and licence texts are in `apps/editor-native/NOTICE` and `apps/editor-native/assets/fonts/OFL-*.txt`
  (copied into `Contents/Resources/filmcraft/` in the Mac app).
- The web editor's loudness meter and Normalize (`apps/captions/src/lib/nle/loudness.ts`: BS.1770 K-weighting,
  gating and true-peak oversampling) are ported from FilmCraft's `crates/audio-dsp` (`loudness.rs`, `oversample.rs`),
  used under the MIT License above.

## Fonts

`apps/captions/public/fonts/` bundles Google Fonts under the SIL Open Font License 1.1 (the text is in `OFL.txt`
there): Anton, Archivo, Archivo Black, Bebas Neue, Inter, Montserrat, Oswald and Poppins.

## Provider and platform marks

The AI provider marks in Settings (`apps/captions/src/components/settings/ProviderLogos.tsx`) are single SVG paths
copied into the code: most from [Simple Icons](https://simpleicons.org) (CC0 1.0), Grok and Antigravity from
[@lobehub/icons-static-svg](https://github.com/lobehub/lobe-icons) (MIT). The social platform marks in Settings →
Social accounts (`apps/captions/src/components/settings/PlatformLogos.tsx`: Instagram, Facebook, YouTube, TikTok, X)
are single paths from Simple Icons (CC0 1.0), as published there. The marks themselves are trademarks of
their owners and are shown only to name the product a row is about.

Face Blur's example picture (`apps/captions/editor-steps/blur-faces/example.ts`, a still cropped from the film) is
from *Tears of Steel*, (CC) Blender Foundation | [mango.blender.org](https://mango.blender.org), licensed
[CC BY 3.0](https://creativecommons.org/licenses/by/3.0/). Settings → Face Blur credits it under the picture.

## Optional runtimes you build yourself

These are not in the repository or the Docker image. The setup scripts fetch them on your machine, and they
copy each one's licence next to the files they install.

- Video fingerprints (`scripts/install-fingerprint-runtime.sh`): Meta's ThreatExchange PDQ and TMK reference
  code, BSD licence (`THREATEXCHANGE-LICENSE`). PDQ includes CImg, dual-licensed CeCILL-C or CeCILL 2.1
  (`CIMG-NOTICE`).
- The AI Editor's face step, Face refinement (`apps/captions/editor-steps/face-refine`),
  installs a Python runtime on the computer the first time it runs, into the app's data folder
  (`runtime/mediapipe-<hash>/`, the list in `apps/captions/api/editor/mediapipe-requirements.ts`), never before the
  person switches the step on. pip installs these from PyPI:
  - `mediapipe` 1.2.2: Apache-2.0.
  - `opencv-contrib-python` 5.0.0.93: OpenCV under Apache-2.0, its packaging MIT. The wheel bundles FFmpeg (LGPL
    2.1) and other libraries; their licences are in the wheel's `cv2/LICENSE-3RD-PARTY.txt`.
  - their dependencies: NumPy (BSD-3-Clause and others, as its metadata lists), matplotlib (the matplotlib licence,
    PSF-based), Pillow (MIT-CMU), certifi (MPL-2.0, unmodified, source at https://github.com/certifi/python-certifi),
    absl-py, flatbuffers and tzdata (Apache-2.0), sounddevice and pyparsing (MIT), cffi (MIT-0), and contourpy,
    cycler, kiwisolver, pycparser, python-dateutil and packaging (BSD, packaging also Apache-2.0). Versions are
    what pip picks for that Python, so check `pip freeze` in the venv for the exact set.

  The step then downloads its MediaPipe models from Google's model storage (URLs and SHA-256 in the step's
  `plugin.ts`), all under Apache-2.0 according to their model cards:
  - Face refinement: `face_landmarker.task` (BlazeFace short range, Face Mesh V2 and Blendshape V2) and
    `selfie_multiclass_256x256.tflite` (Multiclass Segmentation).
- The AI Editor's eye line (`apps/captions/api/editor/eyeline.ts`): on the person's own computer, the first analyze
  downloads the YuNet face detector `face_detection_yunet_2023mar.onnx` (232 KB) from the OpenCV Zoo copy on Hugging
  Face (`opencv/face_detection_yunet`, revision and SHA-256 pinned in that file) into the app's data folder
  (`models/opencv/face_detection_yunet/`). MIT, Copyright (c) 2020 Shiqi Yu (the `LICENSE` in that repository).
- The Media Library's cut model (`apps/captions/api/library/cuts.ts`): on a Linux computer with an NVIDIA graphics
  card, the first read of a video downloads TransNetV2 `transnetv2.onnx` (31 MB, an ONNX export of the original
  weights) from Hugging Face (`elya5/transnetv2`, revision and SHA-256 pinned in that file) into the app's data folder
  (`models/elya5/transnetv2/`). TransNetV2 by Tomáš Souček and Jakub Lokoč, MIT, Copyright (c) 2020 Tomáš Souček
  (github.com/soCzech/TransNetV2); the export is published under MIT.
- The AI Editor's subject tracker (`apps/captions/api/editor/subject.ts`), for reframing footage with no faces: only on a
  computer running Linux x86-64 with an NVIDIA graphics card, the first time a moment with no faces is reframed there
  or a subject clicked in Review is followed. It installs its own Python runtime into the app's data folder
  (`runtime/subject-<hash>/`, the list in `apps/captions/api/editor/subject-requirements.ts`). pip installs these from
  PyPI:
  - `torch` 2.15.0 (PyTorch: BSD-3-Clause, with the parts its metadata lists under Apache-2.0, BSD-2-Clause, BSL-1.0,
    ISC, MIT and Zlib), `torchvision` 0.29.2 (BSD-3-Clause), `triton` 3.9.0 (MIT).
  - NVIDIA's CUDA libraries that PyTorch needs (`nvidia-cublas`, `nvidia-cudnn-cu13`, `nvidia-cuda-runtime` and the
    other `nvidia-*` packages, `cuda-toolkit`): NVIDIA's own licence (LicenseRef-NVIDIA-Proprietary, the NVIDIA
    Software License Agreement and CUDA EULA in each wheel). They come from PyPI onto the person's computer; this
    repository does not ship them. `cuda-bindings` and `cuda-pathfinder`: Apache-2.0.
  - `transformers` 5.23.0, `huggingface-hub`, `tokenizers`, `safetensors` and `hf-xet` (Apache-2.0).
  - their dependencies: NumPy (BSD-3-Clause and others, as its metadata lists), Pillow (MIT-CMU), regex (Apache-2.0
    and CNRI-Python), tqdm (MPL-2.0 and MIT), `truststore`, `pydantic`, `pydantic-core`, `rich`, `typer`,
    `anyio`, `h11`, `filelock`, `pyyaml`, `setuptools`, `markdown-it-py`, `mdurl`, `annotated-types`, `annotated-doc`
    and `typing-inspection` (MIT), `click`, `fsspec`, `idna`, `markupsafe`, `jinja2`, `networkx`, `httpx2` and
    `httpcore2` (BSD-3-Clause), `sympy` and `mpmath` (BSD), `pygments` (BSD-2-Clause), `packaging` (Apache-2.0 or
    BSD-2-Clause), `shellingham` (ISC), `typing-extensions` (PSF-2.0).

  It then downloads two models from Hugging Face into the app's data folder (`runtime/subject/models/`), each pinned
  to a commit in `subject-engine.ts`, both Apache-2.0 according to their model cards:
  - SAM 2.1 Hiera Small (`facebook/sam2.1-hiera-small`, 184 MB), Meta's Segment Anything Model 2.1.
  - Grounding DINO Tiny (`IDEA-Research/grounding-dino-tiny`, 689 MB), IDEA Research's text-to-box detector.

## Antigravity (Google), downloaded on your computer

Not in the repository, the Docker image or the Mac app, and never redistributed by this project. Settings →
Providers → Antigravity → Install downloads Google's own Antigravity agent server for editors (`agy_acp_server` and
`localharness_external`, release 1.4.5) from Google's download site (`dl.google.com/agy-extensions/releases/`) into
the app's data folder (`antigravity/runtime/`), checked against the size and SHA-256 pinned in
`apps/captions/api/lib/antigravity.ts`. It is Google's proprietary software: Google's terms for Antigravity and the
Google account you sign in with apply to it, not this project's licence. Delete program (the provider's menu) removes it.

## Mac app

- [Sparkle](https://github.com/sparkle-project/Sparkle) (updates): MIT.
- WhisperKit (dictation's speech recognition), the `WhisperKit` library of
  [argmax-oss-swift](https://github.com/argmaxinc/argmax-oss-swift) 1.1.0, statically linked: MIT, Copyright (c) 2024
  argmax, inc. Its package also lists swift-argument-parser (Apache-2.0) for its command-line tools, which the app does
  not link.
- The Whisper speech models (OpenAI, MIT, https://github.com/openai/whisper), converted for Core ML by Argmax
  (https://huggingface.co/argmaxinc/whisperkit-coreml). Not in the app: dictation downloads the one chosen in
  Settings the first time someone dictates, into `~/Library/Application Support/Creator Toolset/dictation/models`.
- [FluidAudio](https://github.com/FluidInference/FluidAudio) 0.18.3 by FluidInference (dictation's Parakeet models
  on the Neural Engine), statically linked: Apache-2.0 (https://www.apache.org/licenses/LICENSE-2.0). It links in,
  each listed in its `ThirdPartyLicenses/` folder:
  - fastcluster: BSD 2-clause. Until package version 1.1.23: © 2011 Daniel Müllner <https://danifold.net>; all
    changes from version 1.1.24 on: © Google Inc. All rights reserved. Redistribution and use in source and binary
    forms, with or without modification, are permitted provided that the following conditions are met:
    redistributions of source code must retain the above copyright notice, this list of conditions and the following
    disclaimer; redistributions in binary form must reproduce the above copyright notice, this list of conditions and
    the following disclaimer in the documentation and/or other materials provided with the distribution. THIS SOFTWARE
    IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING,
    BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED.
    IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL,
    EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES;
    LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN
    CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
    SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
  - VBx (speaker clustering): Apache-2.0.
  - NemoTextProcessing, the prebuilt library of https://github.com/FluidInference/text-processing-rs: Apache-2.0,
    with NVIDIA NeMo Text Processing's grammars (Apache-2.0, Copyright (c) NVIDIA CORPORATION & AFFILIATES), rustfst
    and flate2 (MIT or Apache-2.0) and their MIT/Apache-2.0 crates.
- The Parakeet speech models: NVIDIA Parakeet TDT 0.6B v2 and v3 (https://huggingface.co/nvidia/parakeet-tdt-0.6b-v2,
  https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3), CC-BY-4.0 (https://creativecommons.org/licenses/by/4.0/),
  converted for Core ML by FluidInference (https://huggingface.co/FluidInference/parakeet-tdt-0.6b-v3-coreml and
  `-v2-coreml`, CC-BY-4.0). Not in the app: dictation downloads the one chosen into
  `~/Library/Application Support/Creator Toolset/dictation/models/parakeet`.
- The Media Library's cut model (`Sources/CreatorToolsetMac/CutModel.swift`): TransNetV2 by Tomáš Souček and Jakub
  Lokoč (github.com/soCzech/TransNetV2), MIT, Copyright (c) 2020 Tomáš Souček, converted for Core ML by
  `apps/mac/scripts/transnetv2-coreml.py` from the MIT weights the server uses. Not in the app: on a Mac with Apple
  silicon, the first picture read of a file kept on the Mac downloads it (14 MB, from the release
  `transnetv2-coreml-1` of the repository the app updates from, SHA-256 pinned in that file) into
  `~/Library/Application Support/Creator Toolset/models/transnetv2-coreml-1`.
- The server inside the app (`apps/mac/scripts/build-app.sh` puts it in `Contents/Resources/server`):
  - Node.js 22 for macOS arm64 (the official build from nodejs.org, version and SHA-256 in the script): MIT,
    with the licences of the libraries it includes in `NODE-LICENSE` next to it.
  - FFmpeg and ffprobe 7.1.1 for macOS arm64 (`apps/captions/scripts/install-ffmpeg-runtime-mac.sh`): the static
    build `1741000090_7.1.1` from https://ffmpeg.martin-riedl.de (URL and SHA-256 in the script), GPL because it
    enables GPL components (`ffmpeg -L`). Its source is FFmpeg's `n7.1.1` tag at https://github.com/FFmpeg/FFmpeg;
    the build's library versions are on that page (`versions.txt`). If you hand out an app you built, make that
    source available with it, as for the Docker image above.
  - `onnxruntime-node` (MIT) and `playwright-chromium` with `playwright-core` (Apache-2.0), and their npm
    dependencies; the fingerprint tools listed above.
  - The plug-in builder's packages, `esbuild`, `tailwindcss`, `tailwindcss-animate` and `postcss` (all MIT), with
    their npm dependencies, each with its licence file in `node_modules`.
- The native video editor (`apps/mac/scripts/build-app.sh` puts it in `Contents/Frameworks/libfilmcraft_embed.dylib`):
  built from `apps/editor-native/` (FilmCraft and `craft-libs`, MIT OR Apache-2.0, with `symphonia` under MPL-2.0
  unmodified; its `LICENSE-MIT`, `NOTICE`, `ATTRIBUTION.md` and bundled font licences `OFL-*.txt` are copied into
  `Contents/Resources/filmcraft/`, and see the FilmCraft section above).

## Dictation code in the Mac app

The dictation in `apps/mac/Sources/CreatorToolsetMac/Dictation/` (talk keys, microphone capture, transcription,
pasting at the cursor, the pill, History, Transcribe a file) is adapted from Parrot, an open-source macOS dictation
app by Humanitas Labs (https://github.com/humanitas-labs/parrot), published under this licence:

```
MIT License

Copyright (c) 2026 Humanitas Labs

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
```
