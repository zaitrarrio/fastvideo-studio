//! The AdaLN tables an `h3 serve` computed, shared between pods through the object store.
//!
//! A recipe without a tables file (`h3-turbo4` / `-turbo8` / `h3-cfg`) has its tables computed
//! by the engine at start, ~46 s on the real model, and kept in a `--tables-cache` file on the
//! pod's disk (h3-rs#23). That file dies with the pod. Here it is uploaded once it exists and
//! fetched before an engine starts without it, so the cost is once per recipe and worker
//! image, wherever the pod runs. The engine still decides whether a file fits (variant,
//! transformer, recipe, timesteps) and recomputes one that does not. Best effort throughout: a
//! store error is a log line and the engine computes as before.

use crate::r2::ObjectStore;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// Keys this process has published or found already there.
static PUBLISHED: Mutex<Option<HashSet<String>>> = Mutex::new(None);

/// The `--tables-cache` file of an `h3 serve` command line.
pub fn cache_file(argv: &[String]) -> Option<PathBuf> {
    let i = argv.iter().position(|a| a == "--tables-cache")?;
    argv.get(i + 1).map(PathBuf::from)
}

/// The object key of a cache file under `prefix`.
pub fn key(prefix: &str, file: &Path) -> Option<String> {
    let name = file.file_name()?.to_str()?;
    Some(format!("{}/{name}", prefix.trim_end_matches('/')))
}

/// The prefix for a worker image: tables computed by one engine build are not handed to
/// another.
pub fn prefix_for(image: &str) -> String {
    let tag: String = image
        .rsplit('/')
        .next()
        .unwrap_or(image)
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '-'
            }
        })
        .collect();
    format!(
        "cache/h3-tables/{}",
        if tag.is_empty() { "local" } else { &tag }
    )
}

/// Before the engine starts: bring the recipe's file from the store when the pod has none.
/// True when a file was fetched.
pub fn fetch(
    store: Option<&dyn ObjectStore>,
    bucket: Option<&str>,
    prefix: Option<&str>,
    argv: &[String],
    log: &dyn Fn(&str),
) -> bool {
    let (Some(store), Some(bucket), Some(prefix), Some(file)) =
        (store, bucket, prefix, cache_file(argv))
    else {
        return false;
    };
    let Some(key) = key(prefix, &file) else {
        return false;
    };
    if file.is_file() {
        return false;
    }
    match store.head_size(bucket, &key) {
        Ok(Some(size)) if size > 0 => {}
        Ok(_) => return false,
        Err(e) => {
            log(&format!("tables share: {key}: {e:#}"));
            return false;
        }
    }
    let tmp = file.with_extension("fetch");
    let got = (|| -> anyhow::Result<u64> {
        if let Some(dir) = file.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let n = store.get_file(bucket, &key, &tmp)?;
        std::fs::rename(&tmp, &file)?;
        Ok(n)
    })();
    match got {
        Ok(n) => {
            log(&format!(
                "tables share: fetched {key} ({:.1} MB)",
                n as f64 / 1e6
            ));
            PUBLISHED
                .lock()
                .unwrap()
                .get_or_insert_with(HashSet::new)
                .insert(key);
            true
        }
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            log(&format!("tables share: fetching {key}: {e:#}"));
            false
        }
    }
}

/// After the engine is ready: publish the file it wrote, once. True when it was uploaded.
pub fn publish(
    store: Option<&dyn ObjectStore>,
    bucket: Option<&str>,
    prefix: Option<&str>,
    argv: &[String],
    log: &dyn Fn(&str),
) -> bool {
    let (Some(store), Some(bucket), Some(prefix), Some(file)) =
        (store, bucket, prefix, cache_file(argv))
    else {
        return false;
    };
    let Some(key) = key(prefix, &file) else {
        return false;
    };
    if !file.is_file()
        || PUBLISHED
            .lock()
            .unwrap()
            .get_or_insert_with(HashSet::new)
            .contains(&key)
    {
        return false;
    }
    let done = (|| -> anyhow::Result<bool> {
        let size = std::fs::metadata(&file)?.len();
        // Already there at this size: another pod published the same recipe's tables.
        if store.head_size(bucket, &key)? == Some(size) {
            return Ok(false);
        }
        store.put_file(bucket, &key, &file, Some("application/octet-stream"))?;
        Ok(true)
    })();
    match done {
        Ok(up) => {
            PUBLISHED
                .lock()
                .unwrap()
                .get_or_insert_with(HashSet::new)
                .insert(key.clone());
            if up {
                log(&format!("tables share: published {key}"));
            }
            up
        }
        Err(e) => {
            log(&format!("tables share: publishing {key}: {e:#}"));
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::r2::LocalStore;

    #[test]
    fn a_recipes_tables_are_published_once_and_fetched_by_a_pod_without_them() {
        let dir = crate::tempdir("tables-share");
        let store = LocalStore::new(dir.join("r2"));
        let s: Option<&dyn ObjectStore> = Some(&store);
        let prefix = prefix_for("ghcr.io/zaitrarrio/fastvideo-studio-worker:sha-abc1234");
        assert_eq!(
            prefix,
            "cache/h3-tables/fastvideo-studio-worker-sha-abc1234"
        );
        let logs = Mutex::new(Vec::new());
        let log = |m: &str| logs.lock().unwrap().push(m.to_string());
        let argv = |pod: &str| -> Vec<String> {
            [
                "h3",
                "serve",
                "--variant",
                "h3-turbo4",
                "--tables-cache",
                dir.join(pod).join("tables/00ab.tables").to_str().unwrap(),
            ]
            .iter()
            .map(|s| s.to_string())
            .collect()
        };
        // Pod A: nothing to fetch; nothing to publish until the engine has written the file.
        let a = argv("a");
        assert!(!fetch(s, Some("b"), Some(&prefix), &a, &log));
        assert!(!publish(s, Some("b"), Some(&prefix), &a, &log));
        std::fs::create_dir_all(dir.join("a/tables")).unwrap();
        std::fs::write(dir.join("a/tables/00ab.tables"), b"the tables").unwrap();
        assert!(publish(s, Some("b"), Some(&prefix), &a, &log));
        assert!(
            !publish(s, Some("b"), Some(&prefix), &a, &log),
            "published once"
        );
        // Pod B, the same recipe and image: fetched before its engine starts.
        let b = argv("b");
        assert!(fetch(s, Some("b"), Some(&prefix), &b, &log));
        assert_eq!(
            std::fs::read(dir.join("b/tables/00ab.tables")).unwrap(),
            b"the tables"
        );
        assert!(
            !fetch(s, Some("b"), Some(&prefix), &b, &log),
            "a pod that has the file fetches nothing"
        );
        // Another image, another recipe, no store or no cache flag: nothing.
        let c = argv("c");
        assert!(!fetch(
            s,
            Some("b"),
            Some(&prefix_for("img:sha-other")),
            &c,
            &log
        ));
        let other: Vec<String> = [
            "h3",
            "serve",
            "--tables-cache",
            dir.join("c/tables/ffff.tables").to_str().unwrap(),
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        assert!(!fetch(s, Some("b"), Some(&prefix), &other, &log));
        assert!(!fetch(None, Some("b"), Some(&prefix), &c, &log));
        assert!(!fetch(s, Some("b"), None, &c, &log));
        assert!(!fetch(
            s,
            Some("b"),
            Some(&prefix),
            &["h3".to_string(), "serve".to_string()],
            &log
        ));
        assert!(!dir.join("c").exists());
    }
}
