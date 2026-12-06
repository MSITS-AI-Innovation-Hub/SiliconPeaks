"""Branch B - temporal physics / motion (VideoMAE or TimeSformer from Hugging Face).

Shape flow for MCG-NJU/videomae-base (T=16, 224x224, patch 16, tubelet 2, hidden 768):

    pixel_values       (B, T, 3, 224, 224)        transformers' video layout: frames before channels
      -> tubelet embed  (B, (T/2) * (224/16)^2, 768) = (B, 8 * 196, 768) = (B, 1568, 768)
      -> encoder        last_hidden_state (B, 1568, 768)
      -> mean over tokens  (B, 768)               "raw" features (cacheable when frozen)
      -> LayerNorm(768)    (B, 768)

VideoMAE uses fixed sinusoidal position tables sized for exactly config.num_frames x
config.image_size^2, so the clip shape is validated up front rather than failing inside attention.
TimeSformer (facebook/timesformer-base-finetuned-k400, T=8) prepends a CLS token; it is simply
averaged with the patch tokens.
"""

from __future__ import annotations

import torch
from torch import nn
from transformers import PreTrainedModel, TimesformerModel, VideoMAEModel

from late_fusion.models.common import FrozenBackboneMixin


class TemporalMotionBranch(FrozenBackboneMixin):
    def __init__(self, backbone: PreTrainedModel, out_dim: int = 768, freeze_backbone: bool = True):
        super().__init__()
        self.backbone = backbone
        self.freeze_backbone = freeze_backbone
        cfg = backbone.config
        self.num_frames = int(cfg.num_frames)
        self.image_size = int(cfg.image_size)
        self.raw_dim = int(cfg.hidden_size)
        self.out_dim = out_dim
        self.proj = nn.Sequential(nn.LayerNorm(self.raw_dim))
        if out_dim != self.raw_dim:
            self.proj.append(nn.Linear(self.raw_dim, out_dim))
        self._apply_freeze()

    @classmethod
    def from_pretrained(cls, name: str = "MCG-NJU/videomae-base", *, out_dim: int = 768,
                        freeze_backbone: bool = True) -> "TemporalMotionBranch":
        model_cls = TimesformerModel if "timesformer" in name.lower() else VideoMAEModel
        return cls(model_cls.from_pretrained(name), out_dim=out_dim, freeze_backbone=freeze_backbone)

    def encode(self, clip: torch.Tensor) -> torch.Tensor:
        """(B, T, 3, H, W) -> (B, hidden_size)."""
        if clip.dim() != 5 or clip.shape[1] != self.num_frames or clip.shape[2] != 3 \
                or clip.shape[-2:] != (self.image_size, self.image_size):
            raise ValueError(
                f"temporal input must be (B, {self.num_frames}, 3, {self.image_size}, {self.image_size}),"
                f" got {tuple(clip.shape)}")
        with self._grad_ctx():
            tokens = self.backbone(pixel_values=clip).last_hidden_state     # (B, P, hidden)
        return tokens.mean(dim=1)

    def project(self, raw: torch.Tensor) -> torch.Tensor:
        return self.proj(raw)

    def forward(self, clip: torch.Tensor) -> torch.Tensor:
        return self.project(self.encode(clip))
