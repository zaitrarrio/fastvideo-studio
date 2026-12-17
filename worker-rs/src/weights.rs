//! Weights resolver: volume → stage dir → R2 / https fetch, and the symlink
//! root `/workspace/w` every recipe is written against.
//!
//! Catalog `trees` entries (catalog.json `trees.note`):
//! - `weights/<tree>` and `h3-rs/<sub>`: paths relative to the volume
//!   (`/runpod-volume/weights/<tree>`, `/runpod-volume/h3-rs/<sub>`). A path may
//!   name a file inside a tree (`weights/auxiliary/tae/taeh3.safetensors`).
//!   Missing from the volume, a `weights/<tree>` is fetched from the R2 weights
//!   store (`fv-weights`, `weights/<dest>/<rev>/…` + `manifests/<dest>/<rev>.json`)
//!   through weights-rs (`fetch_objects`: presigned GETs in 64 MiB ranges over
//!   one pool, written in place and recorded so a rerun costs the missing
//!   ranges, the manifest's SHA-256 checked before the rename, slow GETs cut);
//!   [`WeightsResolver::download`] is the live progress the pod's `/warm` and
//!   `/health` report.
//! - `r2:<bucket>/<prefix>=<name>`: fetched to the stage dir on first use. A
//!   prefix of the weights store resolves its `<rev>` through the manifest.
//! - `https:<host>/<path>=<name>`: one file, fetched on first use.
//!
//! `stage` entries follow h3-rs `scripts/runpod/make_boot.py`'s `stage TREE
//! [SUB...]`: copy the tree (or only SUB directories, the rest symlinked back
//! to the volume) onto the container disk with 8 parallel `cp --update=none`,
//! verify every file's size, then point `/workspace/w/TREE` at the copy.
//!
//! The volume is add-only and this module never writes under it.

use crate::errors::{JobError, JobResult};
use crate::py::{dumps, realpath};
use crate::r2::ObjectStore;
use crate::{now_s, EnvMap, Log};
use serde_json::{json, Map, Value};
use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

pub const STAGE_PARALLEL: usize = 8;
/// Concurrent ranges of an R2 fetch (weights-rs measured `-j 32` filling a 5.4 Gb/s
/// link, `-j 64` slower: `docs/runs/2026-11-25-vast-r2-curl-vs-weights` there).
pub const FETCH_JOBS: usize = 32;
/// Presigned GETs of a fetch live this long: a 130 GB tree at 0.1 GB/s is 22 minutes.
pub const PRESIGN_S: u64 = 12 * 3600;
pub const COMPLETE_MARKER: &str = ".complete";
pub const REVISION_MARKER: &str = ".fv-revision";
/// files this worker fetched (subset fetches)
pub const STUDIO_FILES_MARKER: &str = ".studio-files";

/// One R2 fetch in flight (or the last one), what `/warm/<model>` and `/health` show
/// as the `downloading` phase: the tree, its files and bytes still to move when the
/// fetch started, what has arrived since, the file being written. Bytes of ranges a
/// previous attempt already recorded are not counted again, so a resumed fetch can
/// finish short of `bytes` (`done` says it is over).
#[derive(Debug)]
pub struct Download {
    pub tree: String,
    pub files: usize,
    pub bytes: u64,
    pub files_done: AtomicUsize,
    pub bytes_done: AtomicU64,
    pub started: f64,
    pub finished: Mutex<Option<f64>>,
    pub file: Mutex<String>,
    pub phase: Mutex<&'static str>,
    pub error: Mutex<Option<String>>,
}

impl Download {
    pub fn snapshot(&self) -> Value {
        let now = now_s();
        let finished = *self.finished.lock().unwrap();
        let bytes_done = self.bytes_done.load(Ordering::Relaxed);
        let elapsed = finished.unwrap_or(now) - self.started;
        let rate = if elapsed > 0.0 { bytes_done as f64 / elapsed } else { 0.0 };
        let left = self.bytes.saturating_sub(bytes_done);
        json!({
            "tree": self.tree,
            "files": self.files,
            "files_done": self.files_done.load(Ordering::Relaxed),
            "bytes": self.bytes,
            "bytes_done": bytes_done,
            "file": *self.file.lock().unwrap(),
            "phase": *self.phase.lock().unwrap(),
            "elapsed_s": crate::py::round_to(elapsed, 1),
            "rate_bps": rate.round(),
            "eta_s": if finished.is_none() && rate > 0.0 { json!((left as f64 / rate).round()) } else { Value::Null },
            "done": finished.is_some(),
            "error": *self.error.lock().unwrap(),
        })
    }
}

