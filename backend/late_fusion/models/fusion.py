"""LateFusionEnsemble: three independent branches, concatenated, classified by a small MLP.

    Branch A  spatial   (B, N, 3, 224, 224) -> (B, 512)
    Branch B  temporal  (B, 16, 3, 224, 224) -> (B, 768)
    Branch C  audio     (B, 64000)          -> (B, 512)   zeros where has_audio is False
    concat                                   -> (B, 1792)
    head  Linear(1792, 256) -> ReLU -> Dropout(0.5) -> Linear(256, 2)  -> logits (B, 2)

Every branch is split into `encode` (backbone; no grad when frozen) and `project` (always
trainable). `forward` accepts either raw media (keys: spatial, temporal, audio, audio_mask,
has_audio) or pre-computed backbone outputs from the feature cache (keys: spatial_raw,
temporal_raw, audio_raw, has_audio), so cached and end-to-end training share one code path.
"""

from __future__ import annotations

from typing import Any

import torch
from torch import nn

from late_fusion.config import ModelConfig
from late_fusion.models.audio import AudioSynthesisBranch
from late_fusion.models.common import BackboneStub
from late_fusion.models.spatial import SpatialArtifactBranch
from late_fusion.models.temporal import TemporalMotionBranch


class FusionHead(nn.Module):
    def __init__(self, in_dim: int, hidden_dim: int = 256, dropout: float = 0.5, num_classes: int = 2):
        super().__init__()
        self.net = nn.Sequential(
            nn.Linear(in_dim, hidden_dim),
            nn.ReLU(inplace=True),
            nn.Dropout(dropout),
            nn.Linear(hidden_dim, num_classes),
        )

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        return self.net(x)


class LateFusionEnsemble(nn.Module):
    def __init__(self, cfg: ModelConfig, spatial: SpatialArtifactBranch,
                 temporal: TemporalMotionBranch, audio: AudioSynthesisBranch):
        super().__init__()
        for name, branch, want in (("spatial", spatial, cfg.spatial_dim),
                                   ("temporal", temporal, cfg.temporal_dim),
                                   ("audio", audio, cfg.audio_dim)):
            if branch.out_dim != want:
                raise ValueError(f"{name} branch emits {branch.out_dim}-d features, config expects {want}")
        self.cfg = cfg
        self.spatial = spatial
        self.temporal = temporal
        self.audio = audio
        self.head = FusionHead(cfg.fusion_in_dim, cfg.head_hidden_dim, cfg.head_dropout, cfg.num_classes)
        self.audio_dropout_p = 0.0     # set by the trainer; only applied in .train() mode

    @classmethod
    def from_config(cls, cfg: ModelConfig) -> "LateFusionEnsemble":
        return cls(
            cfg,
            SpatialArtifactBranch.from_timm(cfg.spatial_backbone, pretrained=cfg.spatial_pretrained,
                                            checkpoint=cfg.spatial_checkpoint, out_dim=cfg.spatial_dim,
                                            freeze_backbone=cfg.freeze_spatial_backbone),
            TemporalMotionBranch.from_pretrained(cfg.temporal_model, out_dim=cfg.temporal_dim,
                                                 freeze_backbone=cfg.freeze_temporal_backbone),
            AudioSynthesisBranch.from_pretrained(cfg.audio_model, out_dim=cfg.audio_dim),
        )

    @classmethod
    def for_cached_features(cls, cfg: ModelConfig, backbone_dims: dict[str, int]) -> "LateFusionEnsemble":
        """Head-only model (no backbone weights) for training/evaluating on a feature cache.
        backbone_dims comes from `extract_features` meta: spatial_features, temporal_hidden,
        audio_layers, audio_hidden."""
        d = backbone_dims
        return cls(
            cfg,
            SpatialArtifactBranch(BackboneStub(num_features=d["spatial_features"]), cfg.spatial_dim),
            TemporalMotionBranch(BackboneStub(hidden_size=d["temporal_hidden"], num_frames=0, image_size=0),
                                 cfg.temporal_dim),
            AudioSynthesisBranch(BackboneStub(hidden_size=d["audio_hidden"],
                                              num_hidden_layers=d["audio_layers"] - 1), cfg.audio_dim),
        )

    def backbone_dims(self) -> dict[str, int]:
        return {"spatial_features": self.spatial.raw_dim // 2, "temporal_hidden": self.temporal.raw_dim,
                "audio_layers": self.audio.num_layers, "audio_hidden": self.audio.hidden}

    @property
    def backbones_frozen(self) -> bool:
        """True when backbone outputs are fixed, so caching them is exact."""
        return self.spatial.freeze_backbone and self.temporal.freeze_backbone

    def trainable_parameters(self) -> list[nn.Parameter]:
        return [p for p in self.parameters() if p.requires_grad]

    @torch.no_grad()
    def encode(self, batch: dict[str, Any]) -> dict[str, torch.Tensor]:
        """Raw media -> backbone outputs. Only valid without grad, i.e. for frozen backbones."""
        return self._encode(batch)

    def _encode(self, batch: dict[str, Any]) -> dict[str, torch.Tensor]:
        has_audio = batch["has_audio"].bool()                                     # (B,)
        b = has_audio.shape[0]
        spatial_raw = self.spatial.encode(batch["spatial"])                      # (B, 2F)
        temporal_raw = self.temporal.encode(batch["temporal"])                   # (B, 768)

        # Only run WavLM on rows that have audio; the rest stay exactly zero.
        audio_raw = spatial_raw.new_zeros((b, *self.audio.raw_shape))            # (B, 25, 1024)
        if has_audio.any():
            audio_raw[has_audio] = self.audio.encode(batch["audio"][has_audio],
                                                     batch["audio_mask"][has_audio]).to(audio_raw.dtype)
        return {"spatial_raw": spatial_raw, "temporal_raw": temporal_raw,
                "audio_raw": audio_raw, "has_audio": has_audio}

    def fuse(self, raw: dict[str, torch.Tensor]) -> dict[str, torch.Tensor]:
        has_audio = raw["has_audio"].bool()
        if self.training and self.audio_dropout_p > 0:
            keep = torch.rand_like(has_audio, dtype=torch.float32) >= self.audio_dropout_p
            has_audio = has_audio & keep

        f_spatial = self.spatial.project(raw["spatial_raw"])                     # (B, 512)
        f_temporal = self.temporal.project(raw["temporal_raw"])                  # (B, 768)
        # Missing modality: the audio vector is hard zero, not proj(0), so "no audio" is one
        # fixed point in feature space regardless of the projection's learned biases.
        f_audio = self.audio.project(raw["audio_raw"]) * has_audio.unsqueeze(1).to(f_spatial.dtype)

        fused = torch.cat([f_spatial, f_temporal, f_audio], dim=1)               # (B, 1792)
        return {"logits": self.head(fused), "spatial": f_spatial, "temporal": f_temporal,
                "audio": f_audio, "has_audio": has_audio}

    def forward(self, batch: dict[str, Any]) -> dict[str, torch.Tensor]:
        raw = batch if "spatial_raw" in batch else self._encode(batch)
        return self.fuse(raw)
