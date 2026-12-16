"""scripts/runpod/measure.py: the plan it sends and the table it writes (no pod)."""

import importlib.util
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("measure", ROOT / "scripts" / "runpod" / "measure.py")
measure = importlib.util.module_from_spec(spec)
spec.loader.exec_module(measure)


def models(*ids):
    by_id = {m["id"]: m for m in json.loads((ROOT / "catalog" / "catalog.json").read_text())["models"]}
    return [by_id[i] for i in ids]


def test_the_plan_warms_then_runs_two_jobs_and_revisits_the_previous_model_for_slots():
    steps = measure.plan(models("h3-plug4", "ltx25-rs"), slots=True)
    assert [(s["step"], s["model"]) for s in steps] == [
        ("cold", "h3-plug4"), ("first", "h3-plug4"), ("second", "h3-plug4"),
        ("cold", "ltx25-rs"), ("first", "ltx25-rs"), ("second", "ltx25-rs"), ("again", "h3-plug4"),
    ]
    job = steps[1]["request"][2]["input"]
    assert (job["engine"], job["task"], job["width"], job["height"], job["frames"], job["seed"]) == ("h3", "t2v", 832, 480, 124, 7)
    assert steps[4]["request"][2]["input"]["frames"] == 9
    assert [s["step"] for s in measure.plan(models("h3-plug4", "ltx25-rs"), slots=False)].count("again") == 0


def test_a_long_only_model_gets_its_own_task():
    assert measure.smallest_job(models("longlive2-rs")[0])["task"] == "long"


def test_a_ref2v_model_carries_the_reference_on_every_job_and_refuses_without_one():
    ref = {"b64": "cGljdHVyZQ==", "mime": "image/png"}
    steps = measure.plan(models("fasth3-omni-8step"), slots=False, ref=ref)
    jobs = [s["request"][2]["input"] for s in steps if s["step"] in ("first", "second")]
    assert len(jobs) == 2
    assert all(j["task"] == "ref2v" and j["inputs"] == {"references": [ref]} for j in jobs)
    assert "inputs" not in measure.smallest_job(models("h3-plug4")[0], ref)
    try:
        measure.plan(models("fasth3-omni-8step"), slots=False)
    except ValueError as e:
        assert "--ref" in str(e)
    else:
        raise AssertionError("a ref2v model without --ref must be refused")


def test_the_record_is_a_table_with_failures_listed_and_no_secrets():
    records = [
        {"model": "h3-plug4", "cold": {"stage_s": 48.0, "load_s": 74.9, "warm_clip_s": 9.1, "wall_s": 133.2}, "first": {"wall_s": 12.0}, "second": {"wall_s": 11.5}, "again": {"wall_s": 0.4}},
        {"model": "ltx25-rs", "cold": {"wall_s": 1800.0, "error": "not ready after 1800 s"}},
    ]
    text = measure.readme("load-times", {"gpu": "RTX PRO 6000, 600 W, 595.112.07", "image": "img:sha-1", "slots": 2}, records)
    assert "| h3-plug4 | 48.0 | 74.9 | 9.1 | 133.2 | 12.0 | 11.5 | 0.4 |" in text
    assert "| ltx25-rs | – | – | – | 1800.0 | – | – | – |" in text
    assert "- `ltx25-rs` cold: not ready after 1800 s" in text
    assert "engine slots 2" in text and "Bearer" not in text and "http" not in text


def test_every_planned_job_passes_the_workers_own_validation():
    from fvstudio.catalog import Catalog

    cat = Catalog.load(ROOT / "catalog" / "catalog.json")
    ref = {"b64": "iVBORw0KGgo=", "mime": "image/png"}
    for step in measure.plan(models("fasth3-omni-8step", "fasth3-omni-8step-taeh3", "fastwan-qad-1.3b", "h3-plug4"), slots=False, ref=ref):
        if step["step"] in ("first", "second"):
            cat.validate(step["request"][2]["input"])
