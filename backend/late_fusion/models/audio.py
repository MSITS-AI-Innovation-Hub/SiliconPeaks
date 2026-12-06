"""Branch C - audio phase / synthesis artifacts (frozen WavLM).

Shape flow for microsoft/wavlm-large (24 layers, hidden 1024, conv stride 320, receptive field 400)
on a 4 s window (L = 64_000 samples at 16 kHz):

    input_values    (B, L)            WavLM-normalised waveform
    attention_mask  (B, L)            1 = real sample
      -> conv feature encoder    T' = floor((L - 400) / 320) + 1 = 199 frames
      -> hidden_states           tuple of 25 tensors (B, T', 1024): CNN projection + 24 layers
      -> stack                   (B, 25, T', 1024)
      -> masked mean over T'     (B, 25, 1024)          "raw" features (cacheable; backbone frozen)
      -> softmax-weighted sum over the 25 layers  (B, 1024)
      -> LayerNorm -> Linear(1024, 512) -> GELU   (B, 512)

All layers are kept (SUPERB-style learned layer weights) because spoofing cues are concentrated in
the lower/middle layers, while the last layer is biased toward phonetic content.
"""

from __future__ import annotations

import torch
from torch import nn
from transformers import WavLMModel

from late_fusion.models.common import FrozenBackboneMixin


class AudioSynthesisBranch(FrozenBackboneMixin):
    def __init__(self, backbone: WavLMModel, out_dim: int = 512):
        super().__init__()
        self.backbone = backbone
        self.freeze_backbone = True
        cfg = backbone.config
        self.num_layers = int(cfg.num_hidden_layers) + 1
        self.hidden = int(cfg.hidden_size)
        self.raw_shape = (self.num_layers, self.hidden)
        self.out_dim = out_dim
        self.layer_logits = nn.Parameter(torch.zeros(self.num_layers))      # uniform at init
        self.proj = nn.Sequential(nn.LayerNorm(self.hidden), nn.Linear(self.hidden, out_dim), nn.GELU())
        self._apply_freeze()

    @classmethod
    def from_pretrained(cls, name: str = "microsoft/wavlm-large", *, out_dim: int = 512
                        ) -> "AudioSynthesisBranch":
        return cls(WavLMModel.from_pretrained(name), out_dim=out_dim)

    def encode(self, input_values: torch.Tensor, attention_mask: torch.Tensor) -> torch.Tensor:
        """(B, L), (B, L) -> (B, num_layers, hidden)."""
        with torch.no_grad():
            out = self.backbone(input_values=input_values, attention_mask=attention_mask,
                                output_hidden_states=True)
            hs = torch.stack(out.hidden_states, dim=1)                      # (B, layers, T', H)
            # Sample-level mask -> frame-level mask using the conv stack's length arithmetic.
            frame_mask = self.backbone._get_feature_vector_attention_mask(hs.shape[2], attention_mask)
            w = frame_mask.to(hs.dtype)[:, None, :, None]                   # (B, 1, T', 1)
            return (hs * w).sum(dim=2) / w.sum(dim=2).clamp_min(1.0)        # (B, layers, H)

    def project(self, raw: torch.Tensor) -> torch.Tensor:
        """(B, num_layers, hidden) -> (B, out_dim)."""
        weights = torch.softmax(self.layer_logits, dim=0).to(raw.dtype)
        pooled = torch.einsum("blh,l->bh", raw, weights)
        return self.proj(pooled)

    def forward(self, input_values: torch.Tensor, attention_mask: torch.Tensor) -> torch.Tensor:
        return self.project(self.encode(input_values, attention_mask))
