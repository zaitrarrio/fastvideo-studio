# The stream player

Segments, Story and a Live stream's recording play in one player (`studio/web/js/clipplayer.js`; the rules are
`timeline.js`, held by `studio/tests/timeline.test.mjs`).

- **It plays continuously.** Clips are laid end to end as one video; the next clip loads into a second `<video>`
  while one plays, so a boundary does not stall. When the newest clip ends, the player waits ("Waiting for the next
  clip…") and plays the next one the moment it is ready.
- **Rewind to any clip made so far.** The scrubber spans every clip (ticks mark the boundaries); drag it, click it, use
  ← / → (5 s), Shift+← / → (previous / next clip), Home (the start) or the ⏮ ⏭ buttons. After a rewind it plays on in
  order from there: it does not skip ahead, and new clips arriving do not pull the viewer forward.
- **Jump to the newest.** The badge reads `● LIVE` at the newest clip, and `⏩ n clips behind · go live` otherwise;
  End (or the badge) goes to the start of the newest clip and follows from there, so a clip made while you watch
  plays on its own.
- A clip's length is the one its file reports once loaded, else the pod's `duration_sec`, else 5 s.
- Story: what has played is what the pod is told (`ack`), so a rewind does not make it generate more; Segments: the
  list marks the clip on screen.

## Live streams (WebRTC) have no history, so the page records one

Cloudflare keeps no window of a live WHEP stream for a viewer (its HLS answers 500 for a WHIP input), so
`liverec.js` records the stream the page is playing, in this tab: a `MediaRecorder` restarted every 6 s makes
self-contained webm chunks (the newest 60, about 6 minutes; older ones are dropped), and `⏪ Rewind` plays them in
the same player (a recorded webm has no length, so the player makes it seekable first). `● go live` returns to the
live picture, as does catching up with the newest chunk. When the stream ends the recording stays: `▶ Review the
recording`. A new stream clears it. Nothing is uploaded; closing the tab loses it.

Limits: a chunk boundary can drop a few frames (the recorder restarts); the recording is what *this tab* received
(it starts when the page starts playing); no MediaRecorder (Safari before 14.1) means no rewind, the live picture
plays as before. Tested in headless Chromium against a stubbed WHEP peer (a canvas stream), not against Cloudflare:
`node studio/tests/screenshot.cjs --live`; also `--story` and `--segments`.