/// One object to fetch: where it is, where it goes, its size and (when the
/// manifest has one) its SHA-256.
struct Fetch {
    src: String,
    dest: PathBuf,
    size: u64,
    sha256: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Roots {
    pub volume: PathBuf,
    pub volume_weights: PathBuf,
    pub volume_extras: PathBuf,
    pub stage_dir: PathBuf,
    pub link_root: PathBuf,
}

impl Default for Roots {
    fn default() -> Self {
        Roots {
            volume: "/runpod-volume".into(),
            volume_weights: "/runpod-volume/weights".into(),
            volume_extras: "/runpod-volume/h3-rs".into(),
            stage_dir: "/workspace/stage".into(),
            link_root: "/workspace/w".into(),
        }
    }
}

impl Roots {
    pub fn from_catalog(trees: &Map<String, Value>, env: &EnvMap) -> Roots {
        let pick = |var: &str, key: &str, default: &str| -> PathBuf {
            env.get(var)
                .filter(|v| !v.is_empty())
                .cloned()
                .unwrap_or_else(|| {
                    trees
                        .get(key)
                        .and_then(|v| v.as_str())
                        .unwrap_or(default)
                        .to_string()
                })
                .into()
        };
        Roots {
            volume: pick("STUDIO_VOLUME", "volume", "/runpod-volume"),
            volume_weights: pick(
                "STUDIO_VOLUME_WEIGHTS",
                "volume_weights",
                "/runpod-volume/weights",
            ),
            volume_extras: pick(
                "STUDIO_VOLUME_EXTRAS",
                "volume_extras",
                "/runpod-volume/h3-rs",
            ),
            stage_dir: pick("STUDIO_STAGE_DIR", "stage_dir", "/workspace/stage"),
            link_root: pick("STUDIO_LINK_ROOT", "link_root", "/workspace/w"),
        }
    }
}

/// A parsed catalog `trees` entry.
#[derive(Debug, Clone, PartialEq)]
pub struct TreeEntry {
    /// volume | r2 | https
    pub kind: String,
    /// volume-relative path, `bucket/prefix`, or `host/path`
    pub source: String,
    /// the path under the link root
    pub name: String,
    /// `#sha256:<hex>` on an https entry: the file's digest, checked after
    /// the fetch (huggingface.co's LFS `oid` is this value).
    pub sha256: Option<String>,
}

impl TreeEntry {
    pub fn parse(entry: &str) -> Result<TreeEntry, String> {
        let t = |k: &str, s: &str, n: &str| TreeEntry {
            kind: k.into(),
            source: s.into(),
            name: n.into(),
            sha256: None,
        };
        if let Some(rest) = entry.strip_prefix("r2:") {
            let (src, name) = rest
                .split_once('=')
                .ok_or_else(|| format!("unknown tree entry {}", crate::py::py_str_repr(entry)))?;
            return Ok(t("r2", src.trim_matches('/'), name.trim_matches('/')));
        }
        if let Some(rest) = entry.strip_prefix("https:") {
            let (src, name) = rest
                .split_once('=')
                .ok_or_else(|| format!("unknown tree entry {}", crate::py::py_str_repr(entry)))?;
            let (name, sha256) = match name.rsplit_once('#') {
                Some((n, tag)) => {
                    let hex = tag.strip_prefix("sha256:").ok_or_else(|| {
                        format!("unknown tree entry {}", crate::py::py_str_repr(entry))
                    })?;
                    if hex.len() != 64 || !hex.chars().all(|c| c.is_ascii_hexdigit()) {
                        return Err(format!(
                            "tree entry {}: sha256 must be 64 hex digits",
                            crate::py::py_str_repr(entry)
                        ));
                    }
                    (n, Some(hex.to_ascii_lowercase()))
                }
                None => (name, None),
            };
            let mut e = t("https", src.trim_matches('/'), name.trim_matches('/'));
            e.sha256 = sha256;
            return Ok(e);
        }
        if let Some(rest) = entry.strip_prefix("weights/") {
            // `weights/<tree>=<name>`: the tree under another link name (the
            // volume's Trim ComfyUI file is fv-serve's `fasth3-trim-8step-nvfp4`).
            return Ok(match rest.split_once('=') {
                Some((src, name)) => t("volume", &format!("weights/{src}"), name),
                None => t("volume", entry, rest),
            });
        }
        if entry.starts_with("h3-rs/") {
            return Ok(t("volume", entry, entry));
        }
        Err(format!(
            "unknown tree entry {}",
            crate::py::py_str_repr(entry)
        ))
    }
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct TreeStatus {
    pub entry: String,
    pub name: String,
    pub volume: bool,
    pub staged: bool,
    pub fetched: bool,
    pub linked: bool,
    pub note: String,
}

impl TreeStatus {
    pub fn to_json(&self) -> Value {
        json!({"entry": self.entry, "name": self.name, "volume": self.volume, "staged": self.staged, "fetched": self.fetched, "linked": self.linked, "note": self.note})
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct EnsureReport {
    pub stage_s: f64,
    pub fetched: Vec<String>,
    pub staged: Vec<String>,
    /// Staged trees removed from the container disk to make room (names
    /// under the stage dir), least recently used first.
    pub evicted: Vec<String>,
}

/// Touched in a staged tree (or beside a fetched file) each time a model
/// uses it: the eviction order under disk pressure.
pub const LAST_USED_MARKER: &str = ".last-used";

/// Bytes kept free on the container disk after staging: job directories,
/// part files, the engines' own scratch.
pub const STAGE_RESERVE_BYTES: u64 = 8 << 30;
/// The largest volume tree a model without `stage` entries has copied to the container disk on
/// its own (`auto_stage`): a larger one (all of `h3-base`) stays on the volume, where only a
/// catalog `stage` entry naming its parts moves it.
pub const AUTO_STAGE_MAX_BYTES: u64 = 100 << 30;

/// Free bytes on the filesystem holding `path` (`df`): None when unknown.
pub fn disk_free_bytes(path: &Path) -> Option<u64> {
    let out = std::process::Command::new("df")
        .arg("-B1")
        .arg("--output=avail")
        .arg(path)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    text.lines().last()?.trim().parse().ok()
}

pub struct WeightsResolver {
    pub roots: Roots,
    pub store: Option<Arc<dyn ObjectStore>>,
    pub weights_bucket: String,
    pub log: Log,
    /// tests: never copy
    pub dry_run: bool,
    /// tests: `http` against a local server
    pub https_scheme: String,
    /// Free bytes on the stage disk (tests: a fake disk of fixed size).
    pub disk_free: Arc<dyn Fn(&Path) -> Option<u64> + Send + Sync>,
    /// Bytes kept free after staging (`STAGE_RESERVE_BYTES`; tests: 0).
    pub stage_reserve: u64,
    /// A model that names no `stage` entries has its volume trees copied to the container disk
    /// anyway (`STUDIO_AUTO_STAGE=0` turns it off), each up to `auto_stage_max` bytes.
    pub auto_stage: bool,
    pub auto_stage_max: u64,
    /// The parts of a tree over that limit that are staged on their own (catalog
    /// `trees.parts`).
    pub tree_parts: HashMap<String, Vec<String>>,
    /// The R2 fetch in flight, or the last one (`download_snapshot`).
    pub download: Arc<Mutex<Option<Arc<Download>>>>,
}

/// `dir` holds nothing but (directories of) symlinks, each to a path `target` has too: linking
/// `dir -> target` loses nothing. A nested link need not resolve into `target` itself: a part
/// staged on its own points at its copy on the container disk while the whole tree's link goes
/// to the volume (or the other way round), and it is the same file either way.
fn nested_links_only(dir: &Path, target: &Path) -> bool {
    fn walk(dir: &Path, target: &Path) -> bool {
        let Ok(rd) = std::fs::read_dir(dir) else { return false };
        for e in rd.flatten() {
            let p = e.path();
            let t = target.join(e.file_name());
            if is_symlink(&p) {
                if !exists(&t) {
                    return false;
                }
            } else if p.is_dir() {
                if !walk(&p, &t) {
                    return false;
                }
            } else {
                return false;
            }
        }
        true
    }
    target.is_dir() && walk(dir, target)
}

/// Every nested link of `dir` resolves to the same place inside `target`.
fn nested_links_into(dir: &Path, target: &Path) -> bool {
    let Ok(rd) = std::fs::read_dir(dir) else { return false };
    rd.flatten().all(|e| {
        let (p, t) = (e.path(), target.join(e.file_name()));
        if is_symlink(&p) {
            realpath(&p) == realpath(&t)
        } else {
            p.is_dir() && nested_links_into(&p, &t)
        }
    })
}

/// Give `dir` (real directories of links) a link for each entry of `target` it lacks.
fn fill_links(dir: &Path, target: &Path) -> std::io::Result<()> {
    for e in std::fs::read_dir(target)?.flatten() {
        let d = dir.join(e.file_name());
        if is_symlink(&d) {
            continue;
        }
        if d.is_dir() {
            if e.path().is_dir() {
                fill_links(&d, &e.path())?;
            }
        } else if !exists(&d) {
            std::os::unix::fs::symlink(e.path(), &d)?;
        }
    }
    Ok(())
}

fn is_symlink(p: &Path) -> bool {
    std::fs::symlink_metadata(p)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
}

fn exists(p: &Path) -> bool {
    p.exists() // follows symlinks, as `Path.exists()` does
}

fn under(p: &Path, root: &Path) -> bool {
    p.starts_with(root)
}

/// `[p for p in s.rglob("*") if p.is_file()]`: symlinked directories are not followed.
fn files_under(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    let mut entries: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
    entries.sort();
    for p in entries {
        if p.is_file() {
            out.push(p);
        } else if p.is_dir() && !is_symlink(&p) {
            files_under(&p, out);
        }
    }
}

impl WeightsResolver {
    pub fn new(
        roots: Roots,
        store: Option<Arc<dyn ObjectStore>>,
        log: Log,
        dry_run: bool,
    ) -> WeightsResolver {
        WeightsResolver {
            roots,
            store,
            weights_bucket: "fv-weights".into(),
            log,
            dry_run,
            https_scheme: "https".into(),
            disk_free: Arc::new(disk_free_bytes),
            stage_reserve: STAGE_RESERVE_BYTES,
            auto_stage: true,
            auto_stage_max: AUTO_STAGE_MAX_BYTES,
            tree_parts: HashMap::new(),
            download: Arc::new(Mutex::new(None)),
        }
    }

    /// The fetch in flight (`done: false`) or the last one, for `/warm` and `/health`.
    pub fn download_snapshot(&self) -> Option<Value> {
        self.download.lock().unwrap().as_ref().map(|d| d.snapshot())
    }

    /// Whether an R2 fetch is running now.
    pub fn downloading(&self) -> bool {
        self.download
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|d| d.finished.lock().unwrap().is_none())
    }

    // ---- status ------------------------------------------------------------

    /// Every tree a model names (its `trees` and the trees of its `stage` entries) still
    /// linked under the link root: no fetch, no copy, one `stat` per tree. A finished warm-up
    /// stays ready while this holds; an evicted staged copy leaves a dangling link, so it
    /// does not. A malformed entry is "not present" (the warm-up that follows reports it).
    pub fn model_present(&self, trees: &[String], stage: &[String]) -> bool {
        let linked = |name: &str| !name.is_empty() && exists(&self.roots.link_root.join(name));
        trees.iter().all(|e| {
            TreeEntry::parse(e)
                .map(|t| linked(&t.name))
                .unwrap_or(false)
        }) && stage
            .iter()
            .all(|s| linked(s.split_once(':').map(|(t, _)| t).unwrap_or(s)))
    }

    pub fn status(&self, entry: &str) -> Result<TreeStatus, String> {
        let t = TreeEntry::parse(entry)?;
        let mut st = TreeStatus {
            entry: entry.into(),
            name: t.name.clone(),
            ..Default::default()
        };
        let vol = self.volume_path(&t);
        st.volume = vol.map(|v| exists(&v)).unwrap_or(false);
        let staged = self.roots.stage_dir.join(&t.name);
        st.staged = if staged.is_dir() {
            exists(&staged) && exists(&staged.join(COMPLETE_MARKER))
        } else {
            staged.is_file()
        };
        st.fetched = exists(&staged) && t.kind != "volume";
        st.linked = exists(&self.roots.link_root.join(&t.name));
        Ok(st)
    }

    // ---- ensure --------------------------------------------------------------

    /// Every tree present and linked, then the stage entries copied.
    /// Every tree present and linked, then the stage entries copied. When
    /// the container disk cannot hold the copies, staged trees of other
    /// models go first, least recently used first (`before_evict` runs once
    /// before the first removal: the worker stops its sidecars, whose open
    /// files would otherwise keep the space). A 300 GB pod disk holds three
    /// or four H3 recipes: the fifth model used to fail with ENOSPC
    /// (2026-12-05, `docs/runs/2026-12-05-runpod-6000s-every-model`).
    pub fn ensure_model(
        &self,
        trees: &[String],
        stage: &[String],
        progress: Option<&dyn Fn(&str)>,
        before_evict: Option<&dyn Fn()>,
    ) -> JobResult<EnsureReport> {
        let t0 = now_s();
        let mut fetched = Vec::new();
        let mut staged = Vec::new();
        for entry in trees {
            if let Some(p) = progress {
                p(&format!("weights: {entry}"));
            }
            if self.ensure_tree(entry)? {
                fetched.push(entry.clone());
            }
        }
        // What this model keeps on the container disk: its trees (fetched
        // ones live there) and the trees it stages.
        let mut keep: Vec<String> = trees
            .iter()
            .filter_map(|e| TreeEntry::parse(e).ok())
            .map(|t| t.name)
            .collect();
        keep.extend(
            stage
                .iter()
                .map(|s| s.split_once(':').map(|(t, _)| t).unwrap_or(s).to_string()),
        );
        let need: u64 = stage.iter().map(|s| self.stage_missing_bytes(s)).sum();
        let mut evicted = if need > 0 {
            self.make_disk_room(need, &keep, progress, before_evict)?
        } else {
            Vec::new()
        };
        for s in stage {
            if let Some(p) = progress {
                p(&format!("staging {s}"));
            }
            if self.stage(s)? {
                staged.push(s.clone());
            }
        }
        // A model with no `stage` entries: its volume trees are copied anyway. The volume is a
        // network filesystem the loaders page at ~0.2 GB/s and `cp` reads at 2-3 GB/s in
        // parallel, so a model loaded straight from it spent minutes in the load (wan14b:
        // 361 s for its first job, ltx-rs 410-447 s for every job, 2026-12-12). This is an
        // optimisation only: whatever cannot be staged stays linked to the volume, as before.
        if stage.is_empty() && self.auto_stage && !self.dry_run {
            let units = self.auto_units(trees);
            let need: u64 = units.iter().map(|(_, missing)| *missing).sum();
            let room = if need > 0 {
                self.make_disk_room(need, &keep, progress, before_evict)
            } else {
                Ok(Vec::new())
            };
            match room {
                Ok(e) => {
                    evicted.extend(e);
                    for (name, _) in &units {
                        if let Some(p) = progress {
                            p(&format!("staging {name}"));
                        }
                        match self.stage_unit(name) {
                            Ok(true) => staged.push(name.clone()),
                            Ok(false) => {}
                            Err(e) => (self.log)(&format!("auto-stage {name}: left on the volume ({e:#})")),
                        }
                    }
                }
                Err(e) => (self.log)(&format!("auto-stage: left on the volume ({})", e.message)),
            }
        }
        for name in &keep {
            self.touch_last_used(name);
        }
        Ok(EnsureReport {
            stage_s: crate::py::round_to(now_s() - t0, 3),
            fetched,
            staged,
            evicted,
        })
    }

    /// Bytes `stage(spec)` would still copy: the files of its subs that are
    /// missing from the staged copy or there at another size.
    fn stage_missing_bytes(&self, spec: &str) -> u64 {
        let (tree, subs_s) = spec.split_once(':').unwrap_or((spec, ""));
        let Some(src) = self.resolve_source_dir(tree) else {
            return 0;
        };
        let dst = self.roots.stage_dir.join(tree);
        if realpath(&src) == realpath(&dst) {
            return 0;
        }
        let subs: Vec<String> = if subs_s.is_empty() {
            std::fs::read_dir(&src)
                .map(|rd| {
                    rd.flatten()
                        .map(|e| e.file_name().to_string_lossy().into_owned())
                        .filter(|n| !n.starts_with(".."))
                        .collect()
                })
                .unwrap_or_default()
        } else {
            subs_s.split(',').filter(|s| !s.is_empty()).map(str::to_string).collect()
        };
        let mut need = 0u64;
        for sub in subs {
            let s = src.join(&sub);
            let mut files = Vec::new();
            if s.is_file() {
                files.push(s.clone());
            } else if s.is_dir() {
                files_under(&s, &mut files);
            }
            for f in files {
                let Ok(size) = std::fs::metadata(&f).map(|m| m.len()) else {
                    continue;
                };
                let d = dst.join(f.strip_prefix(&src).unwrap());
                let have = std::fs::metadata(&d).ok().filter(|m| m.is_file()).map(|m| m.len());
                if have != Some(size) {
                    need += size;
                }
            }
        }
        need
    }

    /// The volume entries of `trees` to stage on their own, as (name, bytes still to copy): each
    /// tree, sub-tree or file a model names that is on the volume under its own name and no
    /// larger than `auto_stage_max`. A renamed entry (`weights/a=b`) and one that is not on the
    /// volume (an R2 fetch is on the container disk already) are left as they are.
    pub fn auto_units(&self, trees: &[String]) -> Vec<(String, u64)> {
        let mut queue: std::collections::VecDeque<String> = Default::default();
        for entry in trees {
            let Ok(t) = TreeEntry::parse(entry) else { continue };
            if t.kind != "volume" || queue.contains(&t.name) {
                continue;
            }
            let Some(src) = self.volume_path(&t) else { continue };
            // Under its own name only: staging keys the copy and the link by the name.
            if exists(&src) && self.unit_source(&t.name).map(|p| realpath(&p)) == Some(realpath(&src)) {
                queue.push_back(t.name);
            }
        }
        let mut out: Vec<(String, u64)> = Vec::new();
        while let Some(name) = queue.pop_front() {
            let Some(src) = self.unit_source(&name) else { continue };
            let dst = self.roots.stage_dir.join(&name);
            let mut files = Vec::new();
            if src.is_file() {
                files.push(src.clone());
            } else {
                files_under(&src, &mut files);
            }
            let (mut total, mut missing) = (0u64, 0u64);
            for f in &files {
                let Ok(size) = std::fs::metadata(f).map(|m| m.len()) else { continue };
                total += size;
                let d = if src.is_file() { dst.clone() } else { dst.join(f.strip_prefix(&src).unwrap()) };
                let have = std::fs::metadata(&d).ok().filter(|m| m.is_file()).map(|m| m.len());
                if have != Some(size) {
                    missing += size;
                }
            }
            if total == 0 {
                continue;
            }
            if total > self.auto_stage_max {
                // Too large whole: the parts the catalog names for it (`trees.parts`: what the
                // engines load of `h3-base`), each under the same limit; the rest stays linked
                // to the volume.
                match self.tree_parts.get(&name) {
                    Some(parts) => {
                        for p in parts {
                            let part = format!("{name}/{p}");
                            if !queue.contains(&part) && !out.iter().any(|(n, _)| *n == part) {
                                queue.push_back(part);
                            }
                        }
                    }
                    None => (self.log)(&format!(
                        "auto-stage {name}: {:.0} GB is over the {:.0} GB limit, left on the volume (name its parts in the catalog's `trees.parts` or a `stage` entry)",
                        total as f64 / 1e9,
                        self.auto_stage_max as f64 / 1e9
                    )),
                }
                continue;
            }
            if !out.iter().any(|(n, _)| *n == name) {
                out.push((name, missing));
            }
        }
        out
    }

    /// Every entry of `trees` is on the volume or already on the container disk: a model
    /// that could use them will not have to fall back.
    pub fn trees_available(&self, trees: &[String]) -> bool {
        trees.iter().all(|e| {
            TreeEntry::parse(e).is_ok_and(|t| {
                self.volume_path(&t).is_some_and(|p| exists(&p)) || exists(&self.roots.stage_dir.join(&t.name))
            })
        })
    }

    /// Where a unit of that name lives on the volume: a directory or a file.
    fn unit_source(&self, name: &str) -> Option<PathBuf> {
        let p = self.roots.volume_weights.join(name);
        if exists(&p) {
            return Some(p);
        }
        let p = self.roots.volume_extras.join(name.strip_prefix("h3-rs/")?);
        exists(&p).then_some(p)
    }

    /// Copy one unit (`auto_units`) to the container disk and point its link at the copy: a
    /// directory through `stage`, a single file here. True when something was copied.
    fn stage_unit(&self, name: &str) -> anyhow::Result<bool> {
        let src = self
            .unit_source(name)
            .ok_or_else(|| anyhow::anyhow!("{name} is not on the volume"))?;
        if src.is_dir() {
            return Ok(self.stage(name)?);
        }
        let dst = self.roots.stage_dir.join(name);
        let t0 = now_s();
        if let Some(parent) = dst.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let copied = self.copy_parallel(&[(src.clone(), dst.clone())])?;
        let size = std::fs::metadata(&src)?.len();
        if std::fs::metadata(&dst).map(|m| m.len()).ok() != Some(size) {
            anyhow::bail!("{name}: wrong size after the copy");
        }
        if copied > 0 {
            let dt = (now_s() - t0).max(1e-6);
            (self.log)(&format!("staged {name}: {size} bytes in {dt:.1} s ({:.0} MB/s)", size as f64 / dt / 1e6));
        }
        self.link(&self.roots.link_root.join(name), &dst)?;
        Ok(copied > 0)
    }

    /// The staged trees and fetched files on the container disk, as (name
    /// under the stage dir, path, last use). A directory that holds only
    /// other directories or links (`h3-rs/`, `h3-turbo-fl2v/`) is a group:
    /// its children are the candidates.
    fn staged_candidates(&self) -> Vec<(String, PathBuf, std::time::SystemTime)> {
        fn last_used(p: &Path) -> std::time::SystemTime {
            let marker = if p.is_dir() {
                p.join(LAST_USED_MARKER)
            } else {
                PathBuf::from(format!("{}{}", p.display(), LAST_USED_MARKER))
            };
            std::fs::metadata(&marker)
                .or_else(|_| std::fs::symlink_metadata(p))
                .and_then(|m| m.modified())
                .unwrap_or(std::time::UNIX_EPOCH)
        }
        fn is_group(p: &Path) -> bool {
            if !p.is_dir() || p.join(COMPLETE_MARKER).exists() {
                return false;
            }
            let Ok(rd) = std::fs::read_dir(p) else {
                return false;
            };
            let mut any = false;
            for e in rd.flatten() {
                any = true;
                let ft = e.file_type();
                if ft.map(|t| t.is_file()).unwrap_or(true) {
                    return false;
                }
            }
            any
        }
        let mut out = Vec::new();
        let Ok(rd) = std::fs::read_dir(&self.roots.stage_dir) else {
            return out;
        };
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            if name.ends_with(LAST_USED_MARKER) || name.ends_with(".part") {
                continue;
            }
            let p = e.path();
            if is_group(&p) {
                if let Ok(rd2) = std::fs::read_dir(&p) {
                    for c in rd2.flatten() {
                        let cname = c.file_name().to_string_lossy().into_owned();
                        if cname.ends_with(LAST_USED_MARKER) || cname.ends_with(".part") {
                            continue;
                        }
                        let cp = c.path();
                        out.push((format!("{name}/{cname}"), cp.clone(), last_used(&cp)));
                    }
                }
            } else {
                out.push((name, p.clone(), last_used(&p)));
            }
        }
        out.sort_by_key(|(_, _, t)| *t);
        out
    }

