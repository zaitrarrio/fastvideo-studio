//! longlive-rs and ltx-rs. longlive-rs is one `longlive long` per job (the recipe, `--weights` /
//! `--attn8`, is fixed when the model loads, so every job loads its own). ltx-rs is the same
//! with an `ltx` that has no `serve`; with one (`EngineSettings::ltx_serve`) the model stays
//! loaded in an `ltx serve` sidecar between the jobs of a recipe.

use super::common::run_cli;
use super::{random_seed, Ctx, RunResult};
use crate::catalog::Job;
use crate::errors::{JobError, JobResult};
use crate::flags;
use crate::frames as fr;
use crate::httpc;
use crate::sidecar::{http_info_probe, Sidecar, TAIL};
use serde_json::Value;
use std::path::Path;

pub const LONGLIVE: &str = "longlive";
pub const LTX: &str = "ltx";

pub fn run_longlive(ctx: &Ctx, job: &Job) -> JobResult<RunResult> {
    let seed = job.seed.unwrap_or_else(random_seed);
    let out = ctx.job_dir.join("out.y4m");
    let shown = flags::longlive_long_argv(job, ctx.settings, ctx.knobs, Path::new("out.y4m"), seed)?;
    let argv = flags::longlive_long_argv(job, ctx.settings, ctx.knobs, &out, seed)?;
    let mut res = run_one(ctx, job, LONGLIVE, &argv, &shown, &out, seed)?;
    res.audio_wav = None;
    Ok(res)
}

pub fn run_ltx(ctx: &Ctx, job: &Job) -> JobResult<RunResult> {
    if ctx.settings.ltx_serve {
        return run_ltx_resident(ctx, job);
    }
    let seed = job.seed.unwrap_or_else(random_seed);
    // `ltx generate --out X` writes X.y4m (and X.wav with audio).
    let stem = ctx.job_dir.join("out");
    let shown = flags::ltx_generate_argv(job, ctx.settings, ctx.knobs, Path::new("out"), seed)?;
    let argv = flags::ltx_generate_argv(job, ctx.settings, ctx.knobs, &stem, seed)?;
    let mut res = run_one(ctx, job, LTX, &argv, &shown, &ctx.job_dir.join("out.y4m"), seed)?;
    let wav = ctx.job_dir.join("out.wav");
    if job.model.audio && wav.is_file() {
        res.audio_wav = Some(wav);
    }
    Ok(res)
}

/// The address `ltx serve` listens on.
pub fn ltx_base(port: u16) -> String {
    format!("http://127.0.0.1:{port}")
}

/// The `ltx serve` process for this job's recipe: `(key, make)` for `SidecarManager::ensure`.
/// Its `--out-dir` is the jobs directory, so each job's clip lands in its own job directory.
pub fn ltx_sidecar(
    job: &Job,
    settings: &flags::EngineSettings,
    knobs: &indexmap::IndexMap<String, crate::catalog::Knob>,
    port: u16,
    jobs_dir: &Path,
    env: std::collections::HashMap<String, String>,
) -> JobResult<(String, impl Fn() -> Sidecar)> {
    let key = flags::ltx_serve_key(job, settings, knobs)?;
    let argv = flags::ltx_serve_argv(job, settings, knobs, port, jobs_dir)?;
    let k = key.clone();
    Ok((key, move || {
        Sidecar::new(
            LTX,
            &k,
            argv.clone(),
            env.clone(),
            http_info_probe(&format!("{}/api/info", ltx_base(port))),
        )
    }))
}

