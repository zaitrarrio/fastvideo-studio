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


def test_a_model_that_needs_more_host_ram_than_the_worker_has_is_refused():
    import pytest
    from fvstudio.catalog import Catalog
    from fvstudio.errors import JobError
    from fvstudio.worker import check_host_ram, parse_host_ram

    cat = Catalog.load()
    m = cat.model("fastvideo", "wan14b-plug-4step")
    assert m.min_ram_gib >= 100
    with pytest.raises(JobError, match="needs about 150 GB of host RAM and this worker has 94 GB"):
        check_host_ram(m, 94.0)
    check_host_ram(m, 283.0)
    check_host_ram(m, None)
    check_host_ram(cat.model("h3", "h3-plug4"), 8.0)
    assert round(parse_host_ram("max\n", "MemTotal:  98304000 kB\n")) == 101
    assert round(parse_host_ram("94000000000\n", "MemTotal:  296000000 kB\n")) == 94
    assert parse_host_ram(None, None) is None
