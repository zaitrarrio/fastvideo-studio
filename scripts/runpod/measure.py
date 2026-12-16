#!/usr/bin/env python3
"""Load and first-clip times on a running pod, written as a `docs/runs/` record.

Nothing in the load-time work (docs/pod-mode.md, "Warm before the first job" onwards) has a
number until this has run on a card. It drives the pod `scripts/runpod/pod.py up` started (the
same ledger, the pod's own bearer token), one model at a time:

    cold    POST /warm, polled: stage_s, load_s, warm_clip_s as the pod reports them, and the wall
    first   a job at the model's default canvas, fewest frames: wall and the job's own timings
    second  the same job again (the resident engine's steady time)
    again   with --slots: after the next model, warm this one once more. With
            STUDIO_ENGINE_SLOTS=1 (the default) the engine was evicted and this is a reload;
            with 2 it should be ~0 s. Run the script once per setting to decide the default.

    python3 scripts/runpod/pod.py up && python3 scripts/runpod/pod.py wait
    python3 scripts/runpod/measure.py --name runpod-6000s-load-times h3-plug4 h3-turbo4 ltx25-rs longlive2-rs
    python3 scripts/runpod/measure.py --plan h3-plug4        # the requests, nothing sent
    python3 scripts/runpod/measure.py --ref fox.png fasth3-omni-8step   # a ref2v model's reference

A model whose first task takes references (`ref2v`) needs `--ref IMAGE`: every job of it
carries that picture inline (b64, at most 6 MiB); the record keeps no copy of it.

The record is `docs/runs/<date>-<name>/` (README.md with the table, records/<model>.json). It
holds no prompt beyond the fixed test prompt, no token and no URL.
"""

import argparse
import base64
import json
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(Path(__file__).resolve().parent))

PROMPT = "a red fox trots through fresh snow in a birch forest at dawn"
SEED = 7


def catalog() -> dict:
    return json.loads((ROOT / "catalog" / "catalog.json").read_text())


REF_TASKS = ("ref2v",)


def smallest_job(model: dict, ref: dict | None = None) -> dict:
    """The model's first task at its default canvas and fewest frames; `ref` (`{b64, mime}`) is the
    reference picture of a task that takes one."""
    w, h = model.get("default_size") or (model.get("sizes") or [[832, 480]])[0]
    fr = model.get("frames") or {}
    frames = fr.get("min") or fr.get("default") or 81
    size = {"width": w, "height": h}
    task = "t2v" if "t2v" in model.get("tasks", ["t2v"]) else model["tasks"][0]
    job = {"op": "generate", "engine": model["engine"], "model": model["id"], "task": task, "prompt": PROMPT,
           "width": size["width"], "height": size["height"], "frames": frames, "seed": SEED}
    if task in REF_TASKS:
        if not ref:
            raise ValueError(f"{model['id']}'s task {task} needs a reference picture: pass --ref IMAGE")
        job["inputs"] = {"references": [ref]}
    return job


def plan(models: list[dict], slots: bool, ref: dict | None = None) -> list[dict]:
    steps = []
    for i, m in enumerate(models):
        steps.append({"step": "cold", "model": m["id"], "request": ["POST", "/warm", {"model": m["id"]}]})
        steps.append({"step": "first", "model": m["id"], "request": ["POST", "/jobs", {"input": smallest_job(m, ref)}]})
        steps.append({"step": "second", "model": m["id"], "request": ["POST", "/jobs", {"input": smallest_job(m, ref)}]})
        if slots and i > 0:
            prev = models[i - 1]["id"]
            steps.append({"step": "again", "model": prev, "request": ["POST", "/warm", {"model": prev}]})
    return steps


def table(records: list[dict]) -> str:
    """The README's table: one row per model."""
    def f(v):
        return "–" if v is None else (f"{v:.1f}" if isinstance(v, (int, float)) else str(v))
    rows = ["| model | stage s | load s | warm clip s | cold wall s | first job s | second job s | warm again s |", "|---|---|---|---|---|---|---|---|"]
    for r in records:
        c = r.get("cold") or {}
        rows.append("| " + " | ".join([r["model"], f(c.get("stage_s")), f(c.get("load_s")), f(c.get("warm_clip_s")), f(c.get("wall_s")),
                                        f((r.get("first") or {}).get("wall_s")), f((r.get("second") or {}).get("wall_s")), f((r.get("again") or {}).get("wall_s"))]) + " |")
    return "\n".join(rows) + "\n"


