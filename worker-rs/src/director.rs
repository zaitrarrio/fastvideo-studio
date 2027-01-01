//! The showrunner: a story stream's prompt engine (docs/story-streams.md).
//!
//! Three kinds of state per stream: the **world bible** (static), an **entity
//! registry** of canonical descriptors and a **ledger** of recent expanded
//! segment prompts. Each segment is the NEXT segment of one unbroken take: the
//! LLM gets the bible, the registry, the last `memory` segments and an optional
//! direction, and answers a strict JSON schema. It never describes an
//! established entity: it names ids, and [`assemble`] splices each entity's
//! canonical descriptor in word for word, so faces and wardrobe do not drift.
//!
//! This is the Studio's blocking port of fastvideo-rs's
//! `crates/fastvideo-upsampler` (`director.rs`, `assemble.rs`: the owner's
//! TypeScript spec) with two fields it takes from unreel-cloudflare's
//! `src/stream/upsampler.ts`: `opening` (restate the motion in progress, so a
//! chained clip starts mid-motion) and `cut` (a deliberate scene jump: no
//! visual continuity from the segment before).
//!
//! Not ported (fastvideo-rs has them): the premise digest for a premise over
//! the LLM's budget (the premise is cut at a paragraph instead), the tokenizer
//! limits (characters here), vision, the speculative deck (the engine plans
//! `lookahead` segments ahead).

use crate::upsampler as up;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EntityKind {
    Character,
    Location,
    Prop,
    /// Any other kind the model returns; only `location` changes placement.
    #[serde(other)]
    Other,
}

impl EntityKind {
    pub fn as_str(self) -> &'static str {
        match self {
            EntityKind::Character => "character",
            EntityKind::Location => "location",
            EntityKind::Prop => "prop",
            EntityKind::Other => "other",
        }
    }
}

/// `descriptor` is the canonical appearance text, spliced verbatim into every
/// segment the entity appears in.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Entity {
    pub id: String,
    pub kind: EntityKind,
    pub name: String,
    pub descriptor: String,
}

/// The show bible: premise (up to 50 000 characters), the style appended to
/// every segment and the opening cast.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct World {
    pub premise: String,
    #[serde(default)]
    pub style: String,
    #[serde(default)]
    pub entities: Vec<Entity>,
}

pub const MAX_PREMISE_CHARS: usize = 50_000;

impl World {
    /// The limits of the public schema (unreel-cloudflare `WorldSchema`).
    pub fn validate(&self) -> Result<(), String> {
        let n = self.premise.chars().count();
        if self.premise.trim().is_empty() || n > MAX_PREMISE_CHARS {
            return Err(format!(
                "world.premise: 1 to {MAX_PREMISE_CHARS} characters (got {n})"
            ));
        }
        if self.style.chars().count() > 600 {
            return Err("world.style: at most 600 characters".into());
        }
        if self.entities.len() > 100 {
            return Err("world.entities: at most 100".into());
        }
        let mut seen: Vec<&str> = Vec::new();
        for e in &self.entities {
            let ok_id = !e.id.is_empty()
                && e.id.len() <= 40
                && e.id
                    .chars()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-');
            if !ok_id {
                return Err(format!(
                    "world.entities: id {:?} must be 1 to 40 of a-z 0-9 _ -",
                    e.id
                ));
            }
            if seen.contains(&e.id.as_str()) {
                return Err(format!("world.entities: duplicate id {:?}", e.id));
            }
            seen.push(&e.id);
            if e.name.trim().is_empty() || e.name.chars().count() > 80 {
                return Err(format!("world.entities[{}].name: 1 to 80 characters", e.id));
            }
            if e.descriptor.trim().is_empty() || e.descriptor.chars().count() > 600 {
                return Err(format!(
                    "world.entities[{}].descriptor: 1 to 600 characters",
                    e.id
                ));
            }
        }
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Direction {
    pub id: String,
    pub text: String,
}

/// One ledger entry.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SegmentRecord {
    pub index: usize,
    pub direction_id: Option<String>,
    pub summary: String,
    pub prompt: String,
    /// The opening and action as written: what the next request shows of this segment, and what
    /// the next answer must not repeat ("" in a snapshot from before 2026-12-30).
    #[serde(default)]
    pub action: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DialogueLine {
    pub speaker_id: String,
    pub line: String,
}

/// The `segment` schema's object.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Expansion {
    pub beat_summary: String,
    pub entity_ids: Vec<String>,
    #[serde(default)]
    pub new_entities: Vec<Entity>,
    /// The first moment of the segment: the motion already in progress.
    #[serde(default)]
    pub opening: String,
    pub action: String,
    #[serde(default)]
    pub camera: String,
    #[serde(default)]
    pub lighting: String,
    #[serde(default)]
    pub audio: String,
    /// The non-diegetic score, "" for none.
    #[serde(default)]
    pub music: String,
    #[serde(default)]
    pub dialogue: Vec<DialogueLine>,
    /// A deliberate scene jump: the next clip must not continue the last frame.
    #[serde(default)]
    pub cut: bool,
}

/// A planned segment: the prompt the video model gets, and what came with it.
#[derive(Clone, Debug, PartialEq)]
pub struct Expanded {
    pub record: SegmentRecord,
    pub new_entities: Vec<Entity>,
    pub cut: bool,
    pub dialogue: Vec<String>,
    pub entity_ids: Vec<String>,
}

pub const SYSTEM_PROMPT: &str = "You are the showrunner for a continuous, never-ending live video stream.
Each turn you write the NEXT segment of one unbroken take. You receive the world bible,
the registry of established entities, the recent segment history, and an optional new direction.

Rules:
- Continue directly from the last segment. No recaps, no time skips unless the direction demands one.
- If a direction is given, make it happen in this segment, staying consistent with established people and places.
- If no direction is given, advance the story by one natural beat: something visible must change. Never repeat or rephrase an action from the recent segments.
- \"entity_ids\" lists every person and prop visible in this segment, and the one location it takes place in.
- Refer to existing people, places, and props ONLY by their entity ids. Never describe their appearance.
- Introduce a new entity only if the story needs it; give it a short id and a concrete visual descriptor.
- \"opening\" is the first moment of this segment: restate the motion already in progress from the last segment so the clip starts mid-motion, not from rest. When a direction changes course, turn toward it from the opening; do not teleport.
- \"action\" is present-tense, physical and visible: what moves, where, how. One continuous shot.
- \"audio\" describes ambience, foley and score. Spoken words go only in \"dialogue\", verbatim.
- \"music\" is the non-diegetic score only, or an empty string for none; then \"audio\" keeps ambience and foley.
- \"cut\" is true only when the story jumps (new location, time skip) and the next segment must NOT continue visually from the last frame; otherwise false.
- Keep every field short: one or two sentences, \"action\" at most 60 words.
- Write concrete visual language. No meta commentary, no references to cameras \"filming a show\".";

pub const TEMPERATURE: f32 = 0.8;

/// Field limits in characters, and list limits. A small model left without them can run on in one
/// string or list until `max_tokens` cuts the JSON (2026-12-30: 10 of a story's first 31 answers).
/// All of them at once stay under [`MAX_TOKENS`]; llama.cpp refuses a grammar whose repetition
/// passes 2000.
const LONG: usize = 600;
const MEDIUM: usize = 300;
const SHORT: usize = 160;
const MAX_IDS: usize = 8;
const MAX_NEW: usize = 2;
const MAX_LINES: usize = 2;
pub const MAX_TOKENS: u32 = 1536;

/// The `json_schema` object of `response_format`.
pub fn output_schema() -> Value {
    let text = |max: usize| json!({"type": "string", "maxLength": max});
    json!({
        "name": "segment",
        "strict": true,
        "schema": {
            "type": "object",
            "additionalProperties": false,
            "required": ["beat_summary", "entity_ids", "new_entities", "opening", "action",
                         "camera", "lighting", "audio", "music", "dialogue", "cut"],
            "properties": {
                "beat_summary": text(SHORT),
                "entity_ids": {"type": "array", "maxItems": MAX_IDS, "items": text(40)},
                "new_entities": {"type": "array", "maxItems": MAX_NEW, "items": {
                    "type": "object", "additionalProperties": false,
                    "required": ["id", "kind", "name", "descriptor"],
                    "properties": {
                        "id": text(40),
                        "kind": {"type": "string", "enum": ["character", "location", "prop"]},
                        "name": text(80),
                        "descriptor": text(MEDIUM),
                    },
                }},
                "opening": text(MEDIUM),
                "action": text(LONG),
                "camera": text(SHORT),
                "lighting": text(SHORT),
                "audio": text(MEDIUM),
                "music": text(SHORT),
                "dialogue": {"type": "array", "maxItems": MAX_LINES, "items": {
                    "type": "object", "additionalProperties": false,
                    "required": ["speaker_id", "line"],
                    "properties": {"speaker_id": text(40), "line": text(SHORT)},
                }},
                "cut": {"type": "boolean"},
            },
        },
    })
}

/// The entity registry: insertion order kept; `set` on an existing id replaces
/// the value in place.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Registry {
    entries: Vec<Entity>,
}

