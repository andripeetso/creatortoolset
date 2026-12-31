"""One-time ONNX export of DOVER-Mobile (VQAssessment/DOVER v0.5.0). No user media is used.

Usage:
  git clone --depth 1 https://github.com/VQAssessment/DOVER.git
  curl -fL -o DOVER-Mobile.pth https://github.com/VQAssessment/DOVER/releases/download/v0.5.0/DOVER-Mobile.pth
  python3 export-dover.py ./DOVER ./DOVER-Mobile.pth ./runtime/dover
"""
import hashlib
import json
from pathlib import Path
import sys
import types

import torch
import torch.nn as nn

SOURCE_URL = "https://github.com/VQAssessment/DOVER/releases/download/v0.5.0/DOVER-Mobile.pth"
SOURCE_SHA256 = "81b487be2aa4b3dd6920afa2e92294ed8fdd46a306911f75ecc8e6938a670884"

repo_dir, weights_path, dest_dir = Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3])
assert hashlib.sha256(weights_path.read_bytes()).hexdigest() == SOURCE_SHA256, "Unrecognized DOVER-Mobile.pth checksum"
dest_dir.mkdir(parents=True, exist_ok=True)

# Minimal eval-only timm.models.layers & dover package stubs so cv2/decord/timm are not required at export time.
timm = types.ModuleType("timm"); timm.__path__ = []
timm_models = types.ModuleType("timm.models"); timm_models.__path__ = []
timm_layers = types.ModuleType("timm.models.layers")
timm_reg = types.ModuleType("timm.models.registry")
timm_layers.trunc_normal_ = nn.init.trunc_normal_


class DropPath(nn.Module):
    def __init__(self, drop_prob=0.0):
        super().__init__()

    def forward(self, x):
        return x


timm_layers.DropPath = DropPath
timm_layers.to_2tuple = lambda x: (x, x) if not isinstance(x, tuple) else x
timm_layers.to_3tuple = lambda x: (x, x, x) if not isinstance(x, tuple) else x
timm_reg.register_model = lambda fn: fn
sys.modules.setdefault("timm", timm)
sys.modules.setdefault("timm.models", timm_models)
sys.modules.setdefault("timm.models.layers", timm_layers)
sys.modules.setdefault("timm.models.registry", timm_reg)

pkg = types.ModuleType("dover")
pkg.__path__ = [str((repo_dir / "dover").resolve())]
sys.modules["dover"] = pkg
from dover.models.evaluator import DOVER  # noqa: E402

model = DOVER(
    backbone={"technical": {"type": "conv_femto"}, "aesthetic": {"type": "conv_femto"}},
    backbone_preserve_keys="technical,aesthetic",
    divide_head=True,
    vqa_head={"in_channels": 384, "hidden_channels": 32},
)
sd = torch.load(str(weights_path), map_location="cpu", weights_only=False)
if "state_dict" in sd:
    sd = sd["state_dict"]
model.load_state_dict(sd, strict=True)
model.eval()


class DoverMobileOnnx(nn.Module):
    def __init__(self, m):
        super().__init__()
        self.technical_backbone = m.technical_backbone
        self.technical_head = m.technical_head
        self.aesthetic_backbone = m.aesthetic_backbone
        self.aesthetic_head = m.aesthetic_head

    def forward(self, aes_view, tech_view):
        aes = torch.mean(self.aesthetic_head(self.aesthetic_backbone(aes_view)), (1, 2, 3, 4))
        tech = torch.mean(self.technical_head(self.technical_backbone(tech_view)), (1, 2, 3, 4))
        return aes, tech


wrap = DoverMobileOnnx(model).eval()
torch.manual_seed(7)
aes_in = torch.randn(1, 3, 32, 224, 224)
tech_in = torch.randn(1, 3, 32, 224, 224)
target = dest_dir / "dover-mobile.onnx"
with torch.no_grad():
    torch.onnx.export(
        wrap,
        (aes_in, tech_in),
        str(target),
        input_names=["aes_view", "tech_view"],
        output_names=["aesthetic", "technical"],
        opset_version=17,
        dynamo=False,
    )

manifest = {
    "model": "dover-mobile",
    "source": SOURCE_URL,
    "sourceSha256": SOURCE_SHA256,
    "sha256": hashlib.sha256(target.read_bytes()).hexdigest(),
    "clipLen": 32,
    "viewSize": 224,
    "opset": 17,
    "torch": torch.__version__,
}
(dest_dir / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
print(json.dumps(manifest, indent=2))