    /// Free `need` + the reserve on the stage disk by removing other models'
    /// staged trees, least recently used first. Returns what was removed.
    fn make_disk_room(
        &self,
        need: u64,
        keep: &[String],
        progress: Option<&dyn Fn(&str)>,
        before_evict: Option<&dyn Fn()>,
    ) -> JobResult<Vec<String>> {
        let want = need.saturating_add(self.stage_reserve);
        let Some(mut free) = (self.disk_free)(&self.roots.stage_dir) else {
            return Ok(Vec::new());
        };
        if free >= want {
            return Ok(Vec::new());
        }
        let overlaps = |name: &str| {
            keep.iter().any(|k| {
                k == name || k.starts_with(&format!("{name}/")) || name.starts_with(&format!("{k}/"))
            })
        };
        let gb = |b: u64| b as f64 / 1e9;
        let mut evicted = Vec::new();
        for (name, path, _) in self.staged_candidates() {
            if free >= want {
                break;
            }
            if overlaps(&name) {
                continue;
            }
            if evicted.is_empty() {
                if let Some(f) = before_evict {
                    f();
                }
            }
            let mut files = Vec::new();
            if path.is_dir() {
                files_under(&path, &mut files);
            } else {
                files.push(path.clone());
            }
            let bytes: u64 = files
                .iter()
                .filter_map(|f| std::fs::symlink_metadata(f).ok())
                .filter(|m| m.is_file())
                .map(|m| m.len())
                .sum();
            let msg = format!(
                "evicting staged {name} ({:.1} GB): {:.1} GB free, staging needs {:.1} GB",
                gb(bytes),
                gb(free),
                gb(want)
            );
            (self.log)(&msg);
            if let Some(p) = progress {
                p(&msg);
            }
            self.remove_staged(&name, &path)
                .map_err(|e| JobError::stage(format!("evict {name}: {e:#}")))?;
            evicted.push(name);
            free = (self.disk_free)(&self.roots.stage_dir).unwrap_or(u64::MAX);
        }
        if free < want {
            return Err(JobError::stage(format!(
                "container disk: {:.1} GB free, staging needs {:.1} GB (+ {:.1} GB reserve) and \
                 nothing else is staged to evict: raise the pod's disk (POD_DISK_GB / the \
                 endpoint's container disk)",
                gb(free),
                gb(need),
                gb(self.stage_reserve)
            )));
        }
        Ok(evicted)
    }

    /// Remove a staged copy or fetched file and point its link back at the
    /// volume (a fetched tree loses its link: `ensure_tree` fetches it
    /// again on its next use).
    fn remove_staged(&self, name: &str, path: &Path) -> anyhow::Result<()> {
        if path.is_dir() && !is_symlink(path) {
            std::fs::remove_dir_all(path)?;
        } else {
            std::fs::remove_file(path)?;
            let marker = PathBuf::from(format!("{}{}", path.display(), LAST_USED_MARKER));
            let _ = std::fs::remove_file(marker);
        }
        let link = self.roots.link_root.join(name);
        if is_symlink(&link) {
            std::fs::remove_file(&link)?;
        }
        if let Some(vol) = self.resolve_source_dir(name) {
            self.link(&link, &vol)?;
        }
        Ok(())
    }

    /// Record a use of a staged tree or fetched file (nothing for volume links).
    fn touch_last_used(&self, name: &str) {
        let p = self.roots.stage_dir.join(name);
        let marker = if p.is_dir() {
            p.join(LAST_USED_MARKER)
        } else if p.is_file() {
            PathBuf::from(format!("{}{}", p.display(), LAST_USED_MARKER))
        } else {
            return;
        };
        if let Ok(f) = std::fs::OpenOptions::new().create(true).write(true).truncate(false).open(&marker) {
            let _ = f.set_modified(std::time::SystemTime::now());
        }
    }

    /// One tree present under the link root; an object-store failure (a
    /// token without read on the weights bucket, a network error) is a
    /// staging failure, not an engine crash.
    pub fn ensure_tree(&self, entry: &str) -> JobResult<bool> {
        self.ensure_tree_inner(entry)
            .map_err(|e| match e.downcast::<JobError>() {
                Ok(j) => j,
                Err(e) => JobError::stage(format!("{entry}: {e:#}")),
            })
    }

    /// Present under the link root. Returns true when it fetched something.
    fn ensure_tree_inner(&self, entry: &str) -> anyhow::Result<bool> {
        let t = TreeEntry::parse(entry).map_err(|e| anyhow::anyhow!("ValueError: {e}"))?;
        let link = self.roots.link_root.join(&t.name);
        if t.kind == "volume" {
            let vol = self.volume_path(&t).expect("volume path");
            if exists(&vol) {
                self.link(&link, &vol)?;
                return Ok(false);
            }
            if let Some(dest) = t.source.strip_prefix("weights/") {
                // Not on the volume: the R2 weights store, by its manifest.
                let fetched = self.fetch_r2_tree(dest, &self.roots.stage_dir.join(&t.name))?;
                self.link(&link, &self.roots.stage_dir.join(&t.name))?;
                return Ok(fetched);
            }
            return Err(JobError::stage(format!(
                "{entry}: not on the volume at {}",
                vol.display()
            ))
            .into());
        }
        let dst = self.roots.stage_dir.join(&t.name);
        if t.kind == "r2" {
            let (bucket, prefix) = t.source.split_once('/').unwrap_or((&t.source, ""));
            let fetched = if bucket == self.weights_bucket && prefix.starts_with("weights/") {
                self.fetch_r2_tree(&prefix["weights/".len()..], &dst)?
            } else {
                self.fetch_r2_prefix(bucket, prefix, &dst)?
            };
            self.link(&link, &dst)?;
            return Ok(fetched);
        }
        if t.kind == "https" {
            let url = format!("{}://{}", self.https_scheme, t.source);
            let fetched = self.fetch_https(&url, &dst, t.sha256.as_deref())?;
            self.link(&link, &dst)?;
            return Ok(fetched);
        }
        Err(JobError::stage(format!("unknown tree kind {}", t.kind)).into())
    }

    fn volume_path(&self, t: &TreeEntry) -> Option<PathBuf> {
        if t.kind != "volume" {
            return None;
        }
        if let Some(rest) = t.source.strip_prefix("weights/") {
            return Some(self.roots.volume_weights.join(rest));
        }
        if let Some(rest) = t.source.strip_prefix("h3-rs/") {
            return Some(self.roots.volume_extras.join(rest));
        }
        None
    }

    /// The nearest directory above `link` (below the link root) that is itself a link.
    fn linked_ancestor(&self, link: &Path) -> Option<PathBuf> {
        let mut p = link.parent();
        while let Some(q) = p {
            if q == self.roots.link_root {
                return None;
            }
            if is_symlink(q) {
                return Some(q.to_path_buf());
            }
            p = q.parent();
        }
        None
    }

