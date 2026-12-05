"""The Real-ESRGAN / TAEH3 files are linked before the worker checks for them."""


def test_upscale_and_preview_weights_are_linked_before_the_first_job(tmp_path, monkeypatch):
    # On a fresh pod nothing is linked; the settings used to see no Real-ESRGAN / TAEH3 file
    # and refuse every upscale / preview job.
    import json as _json
    from pathlib import Path as _Path
    from fvstudio.catalog import Catalog
    from fvstudio.worker import Config, Worker

    vol = tmp_path / "vol"
    (vol / "weights/fastwan-public").mkdir(parents=True)
    (vol / "weights/fastwan-public/realesr-animevideov3.safetensors").write_bytes(b"x")
    (vol / "weights/auxiliary/tae").mkdir(parents=True)
    (vol / "weights/auxiliary/tae/taeh3.safetensors").write_bytes(b"x")
    for k, v in {
        "STUDIO_VOLUME": vol, "STUDIO_VOLUME_WEIGHTS": vol / "weights", "STUDIO_VOLUME_EXTRAS": vol / "h3-rs",
        "STUDIO_LINK_ROOT": tmp_path / "w", "STUDIO_STAGE_DIR": tmp_path / "stage",
        "STUDIO_ESRGAN": tmp_path / "w/fastwan-public/realesr-animevideov3.safetensors",
        "STUDIO_TAEH3": tmp_path / "w/auxiliary/tae/taeh3.safetensors",
    }.items():
        monkeypatch.setenv(k, str(v))
    cat = Catalog.load()
    cfg = Config.from_env()
    w = Worker(cfg, cat, store=None, bucket=None, log=lambda s: None)
    assert w.settings.esrgan and w.settings.taeh3