impl Registry {
    pub fn get(&self, id: &str) -> Option<&Entity> {
        self.entries.iter().find(|e| e.id == id)
    }
    pub fn has(&self, id: &str) -> bool {
        self.get(id).is_some()
    }
    pub fn set(&mut self, e: Entity) {
        match self.entries.iter_mut().find(|x| x.id == e.id) {
            Some(x) => *x = e,
            None => self.entries.push(e),
        }
    }
    pub fn values(&self) -> &[Entity] {
        &self.entries
    }
    /// The entity a model means by `id`: the id, else the id or the name in another spelling
    /// ("Malik" for `malik`, "The Rooftop" for `rooftop`).
    pub fn resolve(&self, id: &str) -> Option<&Entity> {
        let want = words(id);
        self.get(id).or_else(|| {
            self.entries
                .iter()
                .find(|e| !want.is_empty() && (words(&e.id) == want || words(&e.name) == want))
        })
    }
    pub fn len(&self) -> usize {
        self.entries.len()
    }
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}

/// `s` as lowercase words, a leading "the" dropped.
fn words(s: &str) -> Vec<String> {
    let mut w: Vec<String> = s
        .to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .map(str::to_string)
        .collect();
    if w.len() > 1 && w[0] == "the" {
        w.remove(0);
    }
    w
}

/// `text` names the entity (its name or its id, whole words).
fn mentions(text: &[String], e: &Entity) -> bool {
    [words(&e.name), words(&e.id)]
        .iter()
        .any(|n| !n.is_empty() && text.windows(n.len()).any(|w| w == n.as_slice()))
}

/// Two beats tell the same thing: most of the words of the shorter one are in the other.
fn same_beat(a: &str, b: &str) -> bool {
    let set = |s: &str| -> std::collections::BTreeSet<String> {
        words(s).into_iter().filter(|w| w.len() > 3).collect()
    };
    let (a, b) = (set(a), set(b));
    let least = a.len().min(b.len());
    least >= 4 && a.intersection(&b).count() * 10 >= least * 7
}

// ---- the chat seam -----------------------------------------------------------

pub struct ChatReq {
    pub system: String,
    pub user: String,
    pub temperature: f32,
    pub max_tokens: u32,
    pub json_schema: Option<Value>,
}

/// One chat completion: the answer's text, or why there is none.
pub trait Chat: Send + Sync {
    fn complete(&self, req: &ChatReq, timeout: Duration) -> Result<String, String>;
}

/// The llama-server sidecar's OpenAI-compatible chat API.
pub struct LlamaChat {
    pub base: String,
    pub model: String,
}

impl Chat for LlamaChat {
    fn complete(&self, req: &ChatReq, timeout: Duration) -> Result<String, String> {
        let mut body = json!({
            "model": self.model, "temperature": req.temperature, "max_tokens": req.max_tokens,
            "messages": [
                {"role": "system", "content": req.system},
                {"role": "user", "content": req.user},
            ],
        });
        if let Some(s) = &req.json_schema {
            body["response_format"] = json!({"type": "json_schema", "json_schema": s});
        }
        let url = format!("{}/v1/chat/completions", self.base.trim_end_matches('/'));
        match crate::httpc::post_json(&url, &body, timeout.as_secs_f64()) {
            Ok(r) => {
                up::content_of(r.as_ref()).ok_or_else(|| "no content in the completion".into())
            }
            Err(crate::httpc::Error::Status(e)) => Err(format!(
                "HTTP {}: {}",
                e.status,
                e.body.chars().take(200).collect::<String>()
            )),
            Err(crate::httpc::Error::Transport(t)) => Err(t),
        }
    }
}

/// The JSON object in a completion: a leading `<think>` block and a code fence
/// dropped (small local models add both).
pub fn json_body(content: &str) -> &str {
    let t = content.trim();
    let t = match t.find("</think>") {
        Some(i) if !t[..i].contains('{') => &t[i + "</think>".len()..],
        _ => t,
    };
    match (t.find('{'), t.rfind('}')) {
        (Some(a), Some(b)) if b > a => &t[a..=b],
        _ => t,
    }
}

pub fn parse_expansion(content: &str) -> Result<Expansion, String> {
    serde_json::from_str(json_body(content)).map_err(|e| format!("unparseable answer: {e}"))
}

