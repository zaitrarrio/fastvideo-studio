#!/usr/bin/env python3
"""Compute and store the AdaLN tables of the H3 recipes that have no tables file.

Warming such a model on a pod makes its `h3 serve` compute the recipe's tables and keep them in
its `--tables-cache` file; the worker then publishes that file to the job bucket
(`cache/h3-tables/<image tag>/`, docs/pod-mode.md "Third round"), where every later pod of the
same image fetches it. So "compute and store" is: warm each model once on a pod of the image the
Studio's pods run. This drives the pod `pod.py up` started and records, per model, the pod's
stage / load times and what the engine said about its tables (`GET /logs/h3`).

    python3 scripts/runpod/tables.py --out DIR [MODEL…]      # default: every H3 model without `recipe.tables`
    python3 scripts/runpod/tables.py --out DIR --expect cache h3-turbo4   # a second pod: must not compute

Exit 1 when a model does not get ready, or (with --expect) the engine did otherwise.
"""

import argparse
import json
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(Path(__file__).resolve().parent))


def models_without_tables() -> list[str]:
    c = json.loads((ROOT / "catalog" / "catalog.json").read_text())
    return [m["id"] for m in c["models"] if m["engine"] == "h3" and "tables" not in m.get("recipe", {}) and not m.get("cli_only") and not m.get("hidden")]


def verdict(lines: list[str]) -> str:
    """computed: the engine wrote its cache file on this start; cache: it did not have to."""
    said = [ln for ln in lines if "AdaLN tables" in ln]
    if any("kept in" in ln for ln in said):
        return "computed"
    if any("not kept" in ln for ln in said):
        return "computed, not kept"
    return "cache"


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("models", nargs="*")
    ap.add_argument("--out", required=True)
    ap.add_argument("--expect", choices=["computed", "cache"])
    ap.add_argument("--warm-timeout", type=float, default=2400)
    a = ap.parse_args()
    import measure
    import pod
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    health = pod.pod_call("GET", "/health") or {}
    (out / "health.json").write_text(json.dumps({k: health.get(k) for k in ("image", "engine_slots", "provider")}, indent=1) + "\n")
    bad = 0
    rows = []
    for m in a.models or models_without_tables():
        print(f"warm {m}", file=sys.stderr)
        rec = {"model": m, "warm": measure.warm(pod, m, a.warm_timeout)}
        try:
            log = pod.pod_call("GET", "/logs/h3?n=400", timeout=30) or {}
            lines = [str(x) for x in log.get("lines", [])]
            rec["tables"] = verdict(lines)
            rec["engine_lines"] = [ln[-300:] for ln in lines if "AdaLN" in ln or "tables" in ln.lower()][-8:]
        except Exception as e:  # noqa: BLE001
            rec["tables"] = "unknown"
            rec["log_error"] = str(e)[:200]
        ok = rec["warm"].get("state") == "ready" and (not a.expect or rec["tables"] == a.expect)
        bad += 0 if ok else 1
        rows.append(rec)
        (out / f"{m}.json").write_text(json.dumps(rec, indent=1) + "\n")
        print(json.dumps(rec), file=sys.stderr)
        time.sleep(3)  # the worker publishes right after the engine is ready
    print("| model | state | stage s | load s | warm clip s | wall s | tables |\n|---|---|---|---|---|---|---|")
    for r in rows:
        w = r["warm"]
        print(f"| {r['model']} | {w.get('state')} | {w.get('stage_s')} | {w.get('load_s')} | {w.get('warm_clip_s')} | {w.get('wall_s')} | {r['tables']} |")
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