    /// `link -> target`, never writing through an existing symlinked parent.
    fn link(&self, link: &Path, target: &Path) -> anyhow::Result<()> {
        let mut through_parent = false;
        if exists(link) || is_symlink(link) {
            // Already the target, directly or through a linked parent (the
            // whole tree linked before one of its parts): nothing to do, and
            // nothing under it may be touched.
            if realpath(link) == realpath(target) {
                return Ok(());
            }
            if is_symlink(link) {
                std::fs::remove_file(link)?;
            } else if self.linked_ancestor(link).is_some() {
                // Reached through a linked parent: the file or directory is inside the
                // link's target (the volume, add-only), never ours to remove. The parent
                // loop below decides whether the parent can be opened up.
                through_parent = true;
            } else if link.is_dir() {
                // A real directory under the link root (parent of nested links,
                // e.g. LongLive's `wan22-ti2v-5b/text_encoder` before the whole
                // `wan22-ti2v-5b`): replace it when it is empty or holds only
                // links to the same places inside `target`, which the whole
                // link still reaches; keep anything else.
                if !nested_links_only(link, target) {
                    return Ok(());
                }
                // Links that already reach `target`, or a copy on the container disk taking
                // over from links into the volume: one link replaces the directory. A link
                // to the volume must not replace links to staged copies: there the directory
                // stays and gains links for whatever of `target` it lacks.
                if !nested_links_into(link, target) && !under(&realpath(target), &self.roots.stage_dir) {
                    fill_links(link, target)?;
                    return Ok(());
                }
                std::fs::remove_dir_all(link)?;
            } else {
                std::fs::remove_file(link)?;
            }
        }
        let parent = link.parent().map(Path::to_path_buf).unwrap_or_default();
        // Refuse to create inside a symlink that points at the volume (add-only).
        let mut p = Some(parent.as_path());
        while let Some(q) = p {
            if q == self.roots.link_root {
                break;
            }
            if is_symlink(q) {
                let real = realpath(q);
                if under(&real, &self.roots.volume) {
                    // Already reachable through the parent link when the target
                    // is the same volume file; otherwise it cannot be linked.
                    if realpath(link) == realpath(target) {
                        return Ok(());
                    }
                    // The parent is the whole tree's link into the volume and one part of it
                    // now lives elsewhere (staged on its own): the parent becomes a directory
                    // of links to the volume's entries, so this one can point at its copy.
                    // Nothing under the volume is touched.
                    let entries: Vec<(std::ffi::OsString, PathBuf)> = std::fs::read_dir(&real)?
                        .flatten()
                        .map(|e| (e.file_name(), e.path()))
                        .collect();
                    std::fs::remove_file(q)?;
                    std::fs::create_dir_all(q)?;
                    for (name, path) in entries {
                        std::os::unix::fs::symlink(&path, q.join(&name))?;
                    }
                    (self.log)(&format!("link {}: a directory of links into {}", q.display(), real.display()));
                    if is_symlink(link) {
                        std::fs::remove_file(link)?;
                    }
                    through_parent = self.linked_ancestor(link).is_some();
                    break;
                }
            }
            p = q.parent();
        }
        if through_parent {
            // Inside a parent linked somewhere that is not the volume (a staged copy of the
            // whole tree): already served from there.
            return Ok(());
        }
        std::fs::create_dir_all(&parent)?;
        std::os::unix::fs::symlink(target, link)?;
        (self.log)(&format!("link {} -> {}", link.display(), target.display()));
        Ok(())
    }

    // ---- staging (make_boot.py `stage TREE [SUB...]`) ----------------------------

    /// `TREE[:SUB,SUB]`: copy onto the container disk and repoint the link.
    /// Returns true when it copied.
    pub fn stage(&self, spec: &str) -> JobResult<bool> {
        self.stage_inner(spec)
            .map_err(|e| match e.downcast::<JobError>() {
                Ok(j) => j,
                Err(e) => JobError::stage(format!("stage {spec}: {e:#}")),
            })
    }

    fn stage_inner(&self, spec: &str) -> anyhow::Result<bool> {
        let (tree, subs_s) = spec.split_once(':').unwrap_or((spec, ""));
        let mut subs: Vec<String> = subs_s
            .split(',')
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .collect();
        let src = self.resolve_source_dir(tree);
        let dst = self.roots.stage_dir.join(tree);
        let link = self.roots.link_root.join(tree);
        let Some(src) = src else {
            return Err(
                JobError::stage(format!("stage {spec}: {tree} is not on the volume")).into(),
            );
        };
        if realpath(&src) == realpath(&dst) {
            return Ok(false); // already a staged copy (an R2 fetch)
        }
        if self.dry_run {
            self.link(&link, &src)?;
            return Ok(false);
        }
        let t0 = now_s();
        std::fs::create_dir_all(&dst)?;
        if subs.is_empty() {
            let mut names: Vec<String> = std::fs::read_dir(&src)?
                .flatten()
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .filter(|n| !n.starts_with(".."))
                .collect();
            names.sort();
            subs = names;
        } else {
            // The rest of the tree: symlinks back to the volume.
            for e in std::fs::read_dir(&src)?.flatten() {
                let name = e.file_name().to_string_lossy().into_owned();
                let l = dst.join(&name);
                if subs.contains(&name) {
                    continue;
                }
                if !exists(&l) && !is_symlink(&l) {
                    std::os::unix::fs::symlink(e.path(), &l)?;
                }
            }
        }
        let mut copied = 0usize;
        let mut total = 0u64;
        let mut bad: Vec<String> = Vec::new();
        for sub in &subs {
            let s = src.join(sub);
            if !exists(&s) {
                (self.log)(&format!(
                    "stage {tree}: no {sub} in {} (skipped)",
                    src.display()
                ));
                continue;
            }
            let d = dst.join(sub);
            if is_symlink(&d) {
                std::fs::remove_file(&d)?;
            }
            let mut files = Vec::new();
            if s.is_file() {
                files.push(s.clone());
            } else {
                files_under(&s, &mut files);
            }
            let pairs: Vec<(PathBuf, PathBuf)> = files
                .iter()
                .map(|p| (p.clone(), dst.join(p.strip_prefix(&src).unwrap())))
                .collect();
            for (_, q) in &pairs {
                if let Some(parent) = q.parent() {
                    std::fs::create_dir_all(parent)?;
                }
            }
            copied += self.copy_parallel(&pairs)?;
            for (p, q) in &pairs {
                let size = std::fs::metadata(p)?.len();
                total += size;
                if !q.is_file() || std::fs::metadata(q).map(|m| m.len()).unwrap_or(u64::MAX) != size
                {
                    bad.push(p.strip_prefix(&src).unwrap().to_string_lossy().into_owned());
                }
            }
        }
        let dt = (now_s() - t0).max(1e-6);
        if !bad.is_empty() {
            let first: Vec<String> = bad
                .iter()
                .take(3)
                .map(|b| crate::py::py_str_repr(b))
                .collect();
            return Err(JobError::stage(format!(
                "stage {spec}: {} files wrong after the copy ([{}])",
                bad.len(),
                first.join(", ")
            ))
            .into());
        }
        (self.log)(&format!(
            "staged {tree} [{}]: {total} bytes in {dt:.1} s ({:.0} MB/s), {copied} files copied",
            subs.join(" "),
            total as f64 / dt / 1e6
        ));
        std::fs::write(dst.join(COMPLETE_MARKER), b"")?;
        self.link(&link, &dst)?;
        Ok(copied > 0)
    }

    fn resolve_source_dir(&self, tree: &str) -> Option<PathBuf> {
        let p = self.roots.volume_weights.join(tree);
        if p.is_dir() {
            return Some(p);
        }
        if let Some(rest) = tree.strip_prefix("h3-rs/") {
            let p = self.roots.volume_extras.join(rest);
            if p.is_dir() {
                return Some(p);
            }
        }
        // Already fetched to the stage dir (an r2:/https: tree).
        let p = self.roots.stage_dir.join(tree);
        if p.is_dir() {
            return Some(p);
        }
        None
    }

    /// `cp --update=none`: 8 streams; returns how many were missing before.
    fn copy_parallel(&self, pairs: &[(PathBuf, PathBuf)]) -> anyhow::Result<usize> {
        let same = |s: &Path, d: &Path| {
            d.is_file()
                && std::fs::metadata(d).map(|m| m.len()).ok()
                    == std::fs::metadata(s).map(|m| m.len()).ok()
        };
        let todo: Vec<(PathBuf, PathBuf)> =
            pairs.iter().filter(|(s, d)| !same(s, d)).cloned().collect();
        let n = todo.len();
        if n > 0 {
            let queue = Mutex::new(todo.into_iter().collect::<std::collections::VecDeque<_>>());
            let errors: Mutex<Vec<anyhow::Error>> = Mutex::new(Vec::new());
            std::thread::scope(|scope| {
                for _ in 0..STAGE_PARALLEL.min(n) {
                    scope.spawn(|| loop {
                        let Some((s, d)) = queue.lock().unwrap().pop_front() else {
                            break;
                        };
                        let r = std::process::Command::new("cp")
                            .arg("--update=none")
                            .arg(&s)
                            .arg(&d)
                            .output();
                        if !r.map(|o| o.status.success()).unwrap_or(false) {
                            // BusyBox / old coreutils: plain copy to a temp name then rename.
                            let tmp = crate::r2::part_path(&d);
                            if let Err(e) =
                                std::fs::copy(&s, &tmp).and_then(|_| std::fs::rename(&tmp, &d))
                            {
                                errors
                                    .lock()
                                    .unwrap()
                                    .push(anyhow::anyhow!("{}: {e}", s.display()));
                            }
                        }
                    });
                }
            });
            if let Some(e) = errors.into_inner().unwrap().into_iter().next() {
                return Err(e);
            }
        }
        Ok(n)
    }

    // ---- fetches -----------------------------------------------------------------

    /// fastvideo-rs's R2 layout: resolve `<rev>` from the manifest and fetch
    /// `weights/<dest>/<rev>/<path>` with size verification (sha256 skipped:
    /// R2 checked the bodies at publish time). `dest` may name a file or a
    /// directory inside a published tree (`auxiliary/tae/taew2_1.safetensors`):
    /// then only that part is fetched. Add-only, idempotent.
    fn fetch_r2_tree(&self, dest: &str, dst: &Path) -> anyhow::Result<bool> {
        let Some(store) = &self.store else {
            return Err(JobError::stage(format!(
                "{dest}: not on the volume and no R2 credentials to fetch it"
            ))
            .into());
        };
        if dst.is_file() || dst.join(COMPLETE_MARKER).is_file() {
            return Ok(false);
        }
        // The published tree: `dest` or the nearest ancestor with a manifest.
        let mut tree = dest.to_string();
        let mut only: Option<String> = None;
        let mut found = self.find_manifest(store.as_ref(), &tree)?;
        while found.is_none() && tree.contains('/') {
            tree = tree.rsplit_once('/').unwrap().0.to_string();
            only = Some(dest[tree.len() + 1..].to_string());
            found = self.find_manifest(store.as_ref(), &tree)?;
        }
        let Some((mut manifest, mut rev)) = found else {
            return Err(JobError::stage(format!(
                "{dest}: not on the volume and no manifest for it in the R2 weights store"
            ))
            .into());
        };
        // `<tree>/<rev>/<path>`: a revision folder named in the entry, as the volume
        // keeps some trees (`h3-rs/tables/<rev>/`), is that revision's manifest.
        if let Some(o) = only.clone() {
            let (head, rest) = o.split_once('/').unwrap_or((&o, ""));
            if let Some(m) = self.manifest_at(store.as_ref(), &tree, head)? {
                manifest = m;
                rev = head.to_string();
                only = (!rest.is_empty()).then(|| rest.to_string());
            }
        }
        let tree_dst: PathBuf = match &only {
            None => dst.to_path_buf(),
            Some(o) => {
                let s = dst.to_string_lossy();
                PathBuf::from(&s[..s.len() - o.len() - 1])
            }
        };
        let mut files: Vec<Value> = manifest["files"].as_array().cloned().unwrap_or_default();
        if let Some(o) = &only {
            let pre = format!("{}/", o.trim_end_matches('/'));
            files.retain(|f| {
                f["path"]
                    .as_str()
                    .map(|p| p == o || p.starts_with(&pre))
                    .unwrap_or(false)
            });
            if files.is_empty() {
                return Err(
                    JobError::stage(format!("{dest}: {o} is not in {tree}'s manifest")).into(),
                );
            }
        }
        (self.log)(&format!(
            "fetch {tree}@{} from R2: {} files",
            rev.chars().take(12).collect::<String>(),
            files.len()
        ));
        let prefix = format!("weights/{tree}/{rev}/");
        std::fs::create_dir_all(&tree_dst)?;
        let plan: Vec<Fetch> = files
            .iter()
            .map(|f| {
                let path = f["path"].as_str().unwrap_or("").to_string();
                let size = f["size"].as_u64().unwrap_or(0);
                Fetch {
                    src: store.presign_get(&self.weights_bucket, &format!("{prefix}{path}"), PRESIGN_S),
                    dest: tree_dst.join(&path),
                    size,
                    sha256: f["sha256"].as_str().filter(|h| weights::is_sha256(h)).map(str::to_string),
                }
            })
            .collect();
        let n = self.fetch_objects(&tree, plan)?;
        std::fs::write(tree_dst.join(REVISION_MARKER), format!("{rev}\n"))?;
        if only.is_some() {
            let marker = tree_dst.join(STUDIO_FILES_MARKER);
            let mut have: BTreeSet<String> = if marker.is_file() {
                std::fs::read_to_string(&marker)?
                    .split_whitespace()
                    .map(str::to_string)
                    .collect()
            } else {
                BTreeSet::new()
            };
            have.extend(
                files
                    .iter()
                    .filter_map(|f| f["path"].as_str().map(str::to_string)),
            );
            std::fs::write(
                &marker,
                format!("{}\n", have.into_iter().collect::<Vec<_>>().join("\n")),
            )?;
        } else {
            std::fs::write(
                tree_dst.join(COMPLETE_MARKER),
                format!(
                    "{}\n",
                    dumps(
                        &json!({"source": "r2", "dest": tree, "rev": rev}),
                        None,
                        true
                    )
                ),
            )?;
        }
        Ok(n > 0)
    }