/// `attempts` identical requests at once, the first valid answer wins; every
/// one is abandoned at `timeout` (the threads end with their own HTTP timeout).
pub fn hedged(
    chat: &Arc<dyn Chat>,
    attempts: usize,
    timeout: Duration,
    req: Arc<ChatReq>,
) -> Result<Expansion, String> {
    let (tx, rx) = mpsc::channel::<Result<Expansion, String>>();
    let n = attempts.max(1);
    for _ in 0..n {
        let (chat, req, tx) = (chat.clone(), req.clone(), tx.clone());
        std::thread::spawn(move || {
            let r = chat
                .complete(&req, timeout)
                .and_then(|c| parse_expansion(&c));
            let _ = tx.send(r);
        });
    }
    drop(tx);
    let deadline = Instant::now() + timeout;
    let mut last = "no answer".to_string();
    for _ in 0..n {
        let left = deadline.saturating_duration_since(Instant::now());
        match rx.recv_timeout(left) {
            Ok(Ok(e)) => return Ok(e),
            Ok(Err(e)) => last = e,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                return Err(format!("timeout after {:.0} s", timeout.as_secs_f64()))
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
    Err(last)
}

// ---- the showrunner -----------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Layout {
    /// Wan, LTX, LongLive: the owner's prose.
    Prose,
    /// H3's Context-IR sections with `<d>` dialogue.
    H3,
}

impl Layout {
    pub fn for_family(family: &str) -> Layout {
        if family.to_ascii_lowercase().contains("h3") {
            Layout::H3
        } else {
            Layout::Prose
        }
    }
}

#[derive(Clone, Debug)]
pub struct ShowrunnerConfig {
    /// Prior segments kept as context (default 12, 1..=50).
    pub memory: usize,
    /// The encoder's prompt limit, in characters.
    pub max_prompt_chars: usize,
    pub layout: Layout,
    pub hedge: bool,
    pub timeout: Duration,
    /// The premise's share of the LLM's input, in characters (the sidecar's 16k-token
    /// context less the answer and the rest of the message).
    pub premise_budget_chars: usize,
}

impl Default for ShowrunnerConfig {
    fn default() -> Self {
        Self {
            memory: 12,
            max_prompt_chars: 1800,
            layout: Layout::Prose,
            hedge: true,
            timeout: Duration::from_secs(30),
            premise_budget_chars: 24_000,
        }
    }
}

/// The premise cut at a paragraph (else a sentence, else a word) to `max` characters.
pub fn fit_premise(premise: &str, max: usize) -> String {
    if premise.chars().count() <= max {
        return premise.to_string();
    }
    let cut: String = premise.chars().take(max).collect();
    let at = cut
        .rfind("\n\n")
        .or_else(|| cut.rfind(". "))
        .or_else(|| cut.rfind(' '))
        .filter(|i| *i > max / 2)
        .unwrap_or(cut.len());
    format!(
        "{}\n(the premise continues; cut to fit the LLM's context)",
        cut[..at].trim_end()
    )
}

#[derive(Clone)]
pub struct Showrunner {
    pub world: World,
    pub registry: Registry,
    pub ledger: Vec<SegmentRecord>,
    pub cfg: ShowrunnerConfig,
    /// The series bible that replaces a premise over the LLM's budget ([`digest_premise`]).
    pub digest: Option<String>,
    /// The entities on screen in the last segment: who and where the take goes on with when an
    /// answer names nobody.
    pub on_screen: Vec<String>,
}

/// What the LLM was asked and what it needs back, for `Showrunner::finish`.
pub struct Ticket {
    pub index: usize,
    pub direction: Option<Direction>,
    pub req: Arc<ChatReq>,
}

impl Showrunner {
    pub fn new(world: World, cfg: ShowrunnerConfig) -> Self {
        let mut registry = Registry::default();
        for e in &world.entities {
            registry.set(e.clone());
        }
        Showrunner {
            world,
            registry,
            ledger: Vec::new(),
            cfg,
            digest: None,
            on_screen: Vec::new(),
        }
    }

    /// The premise is over what the LLM takes verbatim and has no digest yet.
    pub fn needs_digest(&self) -> bool {
        self.digest.is_none() && self.world.premise.chars().count() > self.cfg.premise_budget_chars
    }

    /// The user message: the four sections of the spec.
    pub fn user_message(&self, direction: Option<&Direction>) -> String {
        self.message(direction, None)
    }

    /// `turn` is what a repeated beat is asked again with: the story's next turn, and nothing of
    /// the past but its one-line summaries (a small model copies the text it is shown).
    fn message(&self, direction: Option<&Direction>, turn: Option<&str>) -> String {
        let entities = self
            .registry
            .values()
            .iter()
            .map(|e| format!("- {} ({}, \"{}\")", e.id, e.kind.as_str(), e.name))
            .collect::<Vec<_>>()
            .join("\n");
        let from = self
            .ledger
            .len()
            .saturating_sub(self.cfg.memory.clamp(1, 50));
        // Only the newest segment in full: twelve finished prompts taught a small model to write
        // the same one again.
        let recent = self.ledger[from..]
            .iter()
            .enumerate()
            .map(|(i, s)| {
                let full = if turn.is_some() || from + i + 1 < self.ledger.len() {
                    ""
                } else if s.action.is_empty() {
                    &s.prompt
                } else {
                    &s.action
                };
                format!("[{}] {}\n{full}", s.index, s.summary)
                    .trim_end()
                    .to_string()
            })
            .collect::<Vec<_>>()
            .join("\n");
        let dir = match (direction.filter(|d| !d.text.trim().is_empty()), turn) {
            (Some(d), Some(t)) => format!("NEW DIRECTION:\n{}\n{t}", d.text),
            (Some(d), None) => format!("NEW DIRECTION:\n{}", d.text),
            (None, Some(t)) => format!("NEW DIRECTION:\n{t}"),
            (None, None) => "NEW DIRECTION:\n(none, advance the story one beat)".to_string(),
        };
        [
            format!(
                "WORLD BIBLE:\n{}",
                self.digest.clone().unwrap_or_else(|| fit_premise(
                    &self.world.premise,
                    self.cfg.premise_budget_chars
                ))
            ),
            format!(
                "ESTABLISHED ENTITIES:\n{}",
                if entities.is_empty() {
                    "(none)"
                } else {
                    &entities
                }
            ),
            format!(
                "RECENT SEGMENTS (oldest first):\n{}",
                if recent.is_empty() {
                    "(stream is starting)"
                } else {
                    &recent
                }
            ),
            dir,
        ]
        .join("\n\n")
    }

    /// The request for segment `index`; the engine calls the LLM without holding
    /// its lock and hands the answer to [`Showrunner::finish`].
    pub fn begin(&self, index: usize, direction: Option<Direction>) -> Ticket {
        let user = self.user_message(direction.as_ref());
        Ticket {
            index,
            direction,
            req: Arc::new(ChatReq {
                system: SYSTEM_PROMPT.to_string(),
                user,
                temperature: TEMPERATURE,
                max_tokens: MAX_TOKENS,
                json_schema: Some(output_schema()),
            }),
        }
    }

    /// What happens next when the model has nothing new: someone who is not on screen arrives, the
    /// story moves to another place, or something unplanned happens, in turn.
    fn turn(&self, n: usize) -> String {
        let away = |kind: EntityKind| {
            let v: Vec<_> = self
                .registry
                .values()
                .iter()
                .filter(|e| e.kind == kind && !self.on_screen.contains(&e.id))
                .map(|e| e.name.clone())
                .collect();
            (!v.is_empty()).then(|| v[n / 3 % v.len()].clone())
        };
        let event = "Something nobody planned happens and changes what they are doing.".to_string();
        match n % 3 {
            0 => away(EntityKind::Character).map_or(event, |e| {
                format!("{e} arrives and does something that changes the scene.")
            }),
            1 => away(EntityKind::Location).map_or(event, |e| {
                format!("They have left for {e}; show what they do there. This is a cut.")
            }),
            _ => event,
        }
    }

    /// Call the LLM for a ticket (blocking, hedged). An answer that tells a recent beat again is
    /// asked for again, twice at most, with the story's next turn as its direction; the last
    /// answer stands.
    pub fn ask(&self, chat: &Arc<dyn Chat>, t: &Ticket) -> Result<Expansion, String> {
        let attempts = if self.cfg.hedge { 2 } else { 1 };
        let mut out = hedged(chat, attempts, self.cfg.timeout, t.req.clone())?;
        for k in 0..2 {
            if self.repeated(&out).is_none() {
                break;
            }
            let turn = self.turn(self.ledger.len() + k);
            let again = Arc::new(ChatReq {
                system: t.req.system.clone(),
                user: self.message(t.direction.as_ref(), Some(&turn)),
                temperature: t.req.temperature,
                max_tokens: t.req.max_tokens,
                json_schema: t.req.json_schema.clone(),
            });
            match hedged(chat, attempts, self.cfg.timeout, again) {
                Ok(o) => out = o,
                Err(_) => break,
            }
        }
        Ok(out)
    }

    /// The recent segment `out` tells again, if any.
    fn repeated(&self, out: &Expansion) -> Option<&SegmentRecord> {
        let action = format!("{} {}", out.opening, out.action);
        self.ledger.iter().rev().take(6).find(|s| {
            same_beat(&s.summary, &out.beat_summary)
                || (!s.action.is_empty() && same_beat(&s.action, &action))
        })
    }

    /// The registry ids on screen: the ones the answer gives, the entities its text names, and, on
    /// a take that goes on, the last segment's place (and its cast when nobody is named). A
    /// descriptor reaches the prompt only through these ids: without them a chained clip drifts to
    /// other people within a few segments.
    fn cast_of(&self, given: &[String], text: &str, cut: bool) -> Vec<String> {
        let mut ids: Vec<String> = Vec::new();
        let add = |ids: &mut Vec<String>, e: &Entity| {
            if !ids.contains(&e.id) {
                ids.push(e.id.clone());
            }
        };
        for e in given.iter().filter_map(|id| self.registry.resolve(id)) {
            add(&mut ids, e);
        }
        let is_place = |id: &String| {
            self.registry
                .get(id)
                .is_some_and(|e| e.kind == EntityKind::Location)
        };
        let text = words(text);
        for e in self.registry.values().iter().filter(|e| mentions(&text, e)) {
            if e.kind != EntityKind::Location || !ids.iter().any(is_place) {
                add(&mut ids, e);
            }
        }
        if !cut {
            let nobody = ids.iter().all(is_place);
            let nowhere = !ids.iter().any(is_place);
            for e in self.on_screen.iter().filter_map(|id| self.registry.get(id)) {
                let place = e.kind == EntityKind::Location;
                if (place && nowhere) || (!place && nobody) {
                    add(&mut ids, e);
                }
            }
        }
        ids
    }

    /// Commit an expansion: new entities are accepted only under a new id,
    /// `entity_ids` become the registry ids on screen, the prompt is assembled and the
    /// ledger records it.
    pub fn finish(&mut self, t: &Ticket, mut out: Expansion) -> Expanded {
        let mut added = Vec::new();
        for e in std::mem::take(&mut out.new_entities) {
            let id_ok = !e.id.trim().is_empty() && !self.registry.has(&e.id);
            if id_ok && !e.descriptor.trim().is_empty() {
                self.registry.set(e.clone());
                added.push(e);
            }
        }
        // A field that ran into its limit ends at a sentence or a word.
        for (f, max) in [
            (&mut out.beat_summary, SHORT),
            (&mut out.opening, MEDIUM),
            (&mut out.action, LONG),
            (&mut out.camera, SHORT),
            (&mut out.lighting, SHORT),
            (&mut out.audio, MEDIUM),
            (&mut out.music, SHORT),
        ] {
            *f = cut_to(f, max - 1);
        }
        for d in &mut out.dialogue {
            if let Some(e) = self.registry.resolve(&d.speaker_id) {
                d.speaker_id = e.id.clone();
            }
        }
        let action = format!("{} {}", out.opening, out.action).trim().to_string();
        let given: Vec<String> = out
            .entity_ids
            .iter()
            .chain(out.dialogue.iter().map(|d| &d.speaker_id))
            .cloned()
            .collect();
        out.entity_ids = self.cast_of(&given, &action, out.cut);
        self.on_screen = out.entity_ids.clone();
        let prompt = assemble(
            self.cfg.layout,
            &out,
            &self.registry,
            &self.world,
            self.cfg.max_prompt_chars,
        );
        let record = SegmentRecord {
            index: t.index,
            direction_id: t.direction.as_ref().map(|d| d.id.clone()),
            summary: out.beat_summary.clone(),
            prompt,
            action,
        };
        self.ledger.push(record.clone());
        let keep = (self.cfg.memory.clamp(1, 50) * 4).max(50);
        if self.ledger.len() > keep {
            let drop = self.ledger.len() - keep;
            self.ledger.drain(..drop);
        }
        Expanded {
            record,
            new_entities: added,
            cut: out.cut,
            dialogue: out.dialogue.iter().map(|d| d.line.clone()).collect(),
            entity_ids: out.entity_ids,
        }
    }

    /// The segment when the LLM fails: the direction's text with the descriptors of
    /// the place and the cast it goes on with, else the last segment's prompt, else the premise, cut to the limit. Nothing is recorded
    /// in the ledger, and the stream never waits on the LLM.
    pub fn fallback(&self, t: &Ticket) -> Expanded {
        let text = t
            .direction
            .as_ref()
            .map(|d| d.text.trim().to_string())
            .filter(|s| !s.is_empty())
            .map(|text| {
                let mut parts: Vec<String> = Vec::new();
                for id in self.cast_of(&[], &text, false) {
                    match self.registry.get(&id) {
                        Some(e) if e.kind == EntityKind::Location => {
                            parts.insert(0, sentence(&e.descriptor))
                        }
                        Some(e) => parts.push(sentence(&format!("{}: {}", e.name, e.descriptor))),
                        None => {}
                    }
                }
                // The direction itself is never what gets cut.
                let room = self
                    .cfg
                    .max_prompt_chars
                    .saturating_sub(self.world.style.chars().count() + text.chars().count() + 3);
                while parts.iter().map(|p| p.chars().count() + 1).sum::<usize>() > room {
                    parts.pop();
                }
                parts.push(text);
                parts.join(" ")
            })
            .or_else(|| self.ledger.last().map(|s| s.prompt.clone()))
            .unwrap_or_else(|| self.world.premise.clone());
        let mut prompt = cut_to(
            &text,
            self.cfg
                .max_prompt_chars
                .saturating_sub(self.world.style.len() + 1),
        );
        if !self.world.style.trim().is_empty() {
            prompt = format!("{prompt} {}", self.world.style.trim());
        }
        Expanded {
            record: SegmentRecord {
                index: t.index,
                direction_id: t.direction.as_ref().map(|d| d.id.clone()),
                summary: String::new(),
                prompt,
                action: String::new(),
            },
            new_entities: Vec::new(),
            cut: false,
            dialogue: Vec::new(),
            entity_ids: Vec::new(),
        }
    }
}

/// `s` cut at the last sentence (else word) inside `max` characters.
pub fn cut_to(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        return s.to_string();
    }
    let cut: String = s.chars().take(max).collect();
    let at = cut
        .rfind(". ")
        .map(|i| i + 1)
        .or_else(|| cut.rfind(' '))
        .filter(|i| *i * 5 > max * 4 / 2)
        .unwrap_or(cut.len());
    cut[..at].trim_end().to_string()
}

