//! longlive-rs and ltx-rs: one `longlive long` / `ltx generate` per job (the
//! recipe, `--weights` / `--attn8`, is fixed when the model loads, so every
//! job loads its own).

use super::common::run_cli;
use super::{random_seed, Ctx, RunResult};
use crate::catalog::Job;
use crate::errors::{JobError, JobResult};
use crate::flags;
use crate::frames as fr;
use std::path::Path;

pub const LONGLIVE: &str = "longlive";
pub const LTX: &str = "ltx";

pub fn run_longlive(ctx: &Ctx, job: &Job) -> JobResult<RunResult> {
    let seed = job.seed.unwrap_or_else(random_seed);
    let out = ctx.job_dir.join("out.y4m");
    let shown =
        flags::longlive_long_argv(job, ctx.settings, ctx.knobs, Path::new("out.y4m"), seed)?;
    let argv = flags::longlive_long_argv(job, ctx.settings, ctx.knobs, &out, seed)?;
    let mut res = run_one(ctx, job, LONGLIVE, &argv, &shown, &out, seed)?;
    res.audio_wav = None;
    Ok(res)
}

pub fn run_ltx(ctx: &Ctx, job: &Job) -> JobResult<RunResult> {
    let seed = job.seed.unwrap_or_else(random_seed);
    // `ltx generate --out X` writes X.y4m (and X.wav with audio).
    let stem = ctx.job_dir.join("out");
    let shown = flags::ltx_generate_argv(job, ctx.settings, ctx.knobs, Path::new("out"), seed)?;
    let argv = flags::ltx_generate_argv(job, ctx.settings, ctx.knobs, &stem, seed)?;
    let mut res = run_one(
        ctx,
        job,
        LTX,
        &argv,
        &shown,
        &ctx.job_dir.join("out.y4m"),
        seed,
    )?;
    let wav = ctx.job_dir.join("out.wav");
    if job.model.audio && wav.is_file() {
        res.audio_wav = Some(wav);
    }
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
    ctx.report
        .detail_force("loading", &format!("{engine} (per-job CLI)"));
    let (_, t) = run_cli(
        argv,
        &ctx.env_of(engine),
        ctx.report,
        &ctx.log,
        7200.0,
        Some(&ctx.job_dir),
    )?;
    if !out.is_file() {
        return Err(JobError::engine(
            format!("{engine} wrote no {}", out.display()),
            vec![],
        ));
    }
    let info = fr::read_y4m_info(out).map_err(|e| anyhow::anyhow!("ValueError: {e}"))?;
    let mut res = RunResult::new(
        seed,
        info.width as i64,
        info.height as i64,
        info.frames as i64,
        job.fps_for(),
    );
    res.video_y4m = Some(out.to_path_buf());
    res.timings = t;
    res.command = flags::command_line(shown);
    Ok(res)
}