def readme(name: str, box: dict, records: list[dict]) -> str:
    failed = [f"- `{r['model']}` {k}: {r[k]['error']}" for r in records for k in ("cold", "first", "second", "again") if (r.get(k) or {}).get("error")]
    return (f"# {name} ({datetime.now(timezone.utc):%Y-%m-%d})\n\n"
            f"`scripts/runpod/measure.py` on one pod, one model at a time. Box: {box.get('gpu') or 'unrecorded (pass --box)'}, "
            f"image `{box.get('image') or 'unrecorded'}`, engine slots {box.get('slots') or 'unrecorded'}. "
            f"Prompt \"{PROMPT}\", seed {SEED}, each model's default canvas and fewest frames.\n\n"
            "Cold = `POST /warm` on a model the pod has not loaded (stage, load and warm clip as the pod reports them; wall from the request to `ready`). "
            "Warm again = the same warm-up after the next model ran.\n\n" + table(records)
            + ("\n## Failures\n\n" + "\n".join(failed) + "\n" if failed else ""))


def warm(pod, model: str, timeout: float) -> dict:
    t0 = time.time()
    r = pod.pod_call("POST", "/warm", {"model": model}, quiet=False) or {}
    while r.get("state") == "loading" and time.time() - t0 < timeout:
        time.sleep(2)
        r = pod.pod_call("GET", f"/warm/{model}", timeout=30) or {"state": "loading"}
    out = {k: r.get(k) for k in ("state", "stage_s", "load_s", "warm_clip_s", "weights_only")}
    out["wall_s"] = round(time.time() - t0, 1)
    if r.get("state") != "ready":
        out["error"] = str(r.get("error") or f"not ready after {timeout:.0f} s")[:300]
    return out


def job(pod, inp: dict) -> dict:
    t0 = time.time()
    r = pod.poll(pod.submit(inp))
    o = r.get("output") or {}
    out = {"status": r.get("status"), "wall_s": round(time.time() - t0, 1), "timings": o.get("timings"), "execution_ms": r.get("executionTime")}
    if r.get("status") != "COMPLETED":
        out["error"] = str(r.get("error") or o.get("error") or r.get("status"))[:300]
    return out


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("models", nargs="+")
    ap.add_argument("--name", default="pod-load-times")
    ap.add_argument("--slots", action="store_true", help="warm each model again after the next one")
    ap.add_argument("--plan", action="store_true", help="print the requests and send nothing")
    ap.add_argument("--box", default="", help="card, driver and power limit as nvidia-smi on the pod prints them (the pod's API does not report them)")
    ap.add_argument("--warm-timeout", type=float, default=1800)
    ap.add_argument("--ref", type=Path, help="reference picture (PNG / JPEG, at most 6 MiB) for ref2v models")
    a = ap.parse_args()
    by_id = {m["id"]: m for m in catalog()["models"]}
    unknown = [m for m in a.models if m not in by_id]
    if unknown:
        sys.exit(f"not in the catalog: {', '.join(unknown)}")
    models = [by_id[m] for m in a.models]
    ref = None
    if a.ref:
        raw = a.ref.read_bytes()
        if len(raw) > 6 << 20:
            sys.exit(f"{a.ref}: {len(raw)} bytes, over the 6 MiB inline limit")
        mime = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp"}.get(a.ref.suffix.lower())
        if not mime:
            sys.exit(f"{a.ref}: not a PNG, JPEG or WebP")
        ref = {"b64": base64.b64encode(raw).decode(), "mime": mime}
    try:
        steps = plan(models, a.slots, ref)
    except ValueError as e:
        sys.exit(str(e))
    if a.plan:
        print(json.dumps(steps, indent=1))
        return
    import pod
    health = pod.pod_call("GET", "/health") or {}
    box = {"gpu": a.box, "image": health.get("image"), "slots": health.get("engine_slots")}
    out = ROOT / "docs" / "runs" / f"{datetime.now(timezone.utc):%Y-%m-%d}-{a.name}"
    (out / "records").mkdir(parents=True, exist_ok=True)
    records: dict[str, dict] = {}
    for step in steps:
        m, kind = step["model"], step["step"]
        print(f"{kind} {m}", file=sys.stderr)
        rec = records.setdefault(m, {"model": m})
        rec[kind] = warm(pod, m, a.warm_timeout) if kind in ("cold", "again") else job(pod, step["request"][2]["input"])
        (out / "records" / f"{m}.json").write_text(json.dumps(rec, indent=1) + "\n")
        (out / "README.md").write_text(readme(a.name, box, list(records.values())))
    print(out)


if __name__ == "__main__":
    main()