// ---- the premise digest ----------------------------------------------------------------

/// The premise digest's system prompt (fastvideo-rs `DIGEST_SYSTEM_PROMPT`).
pub const DIGEST_SYSTEM_PROMPT: &str = "You condense a long series premise into a series bible for a showrunner who writes one short video segment at a time.
Keep: the world and its rules; every named character, place and recurring prop with its visual description copied verbatim; relationships; the story so far and the planned arcs in order; tone and visual style.
Drop: repetition, flourishes and meta commentary.
Plain text in short labelled paragraphs, no markdown. Reply with the series bible only.";

/// One digest piece at most this long goes in a call (the sidecar's 16k-token context less the
/// instruction and the answer).
pub const DIGEST_PIECE_CHARS: usize = 30_000;

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct DigestReport {
    pub chars_in: usize,
    pub chars_out: usize,
    /// LLM calls (one per piece, and one more over the joined pieces when they are still over the budget).
    pub calls: usize,
    pub latency_ms: u64,
    /// The calls failed: the premise's head, cut to the budget, is used.
    pub fallback: bool,
    pub error: Option<String>,
}

/// `text` in pieces of at most `max` characters, cut at a blank line (else a line, else a space).
pub fn split_pieces(text: &str, max: usize) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = text.trim();
    while rest.chars().count() > max {
        let head: String = rest.chars().take(max).collect();
        let at = head
            .rfind("\n\n")
            .or_else(|| head.rfind('\n'))
            .or_else(|| head.rfind(' '))
            .filter(|i| *i > max / 2)
            .unwrap_or(head.len());
        out.push(rest[..at].trim().to_string());
        rest = rest[at..].trim_start();
    }
    if !rest.is_empty() {
        out.push(rest.to_string());
    }
    out
}

fn digest_call(chat: &Arc<dyn Chat>, piece: &str, timeout: Duration) -> Result<String, String> {
    let req = ChatReq {
        system: DIGEST_SYSTEM_PROMPT.into(),
        user: piece.into(),
        temperature: 0.3,
        max_tokens: 3000,
        json_schema: None,
    };
    let a = chat.complete(&req, timeout)?;
    let a = up::strip_think(&a).trim().to_string();
    if a.is_empty() {
        Err("an empty digest".into())
    } else {
        Ok(a)
    }
}