/// One clip from the resident `ltx serve` (ltx-rs `serve.rs`): the model is loaded by the first
/// job of a recipe (or its warm-up) and stays loaded; `ltx generate` loaded it for every job
/// (410-447 s per job on a pod, 2026-12-12).
fn run_ltx_resident(ctx: &Ctx, job: &Job) -> JobResult<RunResult> {
    let seed = job.seed.unwrap_or_else(random_seed);
    let port = ctx.port(LTX);
    let (Some(jobs_dir), Some(name)) = (ctx.job_dir.parent(), ctx.job_dir.file_name()) else {
        return Err(JobError::engine(format!("no jobs directory above {}", ctx.job_dir.display()), vec![]));
    };
    let (key, make) = ltx_sidecar(job, ctx.settings, ctx.knobs, port, jobs_dir, ctx.env_of(LTX))?;
    let loading = |_: &str, t: f64| ctx.report.detail("loading", &format!("{t:.0} s"));
    ctx.report.detail_force("loading", "ltx serve");
    let (sc, load_s) = ctx.sidecars.ensure(LTX, &key, &make, job.model.vram_gib, Some(&loading))?;
    std::fs::create_dir_all(&ctx.job_dir)?;
    let rel = format!("{}/out", name.to_string_lossy());
    let body = flags::ltx_request(job, seed, &rel);
    ctx.report.force("denoising");
    let t0 = crate::now_s();
    let answer = match httpc::post_json(&format!("{}/api/generate", ltx_base(port)), &body, 7200.0) {
        Ok(v) => v.unwrap_or(Value::Null),
        Err(httpc::Error::Status(e)) => {
            // The clip failed and the server answered: its reason, and its log's last lines.
            let why = e.json().and_then(|j| j.get("error").map(crate::py::py_str)).unwrap_or(e.body.clone());
            return Err(JobError::engine(format!("ltx serve: {why}"), sc.tail(TAIL)));
        }
        Err(e) => {
            // No answer: the process died under the job (out of memory, a GPU fault).
            let code = sc.exit_code().map(|c| format!(" (exit {c})")).unwrap_or_default();
            return Err(JobError::engine(format!("ltx serve gave no answer{code}: {e}"), sc.tail(TAIL)));
        }
    };
    let out = ctx.job_dir.join("out.y4m");
    if !out.is_file() {
        return Err(JobError::engine(format!("ltx serve wrote no {}", out.display()), sc.tail(TAIL)));
    }
    let info = fr::read_y4m_info(&out).map_err(|e| anyhow::anyhow!("ValueError: {e}"))?;
    let mut res = RunResult::new(seed, info.width as i64, info.height as i64, info.frames as i64, job.fps_for());
    res.video_y4m = Some(out);
    let wav = ctx.job_dir.join("out.wav");
    if job.model.audio && wav.is_file() {
        res.audio_wav = Some(wav);
    }
    let secs = |k: &str| answer.get("seconds").and_then(|s| s.get(k)).and_then(Value::as_f64).unwrap_or(0.0);
    res.timings.load_s = load_s;
    res.timings.encode_s = secs("prompt");
    res.timings.denoise_s = secs("denoise");
    res.timings.decode_s = secs("decode") + secs("audio");
    res.timings.total_s = crate::now_s() - t0;
    let shown = flags::ltx_generate_argv(job, ctx.settings, ctx.knobs, Path::new("out"), seed)?;
    res.command = flags::command_line(&shown);
    Ok(res)
}

fn run_one(
    ctx: &Ctx,
    job: &Job,
    engine: &str,
    argv: &[String],
    shown: &[String],
    out: &Path,
    seed: i64,
) -> JobResult<RunResult> {
    ctx.sidecars.stop_all();
    ctx.report.detail_force("loading", &format!("{engine} (per-job CLI)"));
    let (_, t) = run_cli(argv, &ctx.env_of(engine), ctx.report, &ctx.log, 7200.0, Some(&ctx.job_dir))?;
    if !out.is_file() {
        return Err(JobError::engine(format!("{engine} wrote no {}", out.display()), vec![]));
    }
    let info = fr::read_y4m_info(out).map_err(|e| anyhow::anyhow!("ValueError: {e}"))?;
    let mut res = RunResult::new(seed, info.width as i64, info.height as i64, info.frames as i64, job.fps_for());
    res.video_y4m = Some(out.to_path_buf());
    res.timings = t;
    res.command = flags::command_line(shown);
    Ok(res)
}