    /// The objects of `plan` that are not already at their size, through
    /// weights-rs: `FETCH_JOBS` ranges in flight over all files, each written in
    /// place and recorded (a rerun fetches only the missing ranges), the SHA-256
    /// checked before the rename when the plan has one, stragglers cut. Progress
    /// goes to `self.download`. Returns how many files it moved.
    fn fetch_objects(&self, tree: &str, plan: Vec<Fetch>) -> anyhow::Result<usize> {
        let todo: Vec<Fetch> = plan
            .into_iter()
            .filter(|f| {
                !(f.dest.is_file()
                    && std::fs::metadata(&f.dest).map(|m| m.len()).unwrap_or(u64::MAX) == f.size)
            })
            .collect();
        let dl = Arc::new(Download {
            tree: tree.to_string(),
            files: todo.len(),
            bytes: todo.iter().map(|f| f.size).sum(),
            files_done: AtomicUsize::new(0),
            bytes_done: AtomicU64::new(0),
            started: now_s(),
            finished: Mutex::new(None),
            file: Mutex::new(String::new()),
            phase: Mutex::new("downloading"),
            error: Mutex::new(None),
        });
        *self.download.lock().unwrap() = Some(Arc::clone(&dl));
        if todo.is_empty() {
            *dl.finished.lock().unwrap() = Some(now_s());
            return Ok(0);
        }
        (self.log)(&format!(
            "fetch {tree}: {} files, {:.1} GB",
            todo.len(),
            dl.bytes as f64 / 1e9
        ));
        let items: Vec<weights::Item> = todo
            .iter()
            .map(|f| {
                // `LocalStore` presigns `file://<path>?…` (tests, local runs): a local copy.
                let src = match f.src.strip_prefix("file://") {
                    Some(rest) => weights::Source::Path(PathBuf::from(rest.split('?').next().unwrap_or(rest))),
                    None => weights::Source::Url(f.src.clone()),
                };
                let mut it = weights::Item::new(src, f.dest.clone(), Some(f.size));
                if let Some(h) = &f.sha256 {
                    it = it.with_sha256(h.clone());
                }
                it
            })
            .collect();
        let names: Vec<String> = todo
            .iter()
            .map(|f| f.dest.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default())
            .collect();
        let ev = Arc::clone(&dl);
        let local = items.iter().all(|i| matches!(i.src, weights::Source::Path(_)));
        let opts = weights::Options {
            jobs: FETCH_JOBS,
            progress_s: 0,
            // A local copy (tests, a local store) has nothing transient to retry.
            retries: if local { 1 } else { weights::Options::default().retries },
            on_event: Some(Arc::new(move |e| match e {
                weights::Event::Range { item, bytes } => {
                    ev.bytes_done.fetch_add(bytes, Ordering::Relaxed);
                    *ev.file.lock().unwrap() = names[item].clone();
                    *ev.phase.lock().unwrap() = "downloading";
                }
                weights::Event::Verifying { item } => {
                    *ev.file.lock().unwrap() = names[item].clone();
                    *ev.phase.lock().unwrap() = "verifying";
                }
                weights::Event::Done { .. } => {
                    ev.files_done.fetch_add(1, Ordering::Relaxed);
                }
                _ => {}
            })),
            ..weights::Options::default()
        };
        let res = weights::fetch(&items, &opts);
        *dl.finished.lock().unwrap() = Some(now_s());
        match res {
            Ok(stats) => {
                (self.log)(&format!(
                    "fetch {tree}: {} files, {:.1} GB in {:.0} s ({:.2} GB/s), {} slow GETs cut",
                    stats.files - stats.skipped,
                    stats.moved_bytes as f64 / 1e9,
                    stats.seconds,
                    stats.rate_gbps(),
                    stats.slow_restarts
                ));
                Ok(stats.files - stats.skipped)
            }
            Err(e) => {
                let msg = format!("{e:#}");
                *dl.error.lock().unwrap() = Some(msg.clone());
                Err(JobError::stage(format!("fetch {tree}: {msg}")).into())
            }
        }
    }

    /// `manifests/<tree>/<rev>.json`, or None when that revision has none.
    fn manifest_at(
        &self,
        store: &dyn ObjectStore,
        tree: &str,
        rev: &str,
    ) -> anyhow::Result<Option<Value>> {
        let key = format!("manifests/{tree}/{rev}.json");
        let listed = store
            .list_keys(&self.weights_bucket, &format!("manifests/{tree}/"))?
            .into_iter()
            .any(|(k, _)| k == key);
        if !listed {
            return Ok(None);
        }
        Ok(Some(serde_json::from_slice(
            &store.get_bytes(&self.weights_bucket, &key)?,
        )?))
    }

    fn find_manifest(
        &self,
        store: &dyn ObjectStore,
        dest: &str,
    ) -> anyhow::Result<Option<(Value, String)>> {
        let prefix = format!("manifests/{dest}/");
        let keys: Vec<String> = store
            .list_keys(&self.weights_bucket, &prefix)?
            .into_iter()
            .map(|(k, _)| k)
            .filter(|k| k.ends_with(".json") && !k[prefix.len()..].contains('/'))
            .collect();
        if keys.is_empty() {
            return Ok(None);
        }
        let mut best: Option<(String, Value)> = None;
        for k in keys {
            let m: Value = serde_json::from_slice(&store.get_bytes(&self.weights_bucket, &k)?)?;
            let created = |v: &Value| {
                v.get("created_at")
                    .map(crate::py::py_str)
                    .unwrap_or_default()
            };
            if best
                .as_ref()
                .map(|(_, b)| created(&m) > created(b))
                .unwrap_or(true)
            {
                best = Some((k, m));
            }
        }
        let (k, m) = best.unwrap();
        let rev = m
            .get("rev")
            .filter(|r| crate::py::truthy(r))
            .map(crate::py::py_str)
            .unwrap_or_else(|| {
                k.rsplit('/')
                    .next()
                    .unwrap()
                    .trim_end_matches(".json")
                    .to_string()
            });
        Ok(Some((m, rev)))
    }

    /// A plain bucket prefix (no manifest): every object, size-checked
    /// against the listing.
    fn fetch_r2_prefix(&self, bucket: &str, prefix: &str, dst: &Path) -> anyhow::Result<bool> {
        let Some(store) = &self.store else {
            return Err(JobError::stage(format!(
                "r2:{bucket}/{prefix}: no R2 credentials to fetch it"
            ))
            .into());
        };
        if dst.join(COMPLETE_MARKER).is_file() {
            return Ok(false);
        }
        let base = prefix.trim_end_matches('/').to_string();
        let objs = store.list_keys(bucket, &format!("{base}/"))?;
        if objs.is_empty() {
            return Err(JobError::stage(format!("r2:{bucket}/{prefix}: nothing there")).into());
        }
        std::fs::create_dir_all(dst)?;
        let plan: Vec<Fetch> = objs
            .iter()
            .map(|(k, n)| Fetch {
                src: store.presign_get(bucket, k, PRESIGN_S),
                dest: dst.join(&k[base.len() + 1..]),
                size: *n,
                sha256: None,
            })
            .collect();
        let name = dst.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| base.clone());
        let n = self.fetch_objects(&name, plan)?;
        std::fs::write(
            dst.join(COMPLETE_MARKER),
            format!(
                "{}\n",
                dumps(
                    &json!({"source": format!("r2:{bucket}/{prefix}")}),
                    None,
                    true
                )
            ),
        )?;
        Ok(n > 0)
    }