/// A premise over `budget_chars` condensed into a series bible: one call per piece, and one more over
/// the joined pieces when they are still over the budget. Never fails: when a call does, the
/// premise's head cut to the budget is used and the report says so.
pub fn digest_premise(
    chat: &Arc<dyn Chat>,
    premise: &str,
    budget_chars: usize,
    timeout: Duration,
) -> (String, DigestReport) {
    let t0 = Instant::now();
    let mut rep = DigestReport {
        chars_in: premise.chars().count(),
        ..Default::default()
    };
    let run = |rep: &mut DigestReport| -> Result<String, String> {
        let mut parts = Vec::new();
        for piece in split_pieces(premise, DIGEST_PIECE_CHARS) {
            rep.calls += 1;
            parts.push(digest_call(chat, &piece, timeout)?);
        }
        let mut joined = parts.join("\n\n");
        if joined.chars().count() > budget_chars && joined.chars().count() <= DIGEST_PIECE_CHARS {
            rep.calls += 1;
            joined = digest_call(chat, &joined, timeout)?;
        }
        Ok(joined)
    };
    let text = match run(&mut rep) {
        Ok(d) => fit_premise(&d, budget_chars),
        Err(e) => {
            rep.fallback = true;
            rep.error = Some(e);
            fit_premise(premise, budget_chars)
        }
    };
    rep.chars_out = text.chars().count();
    rep.latency_ms = t0.elapsed().as_millis() as u64;
    (text, rep)
}

// ---- prompt assembly -------------------------------------------------------------

struct Member {
    name: String,
    descriptor: String,
    keep: bool,
    age: usize,
    short: bool,
}

struct Parts {
    opening: String,
    location: String,
    cast: Vec<Member>,
    action: String,
    dialogue: Vec<(String, String)>,
    camera: Option<String>,
    lighting: Option<String>,
    audio: String,
    music: Option<String>,
    style: Option<String>,
}

fn nonempty(s: &str) -> Option<String> {
    let t = s.trim();
    (!t.is_empty()).then(|| t.to_string())
}

fn sentence(s: &str) -> String {
    let t = s.trim();
    if t.is_empty() || t.ends_with(['.', '!', '?', '…', '"', '\'', ')']) || t.ends_with("</d>") {
        t.to_string()
    } else {
        format!("{t}.")
    }
}

fn no_music(m: &str) -> bool {
    let t = m.trim().trim_end_matches('.').to_ascii_lowercase();
    t.is_empty() || t == "none" || t == "no music" || t == "n/a"
}

fn clean_line(l: &str) -> String {
    let t = l.replace("<d>", "").replace("</d>", "");
    let t = t.trim();
    t.strip_prefix("[English]").unwrap_or(t).trim().to_string()
}

impl Parts {
    fn new(out: &Expansion, registry: &Registry, world: &World) -> Parts {
        let cast: Vec<&Entity> = out
            .entity_ids
            .iter()
            .filter_map(|id| registry.get(id))
            .collect();
        let location = cast
            .iter()
            .find(|e| e.kind == EntityKind::Location)
            .map(|l| l.descriptor.clone())
            .unwrap_or_default();
        let action_lc = format!("{} {}", out.opening, out.action).to_lowercase();
        let speakers: Vec<&str> = out.dialogue.iter().map(|d| d.speaker_id.as_str()).collect();
        let age = |id: &str| {
            registry
                .values()
                .iter()
                .position(|e| e.id == id)
                .unwrap_or(usize::MAX)
        };
        let members = cast
            .iter()
            .filter(|e| e.kind != EntityKind::Location)
            .map(|e| Member {
                name: e.name.clone(),
                descriptor: e.descriptor.clone(),
                keep: speakers.contains(&e.id.as_str())
                    || (!e.name.trim().is_empty()
                        && action_lc.contains(&e.name.trim().to_lowercase()))
                    || action_lc.contains(&e.id.to_lowercase()),
                age: age(&e.id),
                short: false,
            })
            .collect();
        let name_of = |id: &str| {
            registry
                .get(id)
                .map(|e| e.name.clone())
                .unwrap_or_else(|| "a voice".into())
        };
        Parts {
            opening: out.opening.clone(),
            location,
            cast: members,
            action: out.action.clone(),
            dialogue: out
                .dialogue
                .iter()
                .map(|d| (name_of(&d.speaker_id), d.line.clone()))
                .collect(),
            camera: nonempty(&out.camera),
            lighting: nonempty(&out.lighting),
            audio: out.audio.clone(),
            music: Some(out.music.clone()).filter(|m| !no_music(m)),
            style: nonempty(&world.style),
        }
    }

    /// The next trim by priority: style, music, the cast that neither speaks nor
    /// acts (oldest first, shortened to the name), lighting, camera.
    fn trim_once(&mut self) -> bool {
        if self.style.take().is_some() || self.music.take().is_some() {
            return true;
        }
        if let Some(m) = self
            .cast
            .iter_mut()
            .filter(|m| !m.keep && !m.short)
            .min_by_key(|m| m.age)
        {
            m.short = true;
            return true;
        }
        self.lighting.take().is_some() || self.camera.take().is_some()
    }

    fn front(&self, layout: Layout) -> Vec<String> {
        let h3 = layout == Layout::H3;
        let fmt = |s: &str| if h3 { sentence(s) } else { s.to_string() };
        let mut v = vec![fmt(&self.location)];
        for m in &self.cast {
            v.push(if m.short {
                fmt(&m.name)
            } else {
                fmt(&format!("{}: {}", m.name, m.descriptor))
            });
        }
        v.push(fmt(&self.opening));
        v.push(fmt(&self.action));
        for (name, line) in &self.dialogue {
            v.push(if h3 {
                format!("{name} says <d>[English] {}</d>", clean_line(line))
            } else {
                format!("{name} says, \"{line}\"")
            });
        }
        if let Some(c) = &self.camera {
            v.push(if h3 {
                sentence(c)
            } else {
                format!("Camera: {c}")
            });
        }
        if let Some(l) = &self.lighting {
            v.push(if h3 {
                sentence(l)
            } else {
                format!("Lighting: {l}")
            });
        }
        v.into_iter().filter(|p| !p.trim().is_empty()).collect()
    }

    fn sound(&self) -> String {
        format!(
            "{}{}",
            self.audio.trim(),
            if self.dialogue.is_empty() {
                " No spoken words."
            } else {
                ""
            }
        )
        .trim()
        .to_string()
    }

    fn render_with(&self, layout: Layout, front: &str) -> String {
        match layout {
            Layout::H3 => {
                let mut desc = front.to_string();
                if let Some(s) = &self.style {
                    desc = format!("{desc} {}", sentence(s)).trim().to_string();
                }
                let music = self
                    .music
                    .as_deref()
                    .map_or_else(|| "None.".to_string(), sentence);
                format!(
                    "integrated_multimodal_description: {desc}\noverall_soundscape: {}\nnon_diegetic_music: {music}",
                    sentence(&self.sound())
                )
            }
            Layout::Prose => {
                let mut parts = vec![front.to_string(), format!("Sound: {}", self.sound())];
                if let Some(m) = &self.music {
                    parts.push(format!("Music: {m}"));
                }
                if let Some(s) = &self.style {
                    parts.push(s.clone());
                }
                parts
                    .into_iter()
                    .filter(|p| !p.trim().is_empty())
                    .collect::<Vec<_>>()
                    .join(" ")
            }
        }
    }

    fn render(&self, layout: Layout) -> String {
        self.render_with(layout, &self.front(layout).join(" "))
    }
}

