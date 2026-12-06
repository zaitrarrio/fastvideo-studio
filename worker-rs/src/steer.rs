//! Steering a story stream: directions arrive from the API, the page or a chat
//! channel, are moderated on arrival, queued, and merged into ONE direction per
//! segment when the next segment is expanded (docs/story-streams.md). Feeding raw
//! chat to the expander makes the stream lurch.
//!
//! The rules are unreel-cloudflare's (`src/stream/steering.ts`): owner (API)
//! directions outrank crowd ones; crowd directions are grouped by their
//! normalised text and the group with the most votes wins (ties: the earliest).
//! Not ported: the LLM merge of several crowd candidates and Llama Guard; the
//! blocklist is `STUDIO_STORY_BLOCKLIST` (comma separated) and is empty by
//! default.

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Channel {
    /// The owner: the API, the pod's own page, MCP.
    Api,
    Web,
    Sms,
    Whatsapp,
    Email,
}

impl Channel {
    pub fn parse(s: &str) -> Option<Channel> {
        Some(match s {
            "api" => Channel::Api,
            "web" => Channel::Web,
            "sms" => Channel::Sms,
            "whatsapp" => Channel::Whatsapp,
            "email" => Channel::Email,
            _ => return None,
        })
    }

    fn weight(self) -> u32 {
        if self == Channel::Api {
            3
        } else {
            1
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Queued {
    pub id: String,
    pub text: String,
    pub channel: Channel,
    pub sender: Option<String>,
    pub received_ms: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Merged {
    /// The id reported in `direction.accepted` / `segment.delivered`.
    pub id: String,
    pub text: String,
    /// Every queued direction folded into this one.
    pub source_ids: Vec<String>,
    pub votes: u32,
}

pub const MAX_DIRECTION_CHARS: usize = 500;

/// A direction's text if it may be queued, else why not.
pub fn moderate(text: &str, blocklist: &[String]) -> Result<String, String> {
    let t: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if t.is_empty() {
        return Err("empty direction".into());
    }
    if t.chars().count() > MAX_DIRECTION_CHARS {
        return Err(format!(
            "a direction is at most {MAX_DIRECTION_CHARS} characters"
        ));
    }
    if t.chars().any(|c| c.is_control()) {
        return Err("control characters".into());
    }
    let low = normalize(&t);
    if let Some(w) = blocklist
        .iter()
        .filter(|w| !w.trim().is_empty())
        .find(|w| low.contains(&normalize(w)))
    {
        let _ = w;
        return Err("the direction was refused by the blocklist".into());
    }
    Ok(t)
}

/// The blocklist from `STUDIO_STORY_BLOCKLIST` (comma separated).
pub fn blocklist_from(env: Option<&str>) -> Vec<String> {
    env.unwrap_or("")
        .split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

pub fn normalize(text: &str) -> String {
    let s: String = text
        .to_lowercase()
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c.is_whitespace() {
                c
            } else {
                ' '
            }
        })
        .collect();
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// One direction for the next segment out of everything queued, or None.
pub fn merge(queue: &[Queued]) -> Option<Merged> {
    if queue.is_empty() {
        return None;
    }
    let owner: Vec<&Queued> = queue.iter().filter(|q| q.channel == Channel::Api).collect();
    if !owner.is_empty() {
        // The owner wins outright; several of them in one segment run in order.
        return Some(Merged {
            id: owner[0].id.clone(),
            text: owner
                .iter()
                .map(|q| q.text.trim_end_matches('.').to_string())
                .collect::<Vec<_>>()
                .join("; then "),
            source_ids: owner.iter().map(|q| q.id.clone()).collect(),
            votes: owner.iter().map(|q| q.channel.weight()).sum(),
        });
    }
    struct Group<'a> {
        key: String,
        first: &'a Queued,
        ids: Vec<String>,
        votes: u32,
    }
    let mut groups: Vec<Group> = Vec::new();
    for q in queue {
        let key = normalize(&q.text);
        match groups.iter_mut().find(|g| g.key == key) {
            Some(g) => {
                g.ids.push(q.id.clone());
                g.votes += q.channel.weight();
            }
            None => groups.push(Group {
                key,
                first: q,
                ids: vec![q.id.clone()],
                votes: q.channel.weight(),
            }),
        }
    }
    // Most votes; the earliest group among equals (max_by_key keeps the last, so reverse).
    let best = groups.iter().rev().max_by_key(|g| g.votes)?;
    Some(Merged {
        id: best.first.id.clone(),
        text: best.first.text.clone(),
        source_ids: queue.iter().map(|q| q.id.clone()).collect(),
        votes: best.votes,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn q(id: &str, text: &str, channel: Channel, at: u64) -> Queued {
        Queued {
            id: id.into(),
            text: text.into(),
            channel,
            sender: None,
            received_ms: at,
        }
    }

    #[test]
    fn moderation_trims_limits_and_blocks() {
        assert_eq!(
            moderate("  the storm \n breaks ", &[]).unwrap(),
            "the storm breaks"
        );
        assert!(moderate("   ", &[]).is_err());
        assert!(moderate(&"x".repeat(501), &[]).is_err());
        assert!(moderate("bad\u{7}text", &[]).is_err());
        let bl = blocklist_from(Some("forbidden word, , other"));
        assert_eq!(bl, vec!["forbidden word", "other"]);
        assert!(moderate("a Forbidden-Word here", &bl).is_err());
        assert!(moderate("fine", &bl).is_ok());
    }

    #[test]
    fn the_owner_outranks_the_crowd_and_several_owner_directions_run_in_order() {
        let queue = vec![
            q("1", "the lights go out", Channel::Sms, 1),
            q("2", "the lights go out", Channel::Whatsapp, 2),
            q("3", "Mara runs for the lighthouse", Channel::Api, 3),
            q("4", "a second owner beat.", Channel::Api, 4),
        ];
        let m = merge(&queue).unwrap();
        assert_eq!(m.id, "3");
        assert_eq!(
            m.text,
            "Mara runs for the lighthouse; then a second owner beat"
        );
        assert_eq!(m.source_ids, vec!["3", "4"]);
    }

    #[test]
    fn the_crowd_votes_by_normalised_text_and_ties_go_to_the_earliest() {
        let queue = vec![
            q("1", "Storm breaks!", Channel::Sms, 1),
            q("2", "a ship appears", Channel::Sms, 2),
            q("3", "storm   breaks", Channel::Email, 3),
            q("4", "something else", Channel::Web, 4),
        ];
        let m = merge(&queue).unwrap();
        assert_eq!(
            (m.id.as_str(), m.text.as_str(), m.votes),
            ("1", "Storm breaks!", 2)
        );
        assert_eq!(
            m.source_ids,
            vec!["1", "2", "3", "4"],
            "everything queued is folded into the segment"
        );
        let tie = vec![
            q("a", "one", Channel::Sms, 1),
            q("b", "two", Channel::Sms, 2),
        ];
        assert_eq!(merge(&tie).unwrap().id, "a");
        assert!(merge(&[]).is_none());
    }
}