    /// One file; the size is checked against Content-Length and, when the
    /// entry carries one, the SHA-256 against its digest. A file already
    /// there is trusted (it was checked when it arrived).
    fn fetch_https(&self, url: &str, dst: &Path, sha256: Option<&str>) -> anyhow::Result<bool> {
        if dst.is_file() {
            return Ok(false);
        }
        if let Some(p) = dst.parent() {
            std::fs::create_dir_all(p)?;
        }
        let tmp = crate::r2::part_path(dst);
        (self.log)(&format!("fetch {url}"));
        let (got, _, want) =
            crate::httpc::download(url, &tmp, 120.0, None).map_err(|e| anyhow::anyhow!("{e}"))?;
        if let Some(want) = want {
            if got != want {
                let _ = std::fs::remove_file(&tmp);
                return Err(JobError::stage(format!(
                    "{url}: got {got} bytes, Content-Length {want}"
                ))
                .into());
            }
        }
        if let Some(want) = sha256 {
            let got = sha256_file(&tmp)?;
            if got != want {
                let _ = std::fs::remove_file(&tmp);
                return Err(JobError::stage(format!(
                    "{url}: sha256 {got} does not match the catalog's {want}"
                ))
                .into());
            }
        }
        std::fs::rename(&tmp, dst)?;
        Ok(true)
    }
}

fn sha256_file(path: &Path) -> std::io::Result<String> {
    use sha2::Digest;
    let mut f = std::fs::File::open(path)?;
    let mut h = sha2::Sha256::new();
    std::io::copy(&mut f, &mut h)?;
    Ok(format!("{:x}", h.finalize()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::r2::LocalStore;
    use crate::tempdir;

    fn roots(dir: &Path) -> Roots {
        Roots {
            volume: dir.join("vol"),
            volume_weights: dir.join("vol/weights"),
            volume_extras: dir.join("vol/h3-rs"),
            stage_dir: dir.join("stage"),
            link_root: dir.join("w"),
        }
    }

    /// fastvideo-rs's layout: weights/<dest>/<rev>/<path> + manifests/<dest>/<rev>.json.
    fn publish(store: &LocalStore, dest: &str, rev: &str, files: &[(&str, &[u8])], created: &str) {
        let tmp = store.root.join("_tmp");
        std::fs::create_dir_all(&tmp).unwrap();
        let mut recs = Vec::new();
        for (path, data) in files {
            let p = tmp.join(path.replace('/', "_"));
            std::fs::write(&p, data).unwrap();
            store
                .put_file(
                    "fv-weights",
                    &format!("weights/{dest}/{rev}/{path}"),
                    &p,
                    None,
                )
                .unwrap();
            recs.push(json!({"path": path, "size": data.len(), "sha256": "x"}));
        }
        let m = tmp.join("m.json");
        std::fs::write(
            &m,
            json!({"dest": dest, "rev": rev, "created_at": created, "files": recs}).to_string(),
        )
        .unwrap();
        store
            .put_file(
                "fv-weights",
                &format!("manifests/{dest}/{rev}.json"),
                &m,
                None,
            )
            .unwrap();
    }

    fn resolver(r: Roots, store: Option<Arc<dyn ObjectStore>>) -> WeightsResolver {
        WeightsResolver::new(r, store, crate::null_log(), false)
    }

    #[test]
    fn tree_entry_parsing() {
        assert_eq!(
            TreeEntry::parse("weights/h3-base").unwrap(),
            TreeEntry {
                kind: "volume".into(),
                source: "weights/h3-base".into(),
                name: "h3-base".into(),
                sha256: None,
            }
        );
        assert_eq!(
            TreeEntry::parse("h3-rs/tables").unwrap(),
            TreeEntry {
                kind: "volume".into(),
                source: "h3-rs/tables".into(),
                name: "h3-rs/tables".into(),
                sha256: None,
            }
        );
        assert_eq!(
            TreeEntry::parse("r2:fv-weights/weights/fastwan21-1.3b=fastwan").unwrap(),
            TreeEntry {
                kind: "r2".into(),
                source: "fv-weights/weights/fastwan21-1.3b".into(),
                name: "fastwan".into(),
                sha256: None,
            }
        );
        assert_eq!(
            TreeEntry::parse(
                "https:weights.fastwan.dev/v1/x.safetensors=fastwan-public/x.safetensors"
            )
            .unwrap(),
            TreeEntry {
                kind: "https".into(),
                source: "weights.fastwan.dev/v1/x.safetensors".into(),
                name: "fastwan-public/x.safetensors".into(),
                sha256: None,
            }
        );
        let d = "1bdabc2e9fce20b1db563b96bcf6e46adcad4c1964f423676436bf266cc7416c";
        assert_eq!(
            TreeEntry::parse(&format!("https:huggingface.co/o/r/resolve/abc/a.safetensors=d/a.safetensors#sha256:{d}"))
                .unwrap(),
            TreeEntry {
                kind: "https".into(),
                source: "huggingface.co/o/r/resolve/abc/a.safetensors".into(),
                name: "d/a.safetensors".into(),
                sha256: Some(d.into()),
            }
        );
        assert!(TreeEntry::parse("https:h/x=y#md5:abc").is_err());
        assert!(TreeEntry::parse("https:h/x=y#sha256:abc").is_err());
        assert_eq!(
            TreeEntry::parse("weights/fasth3-trim-8step-nvfp4-comfy=fasth3-trim-8step-nvfp4").unwrap(),
            TreeEntry {
                kind: "volume".into(),
                source: "weights/fasth3-trim-8step-nvfp4-comfy".into(),
                name: "fasth3-trim-8step-nvfp4".into(),
                sha256: None,
            }
        );
        assert!(TreeEntry::parse("nope/x").is_err());
    }

    #[test]
    fn volume_trees_are_linked_not_copied() {
        let dir = tempdir("w-vol");
        let r = roots(&dir);
        std::fs::create_dir_all(r.volume_weights.join("h3-base/transformer")).unwrap();
        std::fs::create_dir_all(r.volume_extras.join("tables")).unwrap();
        std::fs::create_dir_all(r.volume_weights.join("auxiliary/tae")).unwrap();
        std::fs::write(
            r.volume_weights.join("auxiliary/tae/taeh3.safetensors"),
            b"t",
        )
        .unwrap();
        let w = resolver(r.clone(), None);
        assert!(!w.ensure_tree("weights/h3-base").unwrap());
        assert!(!w.ensure_tree("h3-rs/tables").unwrap());
        assert!(!w
            .ensure_tree("weights/auxiliary/tae/taeh3.safetensors")
            .unwrap());
        assert_eq!(
            realpath(&r.link_root.join("h3-base")),
            realpath(&r.volume_weights.join("h3-base"))
        );
        assert!(is_symlink(&r.link_root.join("h3-rs/tables")));
        assert_eq!(
            std::fs::read(r.link_root.join("auxiliary/tae/taeh3.safetensors")).unwrap(),
            b"t"
        );
        assert!(!is_symlink(&r.link_root.join("auxiliary"))); // a real parent dir, no write through a volume link
        let st = w.status("weights/h3-base").unwrap();
        assert!(st.volume && st.linked && !st.staged);
        let e = w.ensure_tree("h3-rs/nope").unwrap_err();
        assert!(e.where_ == "stage" && e.message.contains("not on the volume"));
    }

    /// LongLive links `weights/wan22-ti2v-5b/text_encoder` and `/tokenizer`;
    /// fv-serve's `wan22-ti2v-5b` then needs the whole tree under the same
    /// name (a pod that ran LongLive first failed with "weight directory not
    /// found: /workspace/w/wan22-ti2v-5b/transformer").
    #[test]
    fn a_whole_tree_replaces_nested_links_into_it() {
        let dir = tempdir("w-nested");
        let r = roots(&dir);
        for d in ["wan22-ti2v-5b/text_encoder", "wan22-ti2v-5b/tokenizer", "wan22-ti2v-5b/transformer"] {
            std::fs::create_dir_all(r.volume_weights.join(d)).unwrap();
        }
        let w = resolver(r.clone(), None);
        assert!(!w.ensure_tree("weights/wan22-ti2v-5b/text_encoder").unwrap());
        assert!(!w.ensure_tree("weights/wan22-ti2v-5b/tokenizer").unwrap());
        assert!(!is_symlink(&r.link_root.join("wan22-ti2v-5b")));
        assert!(!w.ensure_tree("weights/wan22-ti2v-5b").unwrap());
        assert!(is_symlink(&r.link_root.join("wan22-ti2v-5b")));
        assert!(r.link_root.join("wan22-ti2v-5b/transformer").is_dir());
        // and the other order: the nested ones are reached through the whole link
        assert!(!w.ensure_tree("weights/wan22-ti2v-5b/tokenizer").unwrap());
        assert!(r.link_root.join("wan22-ti2v-5b/tokenizer").is_dir());
        // a real directory holding anything else is kept
        let other = r.link_root.join("other");
        std::fs::create_dir_all(&other).unwrap();
        std::fs::write(other.join("local.bin"), b"x").unwrap();
        std::fs::create_dir_all(r.volume_weights.join("other")).unwrap();
        assert!(!w.ensure_tree("weights/other").unwrap());
        assert!(!is_symlink(&other) && other.join("local.bin").is_file());
    }

    /// Every file under `p` (through links) resolves outside the volume.
    fn off_the_volume(r: &Roots, p: &Path) -> bool {
        let mut files = Vec::new();
        if p.is_file() {
            files.push(p.to_path_buf());
        } else {
            files_under(p, &mut files);
        }
        !files.is_empty() && files.iter().all(|f| !realpath(f).starts_with(realpath(&r.volume)))
    }

    #[test]
    fn a_model_without_stage_entries_has_its_volume_trees_copied() {
        let dir = tempdir("w-auto");
        let r = roots(&dir);
        for (f, n) in [
            ("ltx25/transformer/a.safetensors", 40),
            ("ltx25/vae/b.safetensors", 10),
            ("wan22/text_encoder/t.safetensors", 30),
            ("wan22/tokenizer/tok.json", 2),
            ("wan22/transformer/big.safetensors", 50),
            ("longlive-rs/longlive2-5b.safetensors", 20),
            ("longlive-rs/other.safetensors", 70),
        ] {
            let p = r.volume_weights.join(f);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(&p, vec![b'x'; n]).unwrap();
        }
        let before = {
            let mut v = Vec::new();
            files_under(&r.volume, &mut v);
            v.len()
        };
        let w = resolver(r.clone(), None);
        // a whole tree
        let trees = vec!["weights/ltx25".to_string()];
        let rep = w.ensure_model(&trees, &[], None, None).unwrap();
        assert_eq!(rep.staged, ["ltx25"]);
        assert!(off_the_volume(&r, &r.link_root.join("ltx25")));
        assert!(w.model_present(&trees, &[]));
        // again: nothing to copy
        assert!(w.ensure_model(&trees, &[], None, None).unwrap().staged.is_empty());
        // parts of a tree and one file of another: only those are copied
        let trees: Vec<String> = [
            "weights/wan22/text_encoder",
            "weights/wan22/tokenizer",
            "weights/longlive-rs/longlive2-5b.safetensors",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        let rep = w.ensure_model(&trees, &[], None, None).unwrap();
        assert_eq!(rep.staged.len(), 3);
        assert!(off_the_volume(&r, &r.link_root.join("wan22/text_encoder")));
        assert!(off_the_volume(&r, &r.link_root.join("longlive-rs/longlive2-5b.safetensors")));
        assert!(!r.stage_dir.join("wan22/transformer").exists());
        assert!(!r.stage_dir.join("longlive-rs/other.safetensors").exists());
        // then a model that names the whole tree: the staged parts stay, the rest is copied
        let whole = vec!["weights/wan22".to_string()];
        w.ensure_model(&whole, &[], None, None).unwrap();
        assert!(off_the_volume(&r, &r.link_root.join("wan22")));
        assert_eq!(
            std::fs::read(r.link_root.join("wan22/transformer/big.safetensors")).unwrap().len(),
            50
        );
        // the volume was only read
        let mut after = Vec::new();
        files_under(&r.volume, &mut after);
        assert_eq!(after.len(), before);
    }

    #[test]
    fn a_part_staged_after_the_whole_tree_was_linked_to_the_volume() {
        let dir = tempdir("w-auto-explode");
        let r = roots(&dir);
        for f in ["t/text_encoder/a.bin", "t/transformer/b.bin", "t/config.json"] {
            let p = r.volume_weights.join(f);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(&p, b"abcdef").unwrap();
        }
        let mut w = resolver(r.clone(), None);
        // the whole tree is over the limit: it stays a link to the volume
        w.auto_stage_max = 15;
        let rep = w.ensure_model(&["weights/t".to_string()], &[], None, None).unwrap();
        assert!(rep.staged.is_empty());
        assert!(is_symlink(&r.link_root.join("t")));
        // one part is under it: the link becomes a directory, the part its copy, the rest the volume
        let rep = w.ensure_model(&["weights/t/text_encoder".to_string()], &[], None, None).unwrap();
        assert_eq!(rep.staged, ["t/text_encoder"]);
        assert!(off_the_volume(&r, &r.link_root.join("t/text_encoder")));
        assert!(r.link_root.join("t/transformer/b.bin").is_file());
        assert!(r.link_root.join("t/config.json").is_file());
        assert!(!r.volume_weights.join("t/text_encoder/.complete").exists());
        let mut v = Vec::new();
        files_under(&r.volume, &mut v);
        assert_eq!(v.len(), 3, "the volume was written: {v:?}");
        // and the whole tree is still served for the model that names it
        assert!(w.ensure_model(&["weights/t".to_string()], &[], None, None).is_ok());
        assert!(r.link_root.join("t/transformer/b.bin").is_file());
        assert!(off_the_volume(&r, &r.link_root.join("t/text_encoder")));
    }

    #[test]
    fn a_file_staged_from_a_tree_linked_to_the_volume_leaves_the_volume_alone() {
        let dir = tempdir("w-auto-file");
        let r = roots(&dir);
        for (f, n) in [("ll/a.safetensors", 8), ("ll/b.safetensors", 9)] {
            let p = r.volume_weights.join(f);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(&p, vec![b'x'; n]).unwrap();
        }
        let mut w = resolver(r.clone(), None);
        w.auto_stage = false;
        w.ensure_model(&["weights/ll".to_string()], &[], None, None).unwrap();
        assert!(is_symlink(&r.link_root.join("ll")));
        w.auto_stage = true;
        let rep = w
            .ensure_model(&["weights/ll/a.safetensors".to_string()], &[], None, None)
            .unwrap();
        assert_eq!(rep.staged, ["ll/a.safetensors"]);
        assert!(off_the_volume(&r, &r.link_root.join("ll/a.safetensors")));
        assert_eq!(std::fs::read(r.volume_weights.join("ll/a.safetensors")).unwrap().len(), 8);
        assert_eq!(std::fs::read(r.link_root.join("ll/b.safetensors")).unwrap().len(), 9);
        let mut v = Vec::new();
        files_under(&r.volume, &mut v);
        assert_eq!(v.len(), 2);
    }

    #[test]
    fn every_catalog_model_without_stage_entries_is_served_from_the_disk() {
        let cat = crate::catalog::Catalog::load(Some(
            &Path::new(env!("CARGO_MANIFEST_DIR")).join("../catalog/catalog.json"),
        ))
        .unwrap();
        let dir = tempdir("w-auto-catalog");
        let r = roots(&dir);
        // A volume holding every volume tree the catalog names: a path with an extension is a
        // file, any other a directory of two files.
        let mut models = Vec::new();
        for m in cat.models.iter() {
            for e in m.trees.iter() {
                let t = TreeEntry::parse(e).unwrap();
                if t.kind != "volume" {
                    continue;
                }
                let Some(rest) = t.source.strip_prefix("weights/") else { continue };
                let p = r.volume_weights.join(rest);
                if Path::new(rest).extension().is_some() {
                    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
                    std::fs::write(&p, b"file").unwrap();
                } else {
                    std::fs::create_dir_all(p.join("sub")).unwrap();
                    std::fs::write(p.join("config.json"), b"{}").unwrap();
                    std::fs::write(p.join("sub/w.safetensors"), b"weights").unwrap();
                }
            }
            if m.stage.is_empty() && m.trees.iter().all(|e| !e.starts_with("r2:") && !e.starts_with("https:")) {
                models.push(m.clone());
            }
        }
        assert!(models.len() > 10);
        let count = |d: &Path| {
            let mut v = Vec::new();
            files_under(d, &mut v);
            v.len()
        };
        let before = count(&r.volume);
        let w = resolver(r.clone(), None);
        // Twice, so every model also runs after every other has made its links.
        for _ in 0..2 {
            for m in &models {
                w.ensure_model(&m.trees, &m.stage, None, None)
                    .unwrap_or_else(|e| panic!("{}: {}", m.id, e.message));
                assert!(w.model_present(&m.trees, &m.stage), "{}", m.id);
                for e in &m.trees {
                    let t = TreeEntry::parse(e).unwrap();
                    let p = r.link_root.join(&t.name);
                    assert!(exists(&p), "{}: {} is not linked", m.id, t.name);
                    if t.source == format!("weights/{}", t.name) {
                        assert!(off_the_volume(&r, &p), "{}: {} still reads the volume", m.id, t.name);
                    }
                }
            }
        }
        assert_eq!(count(&r.volume), before, "the volume was written");
    }

    #[test]
    fn a_tree_over_the_limit_is_staged_by_the_parts_the_catalog_names() {
        let dir = tempdir("w-auto-parts");
        let r = roots(&dir);
        for (f, n) in [
            ("base/transformer/a.bin", 30),
            ("base/text_encoder/b.bin", 30),
            ("base/transformer_ref/c.bin", 30),
            ("base/huge/d.bin", 80),
            ("lora/x.bin", 5),
        ] {
            let p = r.volume_weights.join(f);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(&p, vec![b'x'; n]).unwrap();
        }
        let mut w = resolver(r.clone(), None);
        w.auto_stage_max = 60;
        w.tree_parts.insert("base".into(), vec!["transformer".into(), "text_encoder".into(), "huge".into(), "absent".into()]);
        let trees = vec!["weights/base".to_string(), "weights/lora".to_string()];
        let rep = w.ensure_model(&trees, &[], None, None).unwrap();
        let mut staged = rep.staged.clone();
        staged.sort();
        // The named parts under the limit; not the one over it, the unnamed one or a missing one.
        assert_eq!(staged, ["base/text_encoder", "base/transformer", "lora"]);
        assert!(off_the_volume(&r, &r.link_root.join("base/transformer")));
        assert!(off_the_volume(&r, &r.link_root.join("base/text_encoder")));
        for rest in ["base/transformer_ref/c.bin", "base/huge/d.bin"] {
            assert!(realpath(&r.link_root.join(rest)).starts_with(realpath(&r.volume)), "{rest}");
        }
        assert!(w.model_present(&trees, &[]));
        assert!(w.ensure_model(&trees, &[], None, None).unwrap().staged.is_empty());
    }

    #[test]
    fn auto_staging_never_fails_a_model() {
        let dir = tempdir("w-auto-full");
        let r = roots(&dir);
        let p = r.volume_weights.join("big/a.bin");
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(&p, vec![0u8; 100]).unwrap();
        let trees = vec!["weights/big".to_string()];
        // a disk that cannot hold it: the model loads from the volume as before
        let mut w = resolver(r.clone(), None);
        w.disk_free = Arc::new(|_| Some(10));
        w.stage_reserve = 0;
        let rep = w.ensure_model(&trees, &[], None, None).unwrap();
        assert!(rep.staged.is_empty());
        assert!(realpath(&r.link_root.join("big/a.bin")).starts_with(realpath(&r.volume)));
        // switched off
        let mut w = resolver(r.clone(), None);
        w.auto_stage = false;
        assert!(w.ensure_model(&trees, &[], None, None).unwrap().staged.is_empty());
        assert!(!r.stage_dir.join("big").exists());
        // a model with `stage` entries is staged by them alone
        let w = resolver(r.clone(), None);
        std::fs::create_dir_all(r.volume_weights.join("other/sub")).unwrap();
        std::fs::write(r.volume_weights.join("other/sub/x.bin"), b"x").unwrap();
        let rep = w
            .ensure_model(&trees, &["other:sub".to_string()], None, None)
            .unwrap();
        assert_eq!(rep.staged, ["other:sub"]);
        assert!(!r.stage_dir.join("big").exists());
    }

    #[test]
    fn missing_volume_tree_comes_from_the_r2_store_by_manifest() {
        let dir = tempdir("w-r2");
        let r = roots(&dir);
        std::fs::create_dir_all(&r.volume_weights).unwrap();
        let store = LocalStore::new(dir.join("r2"));
        publish(
            &store,
            "fastwan22-ti2v-5b",
            "3e18704",
            &[
                ("transformer/a.safetensors", &[b'A'; 10]),
                ("config.json", b"{}"),
            ],
            "2026-10-11T00:00:00Z",
        );
        publish(
            &store,
            "fastwan22-ti2v-5b",
            "0000000",
            &[("old.bin", b"o")],
            "2026-01-01T00:00:00Z",
        ); // an older revision loses
        let w = resolver(r.clone(), Some(Arc::new(store)));
        assert!(w.ensure_tree("weights/fastwan22-ti2v-5b").unwrap());
        let dst = r.stage_dir.join("fastwan22-ti2v-5b");
        assert_eq!(
            std::fs::read(dst.join("transformer/a.safetensors")).unwrap(),
            [b'A'; 10]
        );
        assert!(dst.join("config.json").is_file());
        assert_eq!(
            std::fs::read_to_string(dst.join(".fv-revision"))
                .unwrap()
                .trim(),
            "3e18704"
        );
        assert!(dst.join(COMPLETE_MARKER).is_file());
        assert_eq!(
            realpath(&r.link_root.join("fastwan22-ti2v-5b")),
            realpath(&dst)
        );
        assert!(!w.ensure_tree("weights/fastwan22-ti2v-5b").unwrap()); // idempotent
        let st = w.status("weights/fastwan22-ti2v-5b").unwrap();
        assert!(st.staged && st.linked && !st.volume);
    }

    #[test]
    fn file_inside_a_published_tree_fetches_only_that_file() {
        let dir = tempdir("w-file");
        let r = roots(&dir);
        std::fs::create_dir_all(&r.volume_weights).unwrap();
        let store = LocalStore::new(dir.join("r2"));
        publish(
            &store,
            "auxiliary/tae",
            "eu-20261011",
            &[
                ("taew2_1.safetensors", &[b'1'; 5]),
                ("taew2_2.safetensors", &[b'2'; 5]),
                ("taeh3.safetensors", b"3"),
            ],
            "2026-10-11T00:00:00Z",
        );
        let w = resolver(r.clone(), Some(Arc::new(store)));
        assert!(w
            .ensure_tree("weights/auxiliary/tae/taew2_1.safetensors")
            .unwrap());
        let tree = r.stage_dir.join("auxiliary/tae");
        assert_eq!(
            std::fs::read(tree.join("taew2_1.safetensors")).unwrap(),
            [b'1'; 5]
        );
        assert!(!tree.join("taeh3.safetensors").exists());
        assert!(!tree.join(COMPLETE_MARKER).exists());
        assert!(std::fs::read_to_string(tree.join(".studio-files"))
            .unwrap()
            .contains("taew2_1.safetensors"));
        assert_eq!(
            std::fs::read(r.link_root.join("auxiliary/tae/taew2_1.safetensors")).unwrap(),
            [b'1'; 5]
        );
        let e = w.ensure_tree("weights/nothing-here").unwrap_err();
        assert!(e.message.contains("no manifest"), "{}", e.message);
    }

    /// `weights/<tree>/<rev>/<file>=<name>` (the volume keeps h3-rs's tables in
    /// revision folders): the volume's file when mounted, else that revision's file
    /// from R2, not the newest revision's.
    #[test]
    fn file_inside_a_named_revision_fetches_that_revision() {
        let dir = tempdir("w-rev");
        let r = roots(&dir);
        std::fs::create_dir_all(&r.volume_weights).unwrap();
        let store = LocalStore::new(dir.join("r2"));
        publish(
            &store,
            "h3-rs/tables",
            "f16",
            &[("v2.adaln.safetensors", &[b'6'; 4])],
            "2026-12-14T00:00:00Z",
        );
        publish(
            &store,
            "h3-rs/tables",
            "f32",
            &[
                ("v2.adaln.safetensors", &[b'3'; 8]),
                ("omni.adaln.safetensors", b"o"),
            ],
            "2026-12-13T00:00:00Z",
        );
        let w = resolver(r.clone(), Some(Arc::new(store)));
        assert!(w
            .ensure_tree("weights/h3-rs/tables/f32/v2.adaln.safetensors=h3-tables/v2.adaln.safetensors")
            .unwrap());
        assert_eq!(
            std::fs::read(r.link_root.join("h3-tables/v2.adaln.safetensors")).unwrap(),
            [b'3'; 8]
        );
        let tree = r.stage_dir.join("h3-tables");
        assert!(!tree.join("omni.adaln.safetensors").exists());
        assert_eq!(
            std::fs::read_to_string(tree.join(".fv-revision")).unwrap().trim(),
            "f32"
        );
        let e = w
            .ensure_tree("weights/h3-rs/tables/f32/none.adaln.safetensors=h3-tables/none.adaln.safetensors")
            .unwrap_err();
        assert!(e.message.contains("not in"), "{}", e.message);
        // On the volume: linked, nothing fetched.
        let vol = r.volume_weights.join("h3-rs/tables/f16");
        std::fs::create_dir_all(&vol).unwrap();
        std::fs::write(vol.join("v2.adaln.safetensors"), b"v").unwrap();
        assert!(!w
            .ensure_tree("weights/h3-rs/tables/f16/v2.adaln.safetensors=h3-tables16/v2.adaln.safetensors")
            .unwrap());
        assert_eq!(
            std::fs::read(r.link_root.join("h3-tables16/v2.adaln.safetensors")).unwrap(),
            b"v"
        );
    }

    #[test]
    fn r2_prefix_entry_resolves_the_revision() {
        let dir = tempdir("w-prefix");
        let r = roots(&dir);
        let store = LocalStore::new(dir.join("r2"));
        publish(
            &store,
            "fastwan21-1.3b",
            "25e7ed7",
            &[
                ("transformer/x.safetensors", b"xxx"),
                ("tokenizer/tokenizer.json", b"{}"),
            ],
            "2026-10-11T00:00:00Z",
        );
        let w = resolver(r.clone(), Some(Arc::new(store)));
        assert!(w
            .ensure_tree("r2:fv-weights/weights/fastwan21-1.3b=fastwan")
            .unwrap());
        assert_eq!(
            std::fs::read(r.link_root.join("fastwan/transformer/x.safetensors")).unwrap(),
            b"xxx"
        );
        assert_eq!(
            std::fs::read_to_string(r.stage_dir.join("fastwan/.fv-revision"))
                .unwrap()
                .trim(),
            "25e7ed7"
        );
    }

    #[test]
    fn size_mismatch_is_refused() {
        let dir = tempdir("w-size");
        let r = roots(&dir);
        let store = LocalStore::new(dir.join("r2"));
        publish(
            &store,
            "t",
            "r1",
            &[("a.bin", b"abc")],
            "2026-10-11T00:00:00Z",
        );
        let mp = store.root.join("fv-weights/manifests/t/r1.json");
        let mut m: Value = serde_json::from_slice(&std::fs::read(&mp).unwrap()).unwrap();
        m["files"][0]["size"] = json!(99);
        std::fs::write(&mp, m.to_string()).unwrap();
        let w = resolver(r.clone(), Some(Arc::new(store)));
        let e = w.ensure_tree("weights/t").unwrap_err();
        // weights-rs reads the manifest's size and stops short of it (the 3 bytes there are).
        assert!(e.message.contains("short read at 3") && e.message.starts_with("fetch t:"), "{}", e.message);
        assert!(!r.stage_dir.join("t/a.bin").exists(), "a short file must not be renamed into place");
        let d = w.download_snapshot().unwrap();
        assert_eq!((d["tree"].as_str(), d["files"].as_u64(), d["bytes"].as_u64(), d["done"].as_bool()), (Some("t"), Some(1), Some(99), Some(true)));
        assert!(d["error"].as_str().unwrap_or("").contains("short read at 3"));
    }

    #[test]
    fn stage_copies_subdirs_and_links_the_rest() {
        let dir = tempdir("w-stage");
        let r = roots(&dir);
        let src = r.volume_weights.join("h3-8step");
        for (sub, files) in [
            ("transformer", vec!["a.safetensors", "b.safetensors"]),
            ("text_encoder", vec!["m.safetensors"]),
            ("vae", vec!["v.safetensors"]),
        ] {
            std::fs::create_dir_all(src.join(sub)).unwrap();
            for f in files {
                std::fs::write(
                    src.join(sub).join(f),
                    (0..64u8).map(|i| i.wrapping_mul(37)).collect::<Vec<_>>(),
                )
                .unwrap();
            }
        }
        std::fs::write(src.join("fastvideo_inference.json"), "{}").unwrap();
        let w = resolver(r.clone(), None);
        w.ensure_tree("weights/h3-8step").unwrap();
        assert!(w.stage("h3-8step:text_encoder,vae").unwrap());
        let dst = r.stage_dir.join("h3-8step");
        assert!(
            dst.join("text_encoder/m.safetensors").is_file()
                && !is_symlink(&dst.join("text_encoder"))
        );
        assert_eq!(
            std::fs::read(dst.join("vae/v.safetensors")).unwrap(),
            std::fs::read(src.join("vae/v.safetensors")).unwrap()
        );
        assert!(
            is_symlink(&dst.join("transformer"))
                && realpath(&dst.join("transformer")) == realpath(&src.join("transformer"))
        );
        assert!(is_symlink(&dst.join("fastvideo_inference.json")));
        assert_eq!(realpath(&r.link_root.join("h3-8step")), realpath(&dst));
        assert!(dst.join(COMPLETE_MARKER).is_file());
        assert!(!w.stage("h3-8step:text_encoder,vae").unwrap()); // nothing to copy the second time
        assert!(w.stage("h3-8step").unwrap()); // a whole tree
        assert!(
            !is_symlink(&dst.join("transformer"))
                && dst.join("transformer/b.safetensors").is_file()
        );
        let mut names: Vec<String> = std::fs::read_dir(&src)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        assert_eq!(
            names,
            [
                "fastvideo_inference.json",
                "text_encoder",
                "transformer",
                "vae"
            ]
        ); // the volume was never written
    }

    #[test]
    fn stage_skips_a_missing_sub_and_refuses_a_missing_tree() {
        let dir = tempdir("w-skip");
        let r = roots(&dir);
        std::fs::create_dir_all(r.volume_weights.join("h3-base/vae")).unwrap();
        std::fs::write(r.volume_weights.join("h3-base/vae/v"), b"v").unwrap();
        let notes = Arc::new(Mutex::new(Vec::new()));
        let n = notes.clone();
        let w = WeightsResolver::new(
            r,
            None,
            Arc::new(move |s: &str| n.lock().unwrap().push(s.to_string())),
            false,
        );
        w.ensure_tree("weights/h3-base").unwrap();
        assert!(w.stage("h3-base:nope,vae").unwrap());
        assert!(notes.lock().unwrap().iter().any(|n| n.contains("no nope")));
        let e = w.stage("absent").unwrap_err();
        assert!(e.message.contains("not on the volume"));
    }

    #[test]
    fn ensure_model_reports_stage_time_and_dry_run_links() {
        let dir = tempdir("w-model");
        let r = roots(&dir);
        std::fs::create_dir_all(r.volume_weights.join("fastwan")).unwrap();
        let w = resolver(r.clone(), None);
        let out = w
            .ensure_model(&["weights/fastwan".to_string()], &[], None, None)
            .unwrap();
        assert!(out.fetched.is_empty() && out.staged.is_empty() && out.stage_s >= 0.0);
        let dry = WeightsResolver {
            dry_run: true,
            ..resolver(r.clone(), None)
        };
        assert!(!dry.stage("fastwan").unwrap());
        assert!(!r.stage_dir.join("fastwan").exists() && is_symlink(&r.link_root.join("fastwan")));
    }

    /// Bytes of the regular files under `dir` (links not followed).
    fn du(dir: &Path) -> u64 {
        let mut files = Vec::new();
        files_under(dir, &mut files);
        files
            .iter()
            .filter_map(|f| std::fs::symlink_metadata(f).ok())
            .filter(|m| m.is_file())
            .map(|m| m.len())
            .sum()
    }

    #[test]
    fn staging_evicts_the_least_recently_used_trees_when_the_disk_is_short() {
        let dir = tempdir("w-evict");
        let r = roots(&dir);
        for t in ["a", "b", "c", "d"] {
            let d = r.volume_weights.join(t).join("transformer");
            std::fs::create_dir_all(&d).unwrap();
            std::fs::write(d.join("w.bin"), vec![b'x'; 1000]).unwrap();
            std::fs::write(r.volume_weights.join(t).join("config.json"), b"{}").unwrap();
        }
        // A fake disk of `cap` bytes holding the stage dir.
        let cap = Arc::new(std::sync::atomic::AtomicU64::new(2600));
        let stage_dir = r.stage_dir.clone();
        let cap2 = cap.clone();
        let w = WeightsResolver {
            stage_reserve: 0,
            disk_free: Arc::new(move |_: &Path| {
                Some(cap2.load(std::sync::atomic::Ordering::SeqCst).saturating_sub(du(&stage_dir)))
            }),
            ..resolver(r.clone(), None)
        };
        let stops = std::cell::Cell::new(0usize);
        let hook = || stops.set(stops.get() + 1);
        let model = |t: &str| (vec![format!("weights/{t}")], vec![format!("{t}:transformer")]);
        for t in ["a", "b"] {
            let (trees, stage) = model(t);
            let out = w.ensure_model(&trees, &stage, None, Some(&hook)).unwrap();
            assert_eq!(out.staged, stage);
            assert!(out.evicted.is_empty());
            assert!(r.stage_dir.join(t).join(LAST_USED_MARKER).is_file());
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert_eq!(stops.get(), 0);
        // c needs 1000 bytes, 600 are free: a (the oldest use) goes, b stays.
        let (trees, stage) = model("c");
        let out = w.ensure_model(&trees, &stage, None, Some(&hook)).unwrap();
        assert_eq!(out.evicted, vec!["a".to_string()]);
        assert_eq!(out.staged, stage);
        assert_eq!(stops.get(), 1, "the sidecars are stopped once, before the first removal");
        assert!(!r.stage_dir.join("a").exists());
        assert!(r.stage_dir.join("b").join(COMPLETE_MARKER).is_file());
        assert!(r.stage_dir.join("c").join(COMPLETE_MARKER).is_file());
        // a's link points back at the volume; it still resolves.
        let a = r.link_root.join("a");
        assert!(is_symlink(&a));
        assert_eq!(realpath(&a), realpath(&r.volume_weights.join("a")));
        assert!(a.join("transformer/w.bin").is_file());
        // Using b again makes it the newest: the next eviction takes c.
        std::thread::sleep(std::time::Duration::from_millis(20));
        let (trees, stage) = model("b");
        let out = w.ensure_model(&trees, &stage, None, Some(&hook)).unwrap();
        assert!(out.staged.is_empty() && out.evicted.is_empty());
        let (trees, stage) = model("d");
        let out = w.ensure_model(&trees, &stage, None, Some(&hook)).unwrap();
        assert_eq!(out.evicted, vec!["c".to_string()]);
        // A disk too small for the model even when everything else is gone.
        cap.store(900, std::sync::atomic::Ordering::SeqCst);
        let (trees, stage) = model("a");
        let e = w.ensure_model(&trees, &stage, None, Some(&hook)).unwrap_err();
        assert_eq!(e.where_, "stage");
        assert!(e.message.contains("container disk") && e.message.contains("raise the pod's disk"), "{}", e.message);
        assert!(!r.stage_dir.join("b").exists() && !r.stage_dir.join("d").exists());
        // The model's own trees are never evicted: with d kept, only b's
        // removal was available (already gone), so a smaller need fits.
        cap.store(1100, std::sync::atomic::Ordering::SeqCst);
        let (trees, stage) = model("d");
        w.ensure_model(&trees, &stage, None, Some(&hook)).unwrap();
        let (trees, stage) = model("d");
        let out = w.ensure_model(&trees, &stage, None, Some(&hook)).unwrap();
        assert!(out.evicted.is_empty() && out.staged.is_empty());
    }

    /// Serve one body at every path on a local port, in a thread.
    fn one_file_server(body: Vec<u8>) -> String {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let addr = server.server_addr().to_ip().unwrap();
        std::thread::spawn(move || {
            for req in server.incoming_requests() {
                let r = tiny_http::Response::from_data(body.clone());
                let _ = req.respond(r);
            }
        });
        format!("{}:{}", addr.ip(), addr.port())
    }

    #[test]
    fn https_trees_check_their_sha256() {
        let dir = tempdir("w-https");
        let r = roots(&dir);
        let body = b"not really a safetensors file".to_vec();
        let good = {
            use sha2::Digest;
            format!("{:x}", sha2::Sha256::digest(&body))
        };
        let host = one_file_server(body.clone());
        let w = WeightsResolver {
            https_scheme: "http".into(),
            ..resolver(r.clone(), None)
        };
        // A wrong digest: the part file is removed and nothing is linked.
        let bad = "0".repeat(64);
        let e = w
            .ensure_tree(&format!("https:{host}/a/x.safetensors=d/x.safetensors#sha256:{bad}"))
            .unwrap_err();
        assert!(e.to_string().contains("sha256"), "{e}");
        assert!(!r.stage_dir.join("d/x.safetensors").exists());
        assert!(!r.stage_dir.join("d/x.safetensors.part").exists());
        // The right digest: fetched once, linked, and a rerun fetches nothing.
        let fetched = w
            .ensure_tree(&format!("https:{host}/a/x.safetensors=d/x.safetensors#sha256:{good}"))
            .unwrap();
        assert!(fetched);
        assert_eq!(std::fs::read(r.link_root.join("d/x.safetensors")).unwrap(), body);
        let again = w
            .ensure_tree(&format!("https:{host}/a/x.safetensors=d/x.safetensors#sha256:{good}"))
            .unwrap();
        assert!(!again);
    }

    struct Denied;
    impl ObjectStore for Denied {
        fn put_file(&self, _: &str, _: &str, _: &Path, _: Option<&str>) -> anyhow::Result<()> {
            anyhow::bail!("AccessDenied")
        }
        fn get_file(&self, _: &str, _: &str, _: &Path) -> anyhow::Result<u64> {
            anyhow::bail!("AccessDenied")
        }
        fn get_bytes(&self, _: &str, _: &str) -> anyhow::Result<Vec<u8>> {
            anyhow::bail!("AccessDenied")
        }
        fn list_keys(&self, _: &str, _: &str) -> anyhow::Result<Vec<(String, u64)>> {
            anyhow::bail!("AccessDenied: ListObjectsV2")
        }
        fn head_size(&self, _: &str, _: &str) -> anyhow::Result<Option<u64>> {
            anyhow::bail!("AccessDenied")
        }
        fn presign_get(&self, _: &str, _: &str, _: u64) -> String {
            String::new()
        }
    }

    #[test]
    fn object_store_failure_is_a_stage_error() {
        let dir = tempdir("w-denied");
        let w = resolver(roots(&dir), Some(Arc::new(Denied)));
        let e = w
            .ensure_tree("r2:fv-weights/weights/fastwan21-1.3b=fastwan")
            .unwrap_err();
        assert!(
            e.where_ == "stage" && e.message.contains("AccessDenied"),
            "{}",
            e.message
        );
    }
}