/// The segment prompt for `layout` within `max_chars`: the registry's descriptors
/// spliced in verbatim; over the limit, parts go by priority, never by slicing a
/// string (the location, the speaking / acting cast, the action, the dialogue and
/// the sound stay; only if those alone are over is the description cut at a
/// sentence).
pub fn assemble(
    layout: Layout,
    out: &Expansion,
    registry: &Registry,
    world: &World,
    max_chars: usize,
) -> String {
    let fits = |s: &str| s.chars().count() <= max_chars;
    let mut parts = Parts::new(out, registry, world);
    let mut p = parts.render(layout);
    while !fits(&p) {
        if !parts.trim_once() {
            let front = parts.front(layout).join(" ");
            let cut = up::cut_to_fit(&front, &|f: &str| fits(&parts.render_with(layout, f)));
            let p = parts.render_with(layout, &cut);
            return if fits(&p) {
                p
            } else {
                up::cut_to_fit(&p, &fits)
            };
        }
        p = parts.render(layout);
    }
    p
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    fn ent(id: &str, kind: EntityKind, name: &str, d: &str) -> Entity {
        Entity {
            id: id.into(),
            kind,
            name: name.into(),
            descriptor: d.into(),
        }
    }

    fn world() -> World {
        World {
            premise: "A lighthouse keeper on a stormy island.".into(),
            style: "35mm film, muted teal palette".into(),
            entities: vec![
                ent(
                    "gull",
                    EntityKind::Prop,
                    "Gull",
                    "a grey herring gull on the rail",
                ),
                ent(
                    "mara",
                    EntityKind::Character,
                    "Mara",
                    "a wiry woman in her sixties, yellow oilskin coat",
                ),
                ent(
                    "tower",
                    EntityKind::Location,
                    "Lighthouse",
                    "a white lighthouse on black rocks",
                ),
                ent(
                    "tom",
                    EntityKind::Character,
                    "Tom",
                    "a young sailor in a navy peacoat",
                ),
            ],
        }
    }

    fn out() -> Expansion {
        Expansion {
            beat_summary: "Mara climbs".into(),
            entity_ids: vec!["tower".into(), "mara".into(), "gull".into(), "tom".into()],
            new_entities: vec![],
            opening: "".into(),
            action: "Mara climbs the spiral stairs, lamp swinging".into(),
            camera: "slow tracking shot upward".into(),
            lighting: "warm lamp glow against blue dusk".into(),
            audio: "wind howling, iron steps clanging".into(),
            music: "a low cello drone".into(),
            dialogue: vec![DialogueLine {
                speaker_id: "mara".into(),
                line: "Light's out again.".into(),
            }],
            cut: false,
        }
    }

    fn registry(w: &World) -> Registry {
        let mut r = Registry::default();
        for e in &w.entities {
            r.set(e.clone());
        }
        r
    }

    #[test]
    fn h3_golden_with_dialogue_matches_fastvideo_rs() {
        let w = world();
        let p = assemble(Layout::H3, &out(), &registry(&w), &w, 10_000);
        assert_eq!(
            p,
            "integrated_multimodal_description: a white lighthouse on black rocks. \
             Mara: a wiry woman in her sixties, yellow oilskin coat. Gull: a grey herring gull on the rail. \
             Tom: a young sailor in a navy peacoat. Mara climbs the spiral stairs, lamp swinging. \
             Mara says <d>[English] Light's out again.</d> slow tracking shot upward. \
             warm lamp glow against blue dusk. 35mm film, muted teal palette.\n\
             overall_soundscape: wind howling, iron steps clanging.\n\
             non_diegetic_music: a low cello drone."
        );
        let mut o = out();
        o.dialogue.clear();
        o.music = "none".into();
        let p = assemble(Layout::H3, &o, &registry(&w), &w, 10_000);
        assert!(p.ends_with("overall_soundscape: wind howling, iron steps clanging No spoken words.\nnon_diegetic_music: None."), "{p}");
    }

    #[test]
    fn prose_places_the_opening_before_the_action_and_the_sound_after() {
        let w = world();
        let mut o = out();
        o.opening = "Still climbing, Mara reaches the landing".into();
        let p = assemble(Layout::Prose, &o, &registry(&w), &w, 10_000);
        let a = p.find("Still climbing").unwrap();
        let b = p.find("Mara climbs the spiral").unwrap();
        let s = p.find("Sound: wind howling").unwrap();
        assert!(a < b && b < s, "{p}");
        assert!(
            p.contains("Music: a low cello drone") && p.ends_with("35mm film, muted teal palette")
        );
    }

    #[test]
    fn over_the_limit_the_style_goes_first_then_the_music_then_idle_cast() {
        let w = world();
        let r = registry(&w);
        let full = assemble(Layout::Prose, &out(), &r, &w, 10_000);
        let no_style = assemble(Layout::Prose, &out(), &r, &w, full.chars().count() - 1);
        assert!(
            !no_style.contains("35mm") && no_style.contains("Music:"),
            "{no_style}"
        );
        let tighter = assemble(Layout::Prose, &out(), &r, &w, no_style.chars().count() - 1);
        assert!(
            !tighter.contains("Music:") && tighter.contains("Gull: a grey"),
            "{tighter}"
        );
        // Gull and Tom neither speak nor act: shortened to names, Mara keeps her descriptor.
        let tight = assemble(Layout::Prose, &out(), &r, &w, 330);
        assert!(tight.contains("Mara: a wiry woman"), "{tight}");
        assert!(!tight.contains("a grey herring gull"), "{tight}");
        assert!(tight.chars().count() <= 330, "{tight}");
    }

    struct Canned(Mutex<Vec<Result<String, String>>>);
    impl Chat for Canned {
        fn complete(&self, _: &ChatReq, _: Duration) -> Result<String, String> {
            let mut q = self.0.lock().unwrap();
            if q.is_empty() {
                Err("empty".into())
            } else {
                q.remove(0)
            }
        }
    }

    fn answer(extra: &str) -> String {
        format!(
            "<think>x</think>```json\n{{\"beat_summary\":\"Mara spots a ship\",\"entity_ids\":[\"mara\",\"ghost\",\"tower\"],\
             \"new_entities\":[{{\"id\":\"ship\",\"kind\":\"prop\",\"name\":\"The ship\",\"descriptor\":\"a rusted trawler\"}},\
             {{\"id\":\"mara\",\"kind\":\"character\",\"name\":\"Mara\",\"descriptor\":\"REWRITTEN\"}}],\
             \"opening\":\"Mara stops\",\"action\":\"Mara points at the ship\",\"camera\":\"wide\",\"lighting\":\"grey\",\
             \"audio\":\"gulls\",\"music\":\"\",\"dialogue\":[]{extra}}}\n```"
        )
    }

    #[test]
    fn the_llm_names_ids_new_ids_are_accepted_and_known_ones_never_rewritten() {
        let mut sr = Showrunner::new(
            world(),
            ShowrunnerConfig {
                hedge: false,
                ..Default::default()
            },
        );
        let chat: Arc<dyn Chat> = Arc::new(Canned(Mutex::new(vec![Ok(answer(",\"cut\":false"))])));
        let t = sr.begin(
            0,
            Some(Direction {
                id: "d1".into(),
                text: "a ship appears".into(),
            }),
        );
        assert!(t.req.user.contains("NEW DIRECTION:\na ship appears"));
        assert!(t.req.user.contains("(stream is starting)"));
        let out = sr.ask(&chat, &t).unwrap();
        let e = sr.finish(&t, out);
        assert_eq!(
            e.entity_ids,
            vec!["mara", "tower", "ship"],
            "ids filtered to the registry, the ship its text names added"
        );
        assert_eq!(e.new_entities.len(), 1);
        assert_eq!(
            sr.registry.get("mara").unwrap().descriptor,
            "a wiry woman in her sixties, yellow oilskin coat"
        );
        assert!(sr.registry.has("ship"));
        assert!(e
            .record
            .prompt
            .contains("a white lighthouse on black rocks"));
        assert_eq!(e.record.direction_id.as_deref(), Some("d1"));
        // The ledger now reaches the next message, newest last.
        let next = sr.user_message(None);
        assert!(
            next.contains("[0] Mara spots a ship") && next.contains("- ship (prop, \"The ship\")"),
            "{next}"
        );
        assert!(next.contains("(none, advance the story one beat)"));
    }

    fn say(summary: &str, ids: &[&str], action: &str, cut: bool) -> Expansion {
        Expansion {
            beat_summary: summary.into(),
            entity_ids: ids.iter().map(|s| s.to_string()).collect(),
            action: action.into(),
            cut,
            ..parse_expansion(r#"{"beat_summary":"","entity_ids":[],"action":""}"#).unwrap()
        }
    }

    #[test]
    fn the_cast_and_the_place_stay_in_the_prompt_when_the_answer_forgets_the_ids() {
        let mut sr = Showrunner::new(world(), ShowrunnerConfig::default());
        let mut go = |e: Expansion| {
            let t = sr.begin(sr.ledger.len(), None);
            sr.finish(&t, e)
        };
        // Ids by name, in any case.
        let a = go(say("b", &["Mara", "the lighthouse"], "She climbs", false));
        assert_eq!(a.entity_ids, vec!["mara", "tower"]);
        // Nobody named: the take goes on with the same people in the same place.
        let a = go(say("b", &[], "She leans over the rail", false));
        assert_eq!(a.entity_ids, vec!["mara", "tower"]);
        assert!(a.record.prompt.contains("yellow oilskin coat"));
        // Named in the text only.
        let a = go(say("b", &[], "Tom steps out of the fog", false));
        assert_eq!(a.entity_ids, vec!["tom", "tower"]);
        // "Tomorrow" is not Tom; a cut carries nothing over.
        let a = go(say("b", &[], "Tomorrow's sun rises over open sea", true));
        assert!(a.entity_ids.is_empty(), "{:?}", a.entity_ids);
    }

    #[test]
    fn only_the_newest_segment_is_shown_in_full() {
        let mut sr = Showrunner::new(world(), ShowrunnerConfig::default());
        for (s, a) in [
            ("Mara climbs", "Boots ring on iron"),
            ("Mara waits", "Rain runs down the glass"),
        ] {
            let t = sr.begin(sr.ledger.len(), None);
            sr.finish(&t, say(s, &["mara"], a, false));
        }
        let m = sr.user_message(None);
        assert!(
            m.contains(
                "[0] Mara climbs\n[1] Mara waits\nRain runs down the glass\n\nNEW DIRECTION"
            ),
            "{m}"
        );
        assert!(!m.contains("Boots ring") && !m.contains("oilskin"), "{m}");
    }

    #[test]
    fn a_repeated_beat_is_asked_for_again_with_a_turn_and_without_the_old_text() {
        let beat = "Mara lifts the brass lantern above the railing";
        let json = |s: &str, a: &str| {
            Ok(json!({"beat_summary": s, "entity_ids": ["mara"], "action": a}).to_string())
        };
        let mut sr = Showrunner::new(
            world(),
            ShowrunnerConfig {
                hedge: false,
                ..Default::default()
            },
        );
        let t = sr.begin(0, None);
        sr.finish(&t, say("Mara lifts the lantern", &["mara"], beat, false));
        let t = sr.begin(1, None);
        let log = Arc::new(Log(
            Mutex::new(vec![]),
            Mutex::new(vec![
                json("Once more", &format!("{beat} again")),
                json("A boat", "Waves throw a rowboat against black rocks"),
            ]),
        ));
        let chat: Arc<dyn Chat> = log.clone();
        assert_eq!(sr.ask(&chat, &t).unwrap().beat_summary, "A boat");
        let asked = log.0.lock().unwrap().clone();
        assert_eq!(asked.len(), 2);
        // The model copies what it is shown (Qwen3-VL-4B wrote a segment word for word twice): the
        // old action is gone from the second call, and it is told what happens next.
        assert!(
            asked[0].contains(beat) && !asked[1].contains(beat),
            "{}",
            asked[1]
        );
        assert!(
            asked[1].contains("NEW DIRECTION:\n") && !asked[1].contains("(none"),
            "{}",
            asked[1]
        );
        // The owner's direction stays in front of the turn, and a third repeat stands.
        let d = Direction {
            id: "d1".into(),
            text: "the storm breaks".into(),
        };
        let t2 = sr.begin(1, Some(d));
        let log = Arc::new(Log(
            Mutex::new(vec![]),
            Mutex::new((0..3).map(|_| json("Once more", beat)).collect()),
        ));
        let chat2: Arc<dyn Chat> = log.clone();
        assert_eq!(sr.ask(&chat2, &t2).unwrap().beat_summary, "Once more");
        let asked = log.0.lock().unwrap().clone();
        assert_eq!(asked.len(), 3);
        assert!(asked[2].contains("NEW DIRECTION:\nthe storm breaks\n"));
        assert_ne!(asked[1], asked[2]);
        // The second call fails: the first answer is still better than a fallback.
        let chat: Arc<dyn Chat> = Arc::new(Canned(Mutex::new(vec![
            json("Once more", beat),
            Err("HTTP 503".into()),
        ])));
        assert_eq!(sr.ask(&chat, &t).unwrap().beat_summary, "Once more");
    }

    #[test]
    fn every_string_and_list_the_llm_writes_is_bounded_under_max_tokens() {
        // The most characters a value can take, or None where nothing bounds it.
        fn most(v: &Value) -> Option<u64> {
            if v.get("enum").is_some() || v["type"] == "boolean" {
                return Some(12);
            }
            match v["type"].as_str()? {
                "string" => v["maxLength"].as_u64().filter(|n| *n <= 2000),
                "array" => Some(v["maxItems"].as_u64()? * (most(&v["items"])? + 4)),
                "object" => v["properties"]
                    .as_object()?
                    .iter()
                    .map(|(k, p)| Some(most(p)? + k.len() as u64 + 8))
                    .sum(),
                _ => None,
            }
        }
        let chars = most(&output_schema()["schema"]).expect("a field without a limit");
        // English prose is over 3 characters a token.
        assert!(chars < u64::from(MAX_TOKENS) * 3, "{chars}");
    }

    #[test]
    fn a_direction_that_falls_back_keeps_the_descriptors() {
        let mut sr = Showrunner::new(world(), ShowrunnerConfig::default());
        let t = sr.begin(0, None);
        sr.finish(&t, say("b", &["mara", "tower"], "She climbs", false));
        let t = sr.begin(
            1,
            Some(Direction {
                id: "d".into(),
                text: "Tom arrives by boat".into(),
            }),
        );
        let p = sr.fallback(&t).record.prompt;
        assert!(
            p.starts_with("a white lighthouse on black rocks.")
                && p.contains("navy peacoat")
                && p.contains("Tom arrives by boat"),
            "{p}"
        );
        sr.cfg.max_prompt_chars = 60;
        assert!(sr
            .fallback(&t)
            .record
            .prompt
            .contains("Tom arrives by boat"));
    }

    /// The showrunner against a real llama-server: `LLAMA_BASE=http://127.0.0.1:8080
    /// STORY_WORLD=world.json cargo test live_showrunner -- --ignored --nocapture`.
    #[test]
    #[ignore = "needs a llama-server"]
    fn live_showrunner() {
        let chat: Arc<dyn Chat> = Arc::new(LlamaChat {
            base: std::env::var("LLAMA_BASE").expect("LLAMA_BASE"),
            model: up::ALIAS.into(),
        });
        let w = std::env::var("STORY_WORLD").map_or_else(
            |_| world(),
            |f| serde_json::from_str(&std::fs::read_to_string(f).unwrap()).unwrap(),
        );
        let n = std::env::var("STORY_SEGMENTS").map_or(12, |n| n.parse().unwrap());
        let mut sr = Showrunner::new(
            w,
            ShowrunnerConfig {
                hedge: false,
                timeout: Duration::from_secs(600),
                ..Default::default()
            },
        );
        let (mut failed, mut repeats) = (0, 0);
        for i in 0..n {
            let t = sr.begin(i, None);
            let t0 = Instant::now();
            match sr.ask(&chat, &t) {
                Ok(out) => {
                    let again = sr.repeated(&out).map(|s| s.index);
                    repeats += again.is_some() as usize;
                    let e = sr.finish(&t, out);
                    println!(
                        "[{i}] {:.0} s repeats {again:?} {:?} | {}\n    {}",
                        t0.elapsed().as_secs_f64(),
                        e.entity_ids,
                        e.record.summary,
                        e.record.action
                    );
                }
                Err(why) => {
                    failed += 1;
                    println!("[{i}] FAILED {why}");
                }
            }
        }
        println!("{n} segments, {failed} failed, {repeats} repeat a recent one");
        assert_eq!(failed, 0);
    }

    #[test]
    fn the_cut_flag_and_a_missing_optional_field_parse() {
        let o = parse_expansion(&answer(",\"cut\":true")).unwrap();
        assert!(o.cut);
        // A small model that leaves `music`, `opening` and `cut` out still parses.
        let o = parse_expansion(r#"{"beat_summary":"b","entity_ids":[],"action":"a"}"#).unwrap();
        assert!(!o.cut && o.music.is_empty() && o.opening.is_empty());
        assert!(parse_expansion("no json here").is_err());
    }

    #[test]
    fn a_failed_call_falls_back_to_the_direction_then_the_last_prompt_then_the_premise() {
        let mut sr = Showrunner::new(
            world(),
            ShowrunnerConfig {
                hedge: false,
                ..Default::default()
            },
        );
        let t = sr.begin(
            0,
            Some(Direction {
                id: "d".into(),
                text: "the storm breaks".into(),
            }),
        );
        let f = sr.fallback(&t);
        assert_eq!(
            f.record.prompt,
            "the storm breaks 35mm film, muted teal palette"
        );
        assert!(sr.ledger.is_empty(), "a fallback records nothing");
        let t = sr.begin(0, None);
        assert!(sr
            .fallback(&t)
            .record
            .prompt
            .starts_with("A lighthouse keeper"));
        let chat: Arc<dyn Chat> = Arc::new(Canned(Mutex::new(vec![Ok(answer(""))])));
        let out = sr.ask(&chat, &t).unwrap();
        let first = sr.finish(&t, out).record.prompt;
        let t = sr.begin(1, None);
        assert_eq!(
            sr.fallback(&t).record.prompt,
            format!("{first} 35mm film, muted teal palette")
                .chars()
                .take(1800)
                .collect::<String>()
        );
    }

    #[test]
    fn hedging_takes_the_first_valid_answer_and_reports_the_last_failure() {
        let chat: Arc<dyn Chat> = Arc::new(Canned(Mutex::new(vec![
            Ok("garbage".into()),
            Ok(answer("")),
        ])));
        let sr = Showrunner::new(world(), ShowrunnerConfig::default());
        let t = sr.begin(0, None);
        assert!(hedged(&chat, 2, Duration::from_secs(5), t.req.clone()).is_ok());
        let chat: Arc<dyn Chat> = Arc::new(Canned(Mutex::new(vec![
            Err("HTTP 503".into()),
            Err("HTTP 503".into()),
        ])));
        assert_eq!(
            hedged(&chat, 2, Duration::from_secs(5), t.req).unwrap_err(),
            "HTTP 503"
        );
    }

    struct Log(Mutex<Vec<String>>, Mutex<Vec<Result<String, String>>>);
    impl Chat for Log {
        fn complete(&self, req: &ChatReq, _: Duration) -> Result<String, String> {
            self.0.lock().unwrap().push(req.user.clone());
            let mut q = self.1.lock().unwrap();
            if q.is_empty() {
                Err("empty".into())
            } else {
                q.remove(0)
            }
        }
    }

    #[test]
    fn a_premise_over_the_budget_is_digested_piece_by_piece_and_once_more_when_still_over() {
        let long = format!(
            "{}\n\n{}\n\n{}",
            "a".repeat(20_000),
            "b".repeat(20_000),
            "c".repeat(100)
        );
        let pieces = split_pieces(&long, DIGEST_PIECE_CHARS);
        assert_eq!(
            pieces.len(),
            2,
            "cut at a blank line: {:?}",
            pieces.iter().map(|p| p.len()).collect::<Vec<_>>()
        );
        assert!(pieces[0].chars().all(|c| c == 'a') && pieces[1].starts_with('b'));
        assert_eq!(split_pieces("short", 100), vec!["short"]);
        // Two pieces, each digested to 400 characters; the join fits a 1000-character budget: two calls.
        let chat: Arc<dyn Chat> = Arc::new(Log(
            Mutex::new(vec![]),
            Mutex::new(vec![
                Ok("<think>x</think>".to_string() + &"x".repeat(400)),
                Ok("y".repeat(400)),
            ]),
        ));
        let (d, rep) = digest_premise(&chat, &long, 1000, Duration::from_secs(5));
        assert_eq!((rep.calls, rep.fallback, rep.chars_in), (2, false, 40_104));
        assert_eq!(d.len(), 802);
        // Still over the budget: one more call over the joined pieces.
        let chat: Arc<dyn Chat> = Arc::new(Log(
            Mutex::new(vec![]),
            Mutex::new(vec![
                Ok("x".repeat(400)),
                Ok("y".repeat(400)),
                Ok("z".repeat(300)),
            ]),
        ));
        let (d, rep) = digest_premise(&chat, &long, 500, Duration::from_secs(5));
        assert_eq!((rep.calls, d.as_str()), (3, "z".repeat(300).as_str()));
    }

    #[test]
    fn a_failed_digest_falls_back_to_the_premise_head_and_the_digest_reaches_the_message() {
        let long = "word ".repeat(10_000);
        let chat: Arc<dyn Chat> = Arc::new(Log(
            Mutex::new(vec![]),
            Mutex::new(vec![Err("HTTP 503".into())]),
        ));
        let (d, rep) = digest_premise(&chat, &long, 2000, Duration::from_secs(5));
        assert!(
            rep.fallback && rep.error.as_deref() == Some("HTTP 503") && d.chars().count() <= 2100,
            "{rep:?}"
        );
        let mut w = world();
        w.premise = long.clone();
        let mut sr = Showrunner::new(
            w,
            ShowrunnerConfig {
                premise_budget_chars: 2000,
                ..Default::default()
            },
        );
        assert!(sr.needs_digest());
        sr.digest = Some("SERIES BIBLE: Mara keeps the light.".into());
        assert!(!sr.needs_digest());
        assert!(sr
            .user_message(None)
            .starts_with("WORLD BIBLE:\nSERIES BIBLE: Mara keeps the light."));
    }

    #[test]
    fn a_long_premise_is_cut_at_a_paragraph_and_the_world_is_validated() {
        let p = format!("{}\n\n{}", "a".repeat(400), "b".repeat(400));
        let cut = fit_premise(&p, 600);
        assert!(
            cut.starts_with(&"a".repeat(400))
                && !cut.contains('b')
                && cut.contains("premise continues")
        );
        assert_eq!(fit_premise("short", 600), "short");
        assert!(world().validate().is_ok());
        let mut w = world();
        w.entities[0].id = "Bad Id".into();
        assert!(w.validate().unwrap_err().contains("a-z 0-9"));
        let mut w = world();
        w.entities.push(w.entities[0].clone());
        assert!(w.validate().unwrap_err().contains("duplicate"));
        let mut w = world();
        w.premise = String::new();
        assert!(w.validate().is_err());
    }
}
