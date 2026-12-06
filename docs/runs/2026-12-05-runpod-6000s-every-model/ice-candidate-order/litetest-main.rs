use std::time::{Duration, Instant};
use str0m::change::{SdpAnswer, SdpOffer};
use str0m::media::{Direction, MediaKind};
use str0m::{Candidate, Output, Rtc};

fn drain(rtc: &mut Rtc, t0: Instant, ms: u64, label: &str) -> usize {
    let mut n = 0;
    let mut now = t0;
    let end = t0 + Duration::from_millis(ms);
    while now < end {
        match rtc.poll_output() {
            Ok(Output::Transmit(t)) => { n += 1; println!("{label}: TRANSMIT {} -> {} ({} bytes)", t.source, t.destination, t.contents.len()); }
            Ok(Output::Event(e)) => println!("{label}: event {:?}", e),
            Ok(Output::Timeout(t)) => { now = t.max(now + Duration::from_millis(1)); let _ = rtc.handle_input(str0m::Input::Timeout(now)); }
            Err(e) => { println!("{label}: err {e}"); break; }
        }
    }
    n
}

fn main() {
    let now = Instant::now();
    let variant = std::env::args().nth(1).unwrap_or_default();
    let mut off = Rtc::new(now);
    off.add_local_candidate(Candidate::host("172.19.0.2:33807".parse().unwrap(), "udp").unwrap());
    let mut api = off.sdp_api();
    api.add_media(MediaKind::Video, Direction::SendOnly, None, None, None);
    let (offer, pending) = api.apply().unwrap();
    let offer_s = offer.to_sdp_string();

    let mut ans = Rtc::builder().set_ice_lite(true).build(now);
    ans.add_local_candidate(Candidate::host("141.101.90.0:1473".parse().unwrap(), "udp").unwrap());
    let a = ans.sdp_api().accept_offer(SdpOffer::from_sdp_string(&offer_s).unwrap()).unwrap();
    let mut answer_s = a.to_sdp_string();
    {
        let real_uf = answer_s.lines().find_map(|l| l.strip_prefix("a=ice-ufrag:")).unwrap().trim().to_string();
        let mut out = String::new();
        for l in answer_s.clone().split("\r\n") {
            if l.starts_with("a=candidate:") {
                // strip str0m's own ufrag extra, keep the base candidate
                let base = l.split(" ufrag ").next().unwrap().to_string();
                let uf = "33ad99981dc9138e582df7a4e7075e685c6fd9b0567bdee4dd983fe14ff35e81";
                let extras = match variant.as_str() {
                    "gen" => " generation 0".to_string(),
                    "ufrag-gen" => format!(" ufrag {uf} generation 0"),
                    "ufrag-gen-c2" | "ufrag-gen-c2-end" => format!(" ufrag {uf} generation 0"),
                    "gen-ufrag" => format!(" generation 0 ufrag {uf}"),
                    "gen-uf-same" => format!(" generation 0 ufrag {real_uf}"),
                    "uf-same" => format!(" ufrag {real_uf}"),
                    "uf-same-gen" => format!(" ufrag {real_uf} generation 0"),
                    "uf-same-gen-c2" => format!(" ufrag {real_uf} generation 0"),
                    "uf-diff" => format!(" ufrag {uf}"),
                    "ufrag-same" => " ufrag z4tZMsPty8hX45Vu generation 0".to_string(),
                    _ => String::new(),
                };
                let c1 = format!("{base}{extras}");
                out += &format!("{c1}\r\n");
                if variant.ends_with("c2") || variant.contains("-c2") { out += &format!("{}\r\n", c1.replacen(" 1 udp", " 2 udp", 1)); }
            } else if !l.is_empty() { out += &format!("{l}\r\n"); }
        }
        if variant.ends_with("end") { out += "a=end-of-candidates\r\n"; }
        answer_s = out;
    }
    println!("--- answer ---\n{answer_s}");
    let r = off.sdp_api().accept_answer(pending, SdpAnswer::from_sdp_string(&answer_s).unwrap());
    println!("accept_answer: {:?}", r.map(|_| ()));
    let n = drain(&mut off, now, 600, "offerer");
    println!("offerer transmitted {n} packets");
}
