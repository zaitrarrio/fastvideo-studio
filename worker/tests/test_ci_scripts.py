"""scripts/ci/resolve-pod-image.sh with `gh`, `git`, `docker` and `sleep` replaced by stubs."""

import os
import stat
import subprocess
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[2]
SCRIPT = REPO / "scripts" / "ci" / "resolve-pod-image.sh"
SHA = "0123456789abcdef0123456789abcdef01234567"
IMG = "ghcr.io/zaitrarrio/fastvideo-studio-worker"


def stub(path: Path, body: str) -> None:
    path.write_text("#!/usr/bin/env bash\n" + body)
    path.chmod(path.stat().st_mode | stat.S_IEXEC)


@pytest.fixture
def run(tmp_path):
    bindir = tmp_path / "bin"
    bindir.mkdir()
    state = tmp_path / "state"
    state.mkdir()

    def go(*, diff="studio/worker.js\n", runs=("completed success",), main_head="f" * 40, registry_has=True, env=None):
        (state / "diff").write_text(diff)
        (state / "runs").write_text("\n".join(runs) + "\n")
        (state / "calls").write_text("")
        stub(bindir / "git", 'if [ "$1" = rev-parse ]; then exit 0; fi\nif [ "$1" = diff ]; then cat "%s/diff"; exit 0; fi\nexit 1\n' % state)
        # `gh run list --commit …` pops the next line of `runs`; `--branch main` answers the newest head sha.
        stub(bindir / "gh", '''
echo "$@" >> "%(s)s/calls"
case "$*" in
  *--commit*) n=$(cat "%(s)s/n" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "%(s)s/n"
              line=$(sed -n "${n}p" "%(s)s/runs"); [ -n "$line" ] || line=$(tail -n1 "%(s)s/runs"); echo "$line" ;;
  *--branch*) echo "%(h)s" ;;
esac
''' % {"s": state, "h": main_head})
        (state / "n").write_text("0")
        stub(bindir / "docker", 'echo "$@" >> "%s/calls"; exit %d\n' % (state, 0 if registry_has else 1))
        stub(bindir / "sleep", "exit 0\n")
        e = {"PATH": f"{bindir}:{os.environ['PATH']}", "GITHUB_SHA": SHA, "GITHUB_REPOSITORY": "o/r", "EVENT_NAME": "push",
             "WAIT_MAX_S": "100", "WAIT_STEP_S": "20", "GITHUB_OUTPUT": str(tmp_path / "out")}
        e.update(env or {})
        r = subprocess.run(["bash", str(SCRIPT)], env=e, capture_output=True, text=True)
        out = (tmp_path / "out").read_text() if (tmp_path / "out").exists() else ""
        return r, out

    return go


def test_a_given_tag_or_reference_is_used_as_it_is(run):
    r, out = run(env={"IMAGE_TAG": "sha-abc1234"})
    assert r.returncode == 0 and r.stdout.strip() == f"{IMG}:sha-abc1234" and out.strip() == f"ref={IMG}:sha-abc1234"
    r, _ = run(env={"IMAGE_TAG": "ghcr.io/x/y:z"})
    assert r.stdout.strip() == "ghcr.io/x/y:z"


def test_a_studio_only_commit_takes_the_newest_image_built_from_main(run):
    r, out = run(diff="studio/worker.js\nstudio/web/js/app.js\n", main_head="a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2")
    assert r.returncode == 0, r.stderr
    assert r.stdout.strip() == f"{IMG}:sha-a1b2c3d"


@pytest.mark.parametrize("changed", ["worker-rs/src/serve.rs", "worker/fvstudio/worker.py", "catalog/catalog.json", ".github/workflows/worker-image.yml"])
def test_a_commit_that_changes_the_image_waits_for_its_own_build(run, changed):
    r, out = run(diff=f"studio/worker.js\n{changed}\n", runs=("in_progress ", "queued ", "completed success"))
    assert r.returncode == 0, r.stderr
    assert r.stdout.strip() == f"{IMG}:sha-{SHA[:7]}"
    assert "waiting for its worker-image.yml run" in r.stderr


def test_a_failed_image_build_fails_the_deploy(run):
    r, _ = run(diff="worker-rs/src/serve.rs\n", runs=("in_progress ", "completed failure"))
    assert r.returncode == 1 and "ended as: completed failure" in r.stderr


def test_no_build_to_wait_for_times_out(run):
    r, _ = run(diff="worker-rs/src/serve.rs\n", runs=("in_progress ",))
    assert r.returncode == 1 and "no finished worker-image.yml run" in r.stderr


def test_an_image_missing_from_the_registry_fails(run):
    r, _ = run(env={"IMAGE_TAG": "sha-abc1234"}, registry_has=False)
    assert r.returncode == 1 and "is not in the registry" in r.stderr
