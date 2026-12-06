from __future__ import annotations

import logging
from types import SimpleNamespace

import torch
from torch import nn

log = logging.getLogger(__name__)


class FrozenBackboneMixin(nn.Module):
    """Branch with a `backbone` that may be frozen.

    A frozen backbone stays in eval() even when the parent calls .train(), so BatchNorm running
    stats and dropout inside a pre-trained network are never disturbed by fusion-head training.
    """

    backbone: nn.Module
    freeze_backbone: bool

    def _apply_freeze(self) -> None:
        if self.freeze_backbone:
            self.backbone.requires_grad_(False)
            self.backbone.eval()

    def train(self, mode: bool = True):
        super().train(mode)
        if self.freeze_backbone:
            self.backbone.eval()
        return self

    def _grad_ctx(self):
        return torch.no_grad() if self.freeze_backbone else torch.enable_grad()


class BackboneStub(nn.Module):
    """Weightless stand-in exposing only the attributes branches read at construction time.

    Lets the fusion head train / evaluate on cached features without loading ~1.5 GB of
    VideoMAE + WavLM weights. Calling it is a bug (the cache path never runs backbones).
    """

    def __init__(self, num_features: int | None = None, **config):
        super().__init__()
        self.num_features = num_features
        self.config = SimpleNamespace(**config)

    def forward(self, *args, **kwargs):
        raise RuntimeError("BackboneStub cannot encode media; build the model with from_config()")


def load_state_dict_loose(module: nn.Module, path: str) -> None:
    """Load a third-party checkpoint, unwrapping common {'model'|'state_dict': ...} containers
    and DataParallel 'module.' prefixes. Missing/unexpected keys are logged, not fatal."""
    ckpt = torch.load(path, map_location="cpu", weights_only=True)
    for key in ("model", "state_dict", "net"):
        if isinstance(ckpt, dict) and key in ckpt and isinstance(ckpt[key], dict):
            ckpt = ckpt[key]
            break
    ckpt = {k.removeprefix("module."): v for k, v in ckpt.items()}
    result = module.load_state_dict(ckpt, strict=False)
    log.info("loaded %s: %d missing, %d unexpected keys", path,
             len(result.missing_keys), len(result.unexpected_keys))
