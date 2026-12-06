"""Branch A - spatial / pixel forensics (placeholder for a Corvi- or DIRE-style detector).

Shape flow (B videos, N frames, S = image size, F = backbone feature width, e.g. 2048 for ResNet-50):

    frames  (B, N, 3, S, S)
      -> view       (B*N, 3, S, S)
      -> backbone   (B*N, F)              timm model with num_classes=0 -> globally pooled features
      -> view       (B, N, F)
      -> [mean_N ; max_N]  (B, 2F)        "raw" features (cacheable when the backbone is frozen)
      -> LayerNorm -> Linear(2F, 512) -> GELU
      -> (B, 512)

Max-pooling over frames keeps a signal from a single strongly-manipulated frame that mean-pooling
alone would dilute.

To use a real artifact detector, point `spatial_checkpoint` at its weights. Corvi et al. ship a
ResNet-50 trained on latent-diffusion images; DIRE ships a ResNet-50 trained on diffusion
reconstruction error (which additionally needs a DDIM inversion step before this branch).
"""

from __future__ import annotations

import timm
import torch
from torch import nn

from late_fusion.models.common import FrozenBackboneMixin, load_state_dict_loose


class SpatialArtifactBranch(FrozenBackboneMixin):
    def __init__(self, backbone: nn.Module, out_dim: int = 512, freeze_backbone: bool = True):
        super().__init__()
        self.backbone = backbone
        self.freeze_backbone = freeze_backbone
        feat = int(backbone.num_features)
        self.raw_dim = 2 * feat
        self.out_dim = out_dim
        self.proj = nn.Sequential(nn.LayerNorm(self.raw_dim), nn.Linear(self.raw_dim, out_dim), nn.GELU())
        self._apply_freeze()

    @classmethod
    def from_timm(cls, name: str = "resnet50", *, pretrained: bool = True, checkpoint: str | None = None,
                  out_dim: int = 512, freeze_backbone: bool = True) -> "SpatialArtifactBranch":
        backbone = timm.create_model(name, pretrained=pretrained and checkpoint is None, num_classes=0)
        if checkpoint:
            load_state_dict_loose(backbone, checkpoint)
        return cls(backbone, out_dim=out_dim, freeze_backbone=freeze_backbone)

    def encode(self, frames: torch.Tensor) -> torch.Tensor:
        """(B, N, 3, S, S) -> (B, 2F)."""
        if frames.dim() != 5:
            raise ValueError(f"spatial input must be (B, N, 3, S, S), got {tuple(frames.shape)}")
        b, n = frames.shape[:2]
        with self._grad_ctx():
            per_frame = self.backbone(frames.flatten(0, 1))          # (B*N, F)
        per_frame = per_frame.view(b, n, -1)                         # (B, N, F)
        return torch.cat([per_frame.mean(dim=1), per_frame.amax(dim=1)], dim=-1)

    def project(self, raw: torch.Tensor) -> torch.Tensor:
        """(B, 2F) -> (B, out_dim)."""
        return self.proj(raw)

    def forward(self, frames: torch.Tensor) -> torch.Tensor:
        return self.project(self.encode(frames))
