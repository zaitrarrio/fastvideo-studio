//! A story stream's engine (docs/story-streams.md): the Studio's counterpart of
//! unreel-cloudflare's `StreamEngine`, with all I/O injected.
//!
//! One loop per stream, run by a thread on the pod (`serve.rs`):
//!
//! 1. **poll** the renders in flight; a finished clip is `ready` for the page;
//! 2. **submit** the next planned segment. With `last_frame` continuity a clip is
//!    conditioned on the last frame of the one before, so only one is in flight
//!    and a segment after a `cut` (or after a failed one) is rendered from text;
//! 3. **expand** the next segment while the last ones render: the queued
//!    directions merge into one ([`crate::steer`]), the showrunner
//!    ([`crate::director`]) writes the prompt, and a failed LLM call falls back to
//!    the direction's text, so a stream never waits on the LLM.
//!
//! The stream pauses while `buffer_segments` finished clips are unwatched (the
//! page acknowledges what it has played), so an idle tab does not spend the GPU,
//! and ends at `max_segments`.

use crate::director::{
    Chat, Direction, Expanded, Expansion, Showrunner, ShowrunnerConfig, Ticket, World,
};
use crate::steer::{self, Channel, Merged, Queued};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::sync::Arc;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Continuity {
    /// Every segment is text to video: identity rides on the descriptors only.
    None,
    /// First-frame to video on the last frame of the segment before.
    LastFrame,
    /// The render backend keeps its own state per stream (fv-serve's segment session: a causal
    /// rollout's KV cache, or a clip model's anchor): segments need not wait for each other, a
    /// direction asks for a `recache` and a cut for a `reset`.
    Native,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OnEnd {
    Stop,
    Loop,
    /// Go on as a director stream, one natural beat at a time.
    Continue,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScriptBeat {
    pub text: String,
    /// `false`: the text is the prompt as it is.
    #[serde(default = "yes")]
    pub upsample: bool,
}

fn yes() -> bool {
    true
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct StoryConfig {
    pub model: String,
    pub continuity: Continuity,
    pub segment_seconds: f64,
    /// Segments planned or rendering ahead of the last finished one (1..=4).
    pub lookahead: usize,
    /// Finished, unwatched clips before the stream pauses (1..=8).
    pub buffer_segments: usize,
    pub max_segments: usize,
    pub script: Option<(Vec<ScriptBeat>, OnEnd)>,
    /// `false`: prompts go to the model as they are.
    pub upsample: bool,
    pub resolution: Option<String>,
    pub aspect: Option<String>,
    pub seed: Option<u64>,
}

impl StoryConfig {
    pub fn new(model: &str) -> StoryConfig {
        StoryConfig {
            model: model.into(),
            continuity: Continuity::LastFrame,
            segment_seconds: 5.0,
            lookahead: 2,
            buffer_segments: 2,
            max_segments: 60,
            script: None,
            upsample: true,
            resolution: None,
            aspect: None,
            seed: None,
        }
    }

    /// The limits of the public schema.
    pub fn validate(&self) -> Result<(), String> {
        let bad = |what: &str| Err(format!("generation.{what} is out of range"));
        if !(1..=4).contains(&self.lookahead) {
            return bad("lookahead (1 to 4)");
        }
        if !(1..=8).contains(&self.buffer_segments) {
            return bad("bufferSegments (1 to 8)");
        }
        if !(1..=500).contains(&self.max_segments) {
            return bad("maxSegments (1 to 500)");
        }
        if !(2.0..=15.0).contains(&self.segment_seconds) {
            return bad("segmentSeconds (2 to 15)");
        }
        if let Some((beats, _)) = &self.script {
            if beats.is_empty()
                || beats.len() > 200
                || beats
                    .iter()
                    .any(|b| b.text.trim().is_empty() || b.text.chars().count() > 4000)
            {
                return Err("script: 1 to 200 beats of 1 to 4000 characters".into());
            }
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SegStatus {
    Planned,
    Submitted,
    Running,
    Succeeded,
    Failed,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct StorySegment {
    pub index: usize,
    pub direction_id: Option<String>,
    pub source_ids: Vec<String>,
    pub summary: String,
    pub prompt: String,
    /// `llm`, `fallback`, `script` or `raw`.
    pub expanded_by: String,
    pub expand_error: Option<String>,
    pub cut: bool,
    pub status: SegStatus,
    pub render_id: Option<String>,
    pub video_url: Option<String>,
    pub duration_sec: Option<f64>,
    pub error: Option<String>,
    pub planned_at_ms: u64,
    pub submitted_at_ms: Option<u64>,
    pub done_at_ms: Option<u64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Running,
    /// `buffer_segments` finished clips are waiting to be watched.
    Paused,
    Stopped,
    /// The script ended, or `max_segments` was reached, and everything finished.
    Ended,
}

#[derive(Clone, Debug, Serialize)]
pub struct Event {
    pub seq: u64,
    pub at_ms: u64,
    #[serde(rename = "type")]
    pub kind: String,
    pub data: Value,
}

const MAX_EVENTS: usize = 500;
const MAX_QUEUE: usize = 100;

// ---- the renderer seam ----------------------------------------------------------

pub struct RenderRequest<'a> {
    pub index: usize,
    pub prompt: &'a str,
    /// Render from text: the first segment, a cut, or (last-frame chaining) one whose predecessor failed.
    pub reset: bool,
    /// A direction landed in this segment: a native backend recomputes its cache under the new text.
    pub recache: bool,
    pub seconds: f64,
}

#[derive(Clone, Debug, PartialEq)]
pub enum RenderState {
    Queued,
    Running,
    Done {
        video_url: String,
        duration_sec: Option<f64>,
    },
    Failed(String),
}

pub trait Renderer {
    /// Start a render; its id.
    fn submit(&mut self, r: &RenderRequest) -> Result<String, String>;
    fn poll(&mut self, id: &str) -> RenderState;
}

// ---- the story ---------------------------------------------------------------------

pub struct Story {
    pub id: String,
    pub title: Option<String>,
    /// The code a crowd channel joins with (`JOIN K7QX2M`); set by the pod.
    pub code: String,
    pub cfg: StoryConfig,
    pub runner: Showrunner,
    pub queue: Vec<Queued>,
    pub segments: Vec<StorySegment>,
    pub state: State,
    pub watched: usize,
    pub started_ms: u64,
    pub touched_ms: u64,
    events: VecDeque<Event>,
    seq: u64,
    next_direction: u64,
    script_pos: usize,
    blocklist: Vec<String>,
    paused_noted: bool,
    /// Segments planned by the story this one resumes: the ledger's numbering goes on from here.
    pub index_offset: usize,
    pub resumed_from: Option<String>,
    /// The last event sequence a snapshot was written for.
    pub saved_seq: u64,
}

/// A segment to submit (the renderer is called without the story's lock).
#[derive(Clone, Debug)]
pub struct SubmitJob {
    pub pos: usize,
    pub index: usize,
    pub prompt: String,
    pub reset: bool,
    pub recache: bool,
    pub reanchor: bool,
    pub seconds: f64,
}

/// Everything the engine needs to ask the LLM without holding its lock.
pub struct Expand {
    pub ticket: Ticket,
    pub merged: Option<Merged>,
    /// A script beat taken as it is: no LLM call.
    pub raw: Option<String>,
}

impl Story {
    pub fn new(
        id: &str,
        title: Option<String>,
        cfg: StoryConfig,
        world: World,
        sr: ShowrunnerConfig,
        blocklist: Vec<String>,
        now_ms: u64,
    ) -> Story {
        let mut s = Story {
            id: id.into(),
            title,
            code: String::new(),
            cfg,
            runner: Showrunner::new(world, sr),
            queue: Vec::new(),
            segments: Vec::new(),
            state: State::Running,
            watched: 0,
            started_ms: now_ms,
            touched_ms: now_ms,
            events: VecDeque::new(),
            seq: 0,
            next_direction: 0,
            script_pos: 0,
            blocklist,
            paused_noted: false,
            index_offset: 0,
            resumed_from: None,
            saved_seq: 0,
        };
        s.emit(now_ms, "stream.started", json!({"model": s.cfg.model, "continuity": s.cfg.continuity,
            "lookahead": s.cfg.lookahead, "mode": if s.cfg.script.is_some() {"script"} else {"director"}}));
        s
    }

    fn emit(&mut self, at_ms: u64, kind: &str, data: Value) {
        self.seq += 1;
        self.events.push_back(Event {
            seq: self.seq,
            at_ms,
            kind: kind.into(),
            data,
        });
        while self.events.len() > MAX_EVENTS {
            self.events.pop_front();
        }
    }

    pub fn events_since(&self, since: u64) -> Vec<Event> {
        self.events
            .iter()
            .filter(|e| e.seq > since)
            .cloned()
            .collect()
    }

    pub fn last_seq(&self) -> u64 {
        self.seq
    }

    /// The premise was over the LLM's budget: the series bible replaces it from now on.
    pub fn set_digest(
        &mut self,
        text: String,
        report: &crate::director::DigestReport,
        now_ms: u64,
    ) {
        self.runner.digest = Some(text);
        self.emit(
            now_ms,
            "world.digested",
            json!({"charsIn": report.chars_in, "charsOut": report.chars_out, "calls": report.calls,
            "latencyMs": report.latency_ms, "fallback": report.fallback, "error": report.error}),
        );
    }

    pub fn touch(&mut self, now_ms: u64) {
        self.touched_ms = now_ms;
    }

    /// A direction from a channel: moderated, queued, folded into a coming segment.
    pub fn steer(
        &mut self,
        text: &str,
        channel: Channel,
        sender: Option<String>,
        now_ms: u64,
    ) -> Result<String, String> {
        self.touched_ms = now_ms;
        if matches!(self.state, State::Stopped | State::Ended) {
            return Err("the stream has ended".into());
        }
        if self.cfg.script.is_some() {
            return Err("this stream plays a script: its beats are the directions".into());
        }
        let clean = match steer::moderate(text, &self.blocklist) {
            Ok(t) => t,
            Err(why) => {
                self.emit(
                    now_ms,
                    "direction.rejected",
                    json!({"channel": channel, "reason": why}),
                );
                return Err(why);
            }
        };
        if self.queue.len() >= MAX_QUEUE {
            return Err("too many directions are waiting".into());
        }
        self.next_direction += 1;
        let id = format!("d{}", self.next_direction);
        self.queue.push(Queued {
            id: id.clone(),
            text: clean,
            channel,
            sender,
            received_ms: now_ms,
        });
        self.emit(
            now_ms,
            "direction.queued",
            json!({"directionId": id, "channel": channel, "queued": self.queue.len()}),
        );
        Ok(id)
    }

    /// The page has played this many segments (a count, never lowered).
    pub fn ack(&mut self, watched: usize, now_ms: u64) {
        self.touched_ms = now_ms;
        if watched > self.watched {
            self.watched = watched.min(self.segments.len());
            if self.state == State::Paused {
                self.state = State::Running;
                self.paused_noted = false;
                self.emit(now_ms, "stream.resumed", json!({"watched": self.watched}));
            }
        }
    }

    pub fn stop(&mut self, now_ms: u64) {
        if !matches!(self.state, State::Stopped | State::Ended) {
            self.state = State::Stopped;
            self.emit(
                now_ms,
                "stream.stopped",
                json!({"segments": self.segments.len()}),
            );
        }
    }

    fn in_flight(&self) -> usize {
        self.segments
            .iter()
            .filter(|s| matches!(s.status, SegStatus::Submitted | SegStatus::Running))
            .count()
    }

    fn pipeline_depth(&self) -> usize {
        self.segments
            .iter()
            .filter(|s| {
                matches!(
                    s.status,
                    SegStatus::Planned | SegStatus::Submitted | SegStatus::Running
                )
            })
            .count()
    }

    fn ready(&self) -> usize {
        self.segments
            .iter()
            .filter(|s| s.status == SegStatus::Succeeded)
            .count()
    }

    /// The renders to poll: (position, render id). The pod polls them without holding the story's lock.
    pub fn renders_in_flight(&self) -> Vec<(usize, String)> {
        self.segments
            .iter()
            .enumerate()
            .filter(|(_, s)| matches!(s.status, SegStatus::Submitted | SegStatus::Running))
            .filter_map(|(i, s)| s.render_id.clone().map(|id| (i, id)))
            .collect()
    }

    /// What a poll found.
    pub fn apply_poll(&mut self, pos: usize, state: RenderState, now_ms: u64) {
        let Some(seg) = self.segments.get(pos) else {
            return;
        };
        if !matches!(seg.status, SegStatus::Submitted | SegStatus::Running) {
            return;
        }
        match state {
            RenderState::Queued => {}
            RenderState::Running => self.segments[pos].status = SegStatus::Running,
            RenderState::Done {
                video_url,
                duration_sec,
            } => {
                let s = &mut self.segments[pos];
                s.status = SegStatus::Succeeded;
                s.video_url = Some(video_url.clone());
                s.duration_sec = duration_sec;
                s.done_at_ms = Some(now_ms);
                let (index, direction) = (s.index, s.direction_id.clone());
                self.emit(
                    now_ms,
                    "segment.ready",
                    json!({"segmentIndex": index, "directionId": direction, "videoUrl": video_url}),
                );
            }
            RenderState::Failed(why) => {
                let s = &mut self.segments[pos];
                s.status = SegStatus::Failed;
                s.error = Some(why.clone());
                s.done_at_ms = Some(now_ms);
                let index = s.index;
                self.emit(
                    now_ms,
                    "segment.failed",
                    json!({"segmentIndex": index, "error": why}),
                );
            }
        }
    }

    /// The next segment to submit, if its conditioning exists and a render may start. The renderer is
    /// called without the story's lock (a submit may load a model for minutes), then [`Story::apply_submit`].
    pub fn next_submit(&mut self, now_ms: u64) -> Option<SubmitJob> {
        if matches!(self.state, State::Stopped) {
            return None;
        }
        let Some(pos) = self
            .segments
            .iter()
            .position(|s| s.status == SegStatus::Planned)
        else {
            self.finish_if_done(now_ms);
            return None;
        };
        let serial = self.cfg.continuity == Continuity::LastFrame;
        let native = self.cfg.continuity == Continuity::Native;
        let limit = if serial { 1 } else { self.cfg.lookahead };
        if self.in_flight() >= limit {
            return None;
        }
        let prev_ok = pos == 0 || self.segments[pos - 1].status == SegStatus::Succeeded;
        let prev_failed = pos > 0 && self.segments[pos - 1].status == SegStatus::Failed;
        if serial && pos > 0 && !prev_ok && !prev_failed && !self.segments[pos].cut {
            return None; // the last frame of the segment before does not exist yet
        }
        // A native backend keeps its state through a failed segment; it starts afresh on a cut.
        let reset = if native {
            pos == 0 || self.segments[pos].cut
        } else {
            !serial || pos == 0 || self.segments[pos].cut || prev_failed
        };
        let seg = &mut self.segments[pos];
        // Claimed now: no other turn of the loop takes it while the renderer works.
        seg.status = SegStatus::Submitted;
        Some(SubmitJob {
            pos,
            index: seg.index,
            prompt: seg.prompt.clone(),
            reset,
            recache: native && seg.direction_id.is_some(),
            reanchor: serial && prev_failed && !seg.cut,
            seconds: self.cfg.segment_seconds,
        })
    }

    /// The renderer's answer to a [`SubmitJob`].
    pub fn apply_submit(&mut self, job: &SubmitJob, result: Result<String, String>, now_ms: u64) {
        let Some(s) = self.segments.get_mut(job.pos) else {
            return;
        };
        match result {
            Ok(id) => {
                s.status = SegStatus::Submitted;
                s.render_id = Some(id.clone());
                s.submitted_at_ms = Some(now_ms);
                if job.reanchor {
                    self.emit(
                        now_ms,
                        "continuity.reanchor",
                        json!({"segmentIndex": job.index, "why": "the segment before failed"}),
                    );
                }
                self.emit(
                    now_ms,
                    "segment.submitted",
                    json!({"segmentIndex": job.index, "renderId": id, "fromText": job.reset}),
                );
            }
            Err(why) => {
                s.status = SegStatus::Failed;
                s.error = Some(why.clone());
                s.done_at_ms = Some(now_ms);
                self.emit(
                    now_ms,
                    "segment.failed",
                    json!({"segmentIndex": job.index, "error": why}),
                );
            }
        }
    }

    /// Phases 1 and 2 in one go (tests and callers that do not share the story across threads).
    pub fn poll_and_submit(&mut self, r: &mut dyn Renderer, now_ms: u64) {
        for (pos, id) in self.renders_in_flight() {
            let st = r.poll(&id);
            self.apply_poll(pos, st, now_ms);
        }
        if let Some(job) = self.next_submit(now_ms) {
            let req = RenderRequest {
                index: job.index,
                prompt: &job.prompt,
                reset: job.reset,
                recache: job.recache,
                seconds: job.seconds,
            };
            let res = r.submit(&req);
            self.apply_submit(&job, res, now_ms);
        }
    }

    fn finish_if_done(&mut self, now_ms: u64) {
        let more_script = match &self.cfg.script {
            Some((beats, OnEnd::Stop)) => self.script_pos < beats.len(),
            Some(_) => true,
            None => true,
        };
        let capped = self.segments.len() >= self.cfg.max_segments;
        if self.state == State::Running && self.pipeline_depth() == 0 && (capped || !more_script) {
            self.state = State::Ended;
            self.emit(now_ms, "stream.ended", json!({"segments": self.segments.len(), "reason": if capped {"max_segments"} else {"script_end"}}));
        }
    }

    /// Phase 3, first half: decide whether to plan a segment, and what to ask.
    pub fn begin_expand(&mut self, now_ms: u64) -> Option<Expand> {
        if self.state == State::Stopped || self.state == State::Ended {
            return None;
        }
        let index = self.segments.len();
        if index >= self.cfg.max_segments {
            self.finish_if_done(now_ms);
            return None;
        }
        if let Some((beats, OnEnd::Stop)) = &self.cfg.script {
            if self.script_pos >= beats.len() {
                self.finish_if_done(now_ms);
                return None;
            }
        }
        let unwatched = self.ready().saturating_sub(self.watched);
        if unwatched >= self.cfg.buffer_segments {
            if self.state == State::Running {
                self.state = State::Paused;
            }
            if !self.paused_noted {
                self.paused_noted = true;
                self.emit(
                    now_ms,
                    "stream.paused",
                    json!({"unwatched": unwatched, "bufferSegments": self.cfg.buffer_segments}),
                );
            }
            return None;
        }
        if self.state == State::Paused {
            self.state = State::Running;
            self.paused_noted = false;
        }
        if self.pipeline_depth() >= self.cfg.lookahead {
            return None;
        }
        // The direction of this segment.
        let (merged, beat): (Option<Merged>, Option<ScriptBeat>) = match &self.cfg.script {
            Some((beats, on_end)) => {
                if self.script_pos >= beats.len() {
                    match on_end {
                        OnEnd::Loop => self.script_pos = 0,
                        OnEnd::Continue => {}
                        OnEnd::Stop => return None,
                    }
                }
                match beats.get(self.script_pos).cloned() {
                    Some(b) => {
                        self.script_pos += 1;
                        (
                            Some(Merged {
                                id: format!("s{}", self.script_pos),
                                text: b.text.clone(),
                                source_ids: vec![],
                                votes: 1,
                            }),
                            Some(b),
                        )
                    }
                    None => (None, None),
                }
            }
            None => {
                let m = steer::merge(&self.queue);
                if let Some(m) = &m {
                    self.queue.retain(|q| !m.source_ids.contains(&q.id));
                }
                (m, None)
            }
        };
        let direction = merged.as_ref().map(|m| Direction {
            id: m.id.clone(),
            text: m.text.clone(),
        });
        let raw = match (&beat, self.cfg.upsample) {
            (Some(b), true) if !b.upsample => Some(b.text.clone()),
            (_, false) => direction
                .as_ref()
                .map(|d| d.text.clone())
                .or(Some(self.runner.world.premise.clone())),
            _ => None,
        };
        let ticket = self.runner.begin(self.index_offset + index, direction);
        Some(Expand {
            ticket,
            merged,
            raw,
        })
    }

    /// Phase 3, second half: the LLM's answer (or its failure) becomes a planned segment.
    pub fn finish_expand(
        &mut self,
        e: Expand,
        answer: Option<Result<Expansion, String>>,
        latency_ms: u64,
        now_ms: u64,
    ) {
        let (planned, by, error): (Expanded, &str, Option<String>) = match (e.raw, answer) {
            (Some(raw), _) => {
                let style = self.runner.world.style.trim().to_string();
                let text = if style.is_empty() {
                    raw
                } else {
                    format!("{raw} {style}")
                };
                let prompt = crate::director::cut_to(&text, self.runner.cfg.max_prompt_chars);
                let mut x = self.runner.fallback(&e.ticket);
                x.record.prompt = prompt;
                (
                    x,
                    if self.cfg.script.is_some() {
                        "script"
                    } else {
                        "raw"
                    },
                    None,
                )
            }
            (None, Some(Ok(out))) => (self.runner.finish(&e.ticket, out), "llm", None),
            (None, Some(Err(why))) => (self.runner.fallback(&e.ticket), "fallback", Some(why)),
            (None, None) => (
                self.runner.fallback(&e.ticket),
                "fallback",
                Some("no answer".into()),
            ),
        };
        let index = e.ticket.index - self.index_offset;
        if let Some(m) = &e.merged {
            if self.cfg.script.is_none() {
                self.emit(now_ms, "direction.accepted", json!({"directionId": m.id, "segmentIndex": index, "votes": m.votes, "folded": m.source_ids}));
            }
        }
        if let Some(why) = &error {
            self.emit(
                now_ms,
                "segment.expansion_failed",
                json!({"segmentIndex": index, "error": why, "usedFallback": true}),
            );
        }
        for ne in &planned.new_entities {
            self.emit(
                now_ms,
                "entity.added",
                json!({"id": ne.id, "name": ne.name, "kind": ne.kind}),
            );
        }
        self.emit(
            now_ms,
            "segment.expanded",
            json!({"segmentIndex": index, "by": by, "cut": planned.cut, "latencyMs": latency_ms,
            "summary": planned.record.summary, "prompt": planned.record.prompt}),
        );
        self.segments.push(StorySegment {
            index,
            direction_id: planned.record.direction_id.clone(),
            source_ids: e.merged.map(|m| m.source_ids).unwrap_or_default(),
            summary: planned.record.summary.clone(),
            prompt: planned.record.prompt.clone(),
            expanded_by: by.into(),
            expand_error: error,
            cut: planned.cut,
            status: SegStatus::Planned,
            render_id: None,
            video_url: None,
            duration_sec: None,
            error: None,
            planned_at_ms: now_ms,
            submitted_at_ms: None,
            done_at_ms: None,
        });
    }

    /// One whole turn of the loop (tests; the pod runs the phases around the LLM call).
    pub fn tick(&mut self, r: &mut dyn Renderer, chat: &Arc<dyn Chat>, now_ms: u64) {
        self.poll_and_submit(r, now_ms);
        if let Some(e) = self.begin_expand(now_ms) {
            let answer = if e.raw.is_some() {
                None
            } else {
                Some(self.runner.ask(chat, &e.ticket))
            };
            self.finish_expand(e, answer, 0, now_ms);
        }
    }

    /// What a resumed story needs (and a history to read): saved to R2 as the stream goes on.
    pub fn snapshot(&self, now_ms: u64) -> Value {
        json!({
            "version": 1, "id": self.id, "title": self.title, "saved_ms": now_ms,
            "cfg": self.cfg, "world": self.runner.world, "entities": self.runner.registry.values(),
            "ledger": self.runner.ledger, "digest": self.runner.digest, "segments": self.segments,
            "state": self.state, "next_direction": self.next_direction, "script_pos": self.script_pos,
            "planned": self.index_offset + self.segments.len(),
        })
    }

    /// A story that goes on from a snapshot: the same world, the cast as it had grown and the ledger.
    /// The segments start afresh (from text: the last frame of the old ones is gone with the pod), so a
    /// resumed story is numbered from 0 again and its ledger from where the old one stopped.
    pub fn restore(
        snap: &Value,
        id: &str,
        sr: ShowrunnerConfig,
        blocklist: Vec<String>,
        now_ms: u64,
    ) -> Result<Story, String> {
        let bad = |what: &str| format!("the snapshot has no usable {what}");
        let world: World =
            serde_json::from_value(snap["world"].clone()).map_err(|_| bad("world"))?;
        let cfg: StoryConfig =
            serde_json::from_value(snap["cfg"].clone()).map_err(|_| bad("generation settings"))?;
        let mut s = Story::new(
            id,
            snap["title"].as_str().map(str::to_string),
            cfg,
            world,
            sr,
            blocklist,
            now_ms,
        );
        let entities: Vec<crate::director::Entity> =
            serde_json::from_value(snap["entities"].clone()).unwrap_or_default();
        for e in entities {
            s.runner.registry.set(e);
        }
        s.runner.ledger = serde_json::from_value(snap["ledger"].clone()).unwrap_or_default();
        s.runner.digest = snap["digest"].as_str().map(str::to_string);
        s.index_offset = snap["planned"].as_u64().unwrap_or(0) as usize;
        s.script_pos = snap["script_pos"].as_u64().unwrap_or(0) as usize;
        s.next_direction = snap["next_direction"].as_u64().unwrap_or(0);
        s.resumed_from = snap["id"].as_str().map(str::to_string);
        s.emit(now_ms, "stream.resumed_from", json!({"story": s.resumed_from, "ledger": s.runner.ledger.len(), "cast": s.runner.registry.len()}));
        Ok(s)
    }

    /// The stream as the API shows it.
    pub fn view(&self) -> Value {
        json!({
            "id": self.id, "title": self.title, "state": self.state, "model": self.cfg.model,
            "steering": {"code": self.code, "channels": ["api", "web", "sms", "whatsapp"]},
            "mode": if self.cfg.script.is_some() {"script"} else {"director"},
            "generation": {"continuity": self.cfg.continuity, "segmentSeconds": self.cfg.segment_seconds,
                           "lookahead": self.cfg.lookahead, "bufferSegments": self.cfg.buffer_segments,
                           "maxSegments": self.cfg.max_segments, "upsample": self.cfg.upsample,
                           "resolution": self.cfg.resolution, "aspectRatio": self.cfg.aspect, "seed": self.cfg.seed},
            "world": {"style": self.runner.world.style, "entities": self.runner.registry.values()},
            "segments": self.segments, "queued": self.queue.len(), "watched": self.watched,
            "ready": self.ready(), "lastEvent": self.seq, "startedMs": self.started_ms,
            "resumedFrom": self.resumed_from,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::director::ChatReq;
    use std::collections::HashMap;
    use std::sync::Mutex;
    use std::time::Duration;

    /// Answers every request with the same segment, echoing the direction in the action.
    struct Echo {
        calls: Mutex<Vec<String>>,
        fail: bool,
        cut_on: Option<usize>,
    }
    impl Chat for Echo {
        fn complete(&self, req: &ChatReq, _: Duration) -> Result<String, String> {
            self.calls.lock().unwrap().push(req.user.clone());
            if self.fail {
                return Err("HTTP 503".into());
            }
            let n = self.calls.lock().unwrap().len() - 1;
            let dir = req
                .user
                .split("NEW DIRECTION:\n")
                .nth(1)
                .unwrap_or("")
                .lines()
                .next()
                .unwrap_or("")
                .to_string();
            Ok(json!({"beat_summary": format!("beat {n}: {dir} step{n}a step{n}b step{n}c step{n}d step{n}e step{n}f step{n}g step{n}h step{n}i step{n}j step{n}k step{n}l"), "entity_ids": ["mara", "tower"], "new_entities": [],
                      "opening": "", "action": format!("Mara {dir} ({n}) step{n}a step{n}b step{n}c step{n}d step{n}e step{n}f step{n}g step{n}h step{n}i step{n}j step{n}k step{n}l"), "camera": "wide", "lighting": "dusk",
                      "audio": "wind", "music": "", "dialogue": [], "cut": self.cut_on == Some(n)})
            .to_string())
        }
    }

    /// Renders finish after `takes` polls; ids are `r<index>`.
    #[derive(Default)]
    struct Fake {
        submitted: Vec<(usize, bool, String)>,
        recached: Vec<usize>,
        polls: HashMap<String, usize>,
        takes: usize,
        fail: Vec<usize>,
        refuse: Vec<usize>,
    }
    impl Renderer for Fake {
        fn submit(&mut self, r: &RenderRequest) -> Result<String, String> {
            if self.refuse.contains(&r.index) {
                return Err("no capacity".into());
            }
            self.submitted
                .push((r.index, r.reset, r.prompt.to_string()));
            if r.recache {
                self.recached.push(r.index);
            }
            Ok(format!("r{}", r.index))
        }
        fn poll(&mut self, id: &str) -> RenderState {
            let n = self.polls.entry(id.into()).or_insert(0);
            *n += 1;
            let index: usize = id[1..].parse().unwrap();
            if *n <= self.takes {
                RenderState::Running
            } else if self.fail.contains(&index) {
                RenderState::Failed("boom".into())
            } else {
                RenderState::Done {
                    video_url: format!("https://r2/{id}.mp4"),
                    duration_sec: Some(5.2),
                }
            }
        }
    }

    fn world() -> World {
        World {
            premise: "A lighthouse keeper on a stormy island.".into(),
            style: "35mm film".into(),
            entities: vec![
                crate::director::Entity {
                    id: "mara".into(),
                    kind: crate::director::EntityKind::Character,
                    name: "Mara".into(),
                    descriptor: "a wiry woman in a yellow coat".into(),
                },
                crate::director::Entity {
                    id: "tower".into(),
                    kind: crate::director::EntityKind::Location,
                    name: "Lighthouse".into(),
                    descriptor: "a white lighthouse on black rocks".into(),
                },
            ],
        }
    }

    fn story(cfg: StoryConfig) -> Story {
        let sr = ShowrunnerConfig {
            hedge: false,
            ..Default::default()
        };
        Story::new("s1", None, cfg, world(), sr, vec![], 0)
    }

    fn echo() -> (Arc<Echo>, Arc<dyn Chat>) {
        let e = Arc::new(Echo {
            calls: Mutex::new(vec![]),
            fail: false,
            cut_on: None,
        });
        (e.clone(), e)
    }

    fn kinds(s: &Story) -> Vec<String> {
        s.events_since(0).into_iter().map(|e| e.kind).collect()
    }

    #[test]
    fn it_plans_the_next_segment_while_the_last_renders_and_chains_them_one_at_a_time() {
        let (_, chat) = echo();
        let mut s = story(StoryConfig::new("h3-plug4"));
        let mut r = Fake {
            takes: 2,
            ..Default::default()
        };
        for t in 1..=12 {
            s.tick(&mut r, &chat, t * 1000);
        }
        // Serial: each is submitted only after the one before succeeded, from text only first.
        let order: Vec<(usize, bool)> = r
            .submitted
            .iter()
            .map(|(i, reset, _)| (*i, *reset))
            .collect();
        assert_eq!(order[..3], [(0, true), (1, false), (2, false)], "{order:?}");
        // Lookahead 2: a segment is planned while the previous renders.
        let first_two_planned_before_first_done = s
            .events_since(0)
            .iter()
            .position(|e| e.kind == "segment.ready")
            .unwrap()
            > s.events_since(0)
                .iter()
                .position(|e| e.kind == "segment.expanded" && e.data["segmentIndex"] == 1)
                .unwrap();
        assert!(first_two_planned_before_first_done);
        // Descriptors are spliced in verbatim, never paraphrased by the LLM.
        assert!(
            r.submitted[0]
                .2
                .contains("a white lighthouse on black rocks")
                && r.submitted[0]
                    .2
                    .contains("Mara: a wiry woman in a yellow coat")
        );
        assert!(r.submitted[0].2.ends_with("35mm film"));
    }

    #[test]
    fn a_direction_lands_in_the_next_expansion_and_is_reported_accepted_then_ready() {
        let (e, chat) = echo();
        let mut s = story(StoryConfig::new("h3-plug4"));
        let mut r = Fake {
            takes: 1,
            ..Default::default()
        };
        s.tick(&mut r, &chat, 1000);
        let id = s
            .steer("runs for the lighthouse", Channel::Api, None, 1500)
            .unwrap();
        assert_eq!(id, "d1");
        for t in 2..=8 {
            s.tick(&mut r, &chat, t * 1000);
        }
        let accepted = s
            .events_since(0)
            .into_iter()
            .find(|e| e.kind == "direction.accepted")
            .unwrap();
        assert_eq!(accepted.data["directionId"], "d1");
        let seg = accepted.data["segmentIndex"].as_u64().unwrap() as usize;
        assert!(seg >= 1, "the first segment was already planned");
        assert!(e.calls.lock().unwrap()[seg].contains("NEW DIRECTION:\nruns for the lighthouse"));
        assert_eq!(s.segments[seg].direction_id.as_deref(), Some("d1"));
        assert!(s.queue.is_empty());
        // Later segments advance one natural beat.
        assert!(e
            .calls
            .lock()
            .unwrap()
            .last()
            .unwrap()
            .contains("(none, advance the story one beat)"));
    }

    #[test]
    fn it_pauses_when_the_buffer_is_unwatched_and_resumes_on_ack() {
        let (_, chat) = echo();
        let mut cfg = StoryConfig::new("h3-plug4");
        cfg.buffer_segments = 1;
        let mut s = story(cfg);
        let mut r = Fake::default();
        for t in 1..=10 {
            s.tick(&mut r, &chat, t * 1000);
        }
        assert_eq!(s.state, State::Paused);
        assert_eq!(
            kinds(&s).iter().filter(|k| *k == "stream.paused").count(),
            1,
            "said once"
        );
        let planned = s.segments.len();
        for t in 11..=14 {
            s.tick(&mut r, &chat, t * 1000);
        }
        assert_eq!(
            s.segments.len(),
            planned,
            "nothing new is planned while paused"
        );
        s.ack(1, 15_000);
        assert_eq!(s.state, State::Running);
        // A viewer who keeps up: what is ready is acknowledged each turn.
        for t in 15..=24 {
            let ready = s.ready();
            s.ack(ready, t * 1000);
            s.tick(&mut r, &chat, t * 1000);
        }
        assert!(s.segments.len() > planned);
        assert!(kinds(&s).contains(&"stream.resumed".to_string()));
    }

    #[test]
    fn a_cut_renders_from_text_and_so_does_the_segment_after_a_failure() {
        let e = Arc::new(Echo {
            calls: Mutex::new(vec![]),
            fail: false,
            cut_on: Some(1),
        });
        let chat: Arc<dyn Chat> = e;
        let mut cfg = StoryConfig::new("h3-plug4");
        cfg.buffer_segments = 8;
        let mut s = story(cfg);
        let mut r = Fake {
            fail: vec![2],
            ..Default::default()
        };
        for t in 1..=20 {
            s.tick(&mut r, &chat, t * 1000);
        }
        let resets: Vec<(usize, bool)> = r.submitted.iter().map(|(i, rs, _)| (*i, *rs)).collect();
        assert_eq!(
            resets[..4],
            [(0, true), (1, true), (2, false), (3, true)],
            "cut on 1, failure of 2 then 3 re-anchors: {resets:?}"
        );
        assert_eq!(s.segments[2].status, SegStatus::Failed);
        assert!(kinds(&s).contains(&"continuity.reanchor".to_string()));
        assert_eq!(s.segments[2].error.as_deref(), Some("boom"));
    }

    #[test]
    fn a_failing_llm_never_stalls_the_stream_the_direction_becomes_the_prompt() {
        let chat: Arc<dyn Chat> = Arc::new(Echo {
            calls: Mutex::new(vec![]),
            fail: true,
            cut_on: None,
        });
        let mut s = story(StoryConfig::new("h3-plug4"));
        s.steer("the storm breaks", Channel::Api, None, 0).unwrap();
        let mut r = Fake::default();
        for t in 1..=4 {
            s.tick(&mut r, &chat, t * 1000);
        }
        assert_eq!(s.segments[0].expanded_by, "fallback");
        assert_eq!(s.segments[0].prompt, "the storm breaks 35mm film");
        assert!(s.segments[0]
            .expand_error
            .as_deref()
            .unwrap()
            .contains("503"));
        assert!(s.segments.len() >= 2, "it went on");
        assert!(kinds(&s).contains(&"segment.expansion_failed".to_string()));
        assert!(s.runner.ledger.is_empty());
    }

    #[test]
    fn a_script_plays_in_order_raw_beats_skip_the_llm_and_the_end_stops_or_loops() {
        let (e, chat) = echo();
        let beats = vec![
            ScriptBeat {
                text: "Mara lights the lamp".into(),
                upsample: true,
            },
            ScriptBeat {
                text: "RAW PROMPT as written".into(),
                upsample: false,
            },
        ];
        let mut cfg = StoryConfig::new("h3-plug4");
        cfg.script = Some((beats.clone(), OnEnd::Stop));
        cfg.lookahead = 3;
        cfg.buffer_segments = 8;
        let mut s = story(cfg);
        let mut r = Fake::default();
        for t in 1..=20 {
            s.tick(&mut r, &chat, t * 1000);
        }
        assert_eq!(s.segments.len(), 2);
        assert_eq!(
            s.segments[0].expanded_by, "llm",
            "an upsampled beat asks the LLM, with the beat as the direction"
        );
        assert_eq!(s.segments[1].expanded_by, "script");
        assert_eq!(s.segments[0].direction_id.as_deref(), Some("s1"));
        assert_eq!(s.segments[1].prompt, "RAW PROMPT as written 35mm film");
        assert_eq!(
            e.calls.lock().unwrap().len(),
            1,
            "only the first beat asked the LLM"
        );
        assert_eq!(s.state, State::Ended);
        assert!(s.steer("x", Channel::Api, None, 0).is_err());

        let mut cfg = StoryConfig::new("h3-plug4");
        cfg.script = Some((beats, OnEnd::Loop));
        cfg.max_segments = 5;
        cfg.buffer_segments = 8;
        let mut s = story(cfg);
        let mut r = Fake::default();
        for t in 1..=40 {
            s.tick(&mut r, &chat, t * 1000);
        }
        assert_eq!(s.segments.len(), 5, "looped to the cap");
        assert_eq!(s.state, State::Ended);
        assert_eq!(s.segments[2].direction_id.as_deref(), Some("s1"));
    }

    #[test]
    fn steering_is_moderated_queued_and_refused_in_script_mode_or_after_the_end() {
        let sr = ShowrunnerConfig {
            hedge: false,
            ..Default::default()
        };
        let mut s = Story::new(
            "s",
            None,
            StoryConfig::new("m"),
            world(),
            sr,
            vec!["forbidden".into()],
            0,
        );
        assert!(s.steer("a forbidden thing", Channel::Sms, None, 1).is_err());
        assert!(s.steer("   ", Channel::Api, None, 1).is_err());
        assert!(
            kinds(&s)
                .iter()
                .filter(|k| *k == "direction.rejected")
                .count()
                == 2
        );
        assert!(s
            .steer("calm", Channel::Sms, Some("+1555".into()), 2)
            .is_ok());
        assert_eq!(s.queue.len(), 1);
        s.stop(3);
        assert_eq!(s.state, State::Stopped);
        assert!(s.steer("late", Channel::Api, None, 4).is_err());
    }

    #[test]
    fn a_native_backend_takes_segments_ahead_asks_for_a_recache_on_a_direction_and_resets_on_a_cut()
    {
        let e = Arc::new(Echo {
            calls: Mutex::new(vec![]),
            fail: false,
            cut_on: Some(2),
        });
        let chat: Arc<dyn Chat> = e;
        let mut cfg = StoryConfig::new("sfwan21-1.3b");
        cfg.continuity = Continuity::Native;
        cfg.lookahead = 3;
        cfg.buffer_segments = 8;
        let mut s = story(cfg);
        s.steer("the storm breaks", Channel::Api, None, 0).unwrap();
        let mut r = Fake {
            takes: 5,
            fail: vec![1],
            ..Default::default()
        };
        for t in 1..=5 {
            s.tick(&mut r, &chat, t * 1000);
        }
        // Not serial: three are in flight before the first has finished.
        assert!(
            r.submitted.len() >= 3 && s.ready() == 0,
            "{:?}",
            r.submitted
        );
        for t in 6..=8 {
            s.tick(&mut r, &chat, t * 1000);
        }
        let resets: Vec<(usize, bool)> = r.submitted.iter().map(|(i, rs, _)| (*i, *rs)).collect();
        assert_eq!(
            resets[..3],
            [(0, true), (1, false), (2, true)],
            "first and the cut reset: {resets:?}"
        );
        assert_eq!(r.recached, vec![0], "the direction went into segment 0");
        // A failed segment does not break a native stream: the next is not re-anchored.
        for t in 9..=30 {
            s.tick(&mut r, &chat, t * 1000);
        }
        assert_eq!(s.segments[1].status, SegStatus::Failed);
        assert!(!kinds(&s).contains(&"continuity.reanchor".to_string()));
        assert!(r
            .submitted
            .iter()
            .find(|(i, ..)| *i == 3)
            .map(|x| !x.1)
            .unwrap_or(false));
    }

    #[test]
    fn a_submit_in_progress_is_claimed_so_the_story_can_be_read_while_the_renderer_works() {
        let (_, chat) = echo();
        let mut cfg = StoryConfig::new("sfwan21-1.3b");
        cfg.continuity = Continuity::Native;
        cfg.lookahead = 3;
        let mut s = story(cfg);
        let mut r = Fake::default();
        for t in 1..=3 {
            s.tick(&mut r, &chat, t * 1000); // plans, does not need the renderer to finish
        }
        let planned = s
            .segments
            .iter()
            .filter(|x| x.status == SegStatus::Planned)
            .count();
        assert!(planned >= 1);
        // The phases: claim, (the renderer works elsewhere, the lock is free), apply.
        let job = s.next_submit(5000).expect("a segment to submit");
        assert_eq!(
            s.segments[job.pos].status,
            SegStatus::Submitted,
            "claimed: no other turn takes it"
        );
        let view = s.view();
        assert_eq!(
            view["segments"][job.pos]["status"], "submitted",
            "readable meanwhile"
        );
        let again = s.next_submit(5001);
        assert!(
            again.map(|j| j.pos != job.pos).unwrap_or(true),
            "never the same segment twice"
        );
        s.apply_submit(&job, Err("no capacity".into()), 6000);
        assert_eq!(s.segments[job.pos].status, SegStatus::Failed);
        assert_eq!(s.segments[job.pos].error.as_deref(), Some("no capacity"));
    }

    #[test]
    fn a_refused_submit_fails_that_segment_and_the_next_goes_from_text() {
        let (_, chat) = echo();
        let mut s = story(StoryConfig::new("h3-plug4"));
        let mut r = Fake {
            refuse: vec![1],
            ..Default::default()
        };
        for t in 1..=14 {
            s.tick(&mut r, &chat, t * 1000);
        }
        assert_eq!(s.segments[1].status, SegStatus::Failed);
        assert_eq!(s.segments[1].error.as_deref(), Some("no capacity"));
        let two = r.submitted.iter().find(|(i, ..)| *i == 2).unwrap();
        assert!(two.1, "segment 2 has no last frame to continue: from text");
    }

    #[test]
    fn a_digest_replaces_a_long_premise_in_every_later_message_and_is_reported() {
        let (e, chat) = echo();
        let mut w = world();
        w.premise = "word ".repeat(10_000);
        let sr = ShowrunnerConfig {
            hedge: false,
            premise_budget_chars: 2000,
            ..Default::default()
        };
        let mut s = Story::new("s", None, StoryConfig::new("h3-plug4"), w, sr, vec![], 0);
        assert!(s.runner.needs_digest());
        let rep = crate::director::DigestReport {
            chars_in: 50_000,
            chars_out: 33,
            calls: 2,
            latency_ms: 5,
            fallback: false,
            error: None,
        };
        s.set_digest("SERIES BIBLE: Mara keeps the light.".into(), &rep, 1);
        assert!(!s.runner.needs_digest());
        let mut r = Fake::default();
        s.tick(&mut r, &chat, 2000);
        assert!(e.calls.lock().unwrap()[0]
            .starts_with("WORLD BIBLE:\nSERIES BIBLE: Mara keeps the light."));
        assert!(kinds(&s).contains(&"world.digested".to_string()));
    }

    #[test]
    fn a_snapshot_resumes_the_world_the_grown_cast_and_the_ledger_but_renders_from_text() {
        let (_, chat) = echo();
        let mut s = story(StoryConfig::new("h3-plug4"));
        s.steer("a ship appears", Channel::Api, None, 0).unwrap();
        let mut r = Fake::default();
        for t in 1..=6 {
            s.tick(&mut r, &chat, t * 1000);
        }
        s.runner.registry.set(crate::director::Entity {
            id: "ship".into(),
            kind: crate::director::EntityKind::Prop,
            name: "The ship".into(),
            descriptor: "a rusted trawler".into(),
        });
        let planned = s.segments.len();
        assert!(planned >= 2 && !s.runner.ledger.is_empty());
        let snap = s.snapshot(9000);
        // It survives JSON (R2) and a new story picks up from it.
        let snap: Value = serde_json::from_str(&snap.to_string()).unwrap();
        let sr = ShowrunnerConfig {
            hedge: false,
            ..Default::default()
        };
        let mut n = Story::restore(&snap, "s2", sr, vec![], 20_000).unwrap();
        assert_eq!(n.resumed_from.as_deref(), Some("s1"));
        assert!(
            n.segments.is_empty() && n.runner.registry.has("ship") && n.runner.registry.len() == 3
        );
        assert_eq!(n.runner.ledger.len(), s.runner.ledger.len());
        assert_eq!(n.cfg.model, "h3-plug4");
        // New segments are local 0, 1, ... and the ledger's numbering goes on; the first renders from text.
        let (e, chat2) = echo();
        let mut r2 = Fake::default();
        for t in 1..=3 {
            n.tick(&mut r2, &chat2, 20_000 + t * 1000);
        }
        assert_eq!(n.segments[0].index, 0);
        assert_eq!((r2.submitted[0].0, r2.submitted[0].1), (0, true));
        let msg = e.calls.lock().unwrap()[0].clone();
        assert!(
            msg.contains("- ship (prop, \"The ship\")")
                && msg.contains(&format!("[{}]", planned - 1)),
            "{msg}"
        );
        assert_eq!(
            n.runner.ledger[s.runner.ledger.len()].index,
            planned,
            "numbered on from the old story"
        );
        assert_eq!(n.view()["resumedFrom"], "s1");
        assert!(Story::restore(
            &json!({"world": 5}),
            "x",
            ShowrunnerConfig::default(),
            vec![],
            0
        )
        .is_err());
    }

    #[test]
    fn config_limits_and_the_view() {
        let mut c = StoryConfig::new("m");
        assert!(c.validate().is_ok());
        c.lookahead = 9;
        assert!(c.validate().unwrap_err().contains("lookahead"));
        let mut c = StoryConfig::new("m");
        c.script = Some((vec![], OnEnd::Stop));
        assert!(c.validate().is_err());
        let s = story(StoryConfig::new("h3-plug4"));
        let v = s.view();
        assert_eq!(v["state"], "running");
        assert_eq!(v["world"]["entities"].as_array().unwrap().len(), 2);
        assert_eq!(v["generation"]["continuity"], "last_frame");
    }
}
