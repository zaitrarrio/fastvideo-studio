import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { parseCast, parseScript, storyBody, playable, storyText, eventLine, castFromCards, cardsOf, idFor } from "../web/js/story.js";

describe("story form helpers", () => {
  test("the cast: four fields, three fields for a character, comments, errors by line", () => {
    const ok = parseCast("# the cast\nmara | character | Mara | a wiry woman, silver hair\nharbor | location | the harbor | a rain-slick stone harbor | at night\ntom | Tom | a young sailor");
    assert.equal(ok.error, "");
    assert.deepEqual(ok.entities.map((e) => [e.id, e.kind]), [["mara", "character"], ["harbor", "location"], ["tom", "character"]]);
    assert.equal(ok.entities[1].descriptor, "a rain-slick stone harbor | at night");
    assert.match(parseCast("Mara | character | Mara | x").error, /line 1.*id is 1 to 40/);
    assert.match(parseCast("a | ghost | A | x").error, /kind is character, location or prop/);
    assert.match(parseCast("a | character | A | x\na | prop | B | y").error, /line 2.*used twice/);
    assert.match(parseCast("a | character").error, /id \| kind \| name \| descriptor/);
    assert.deepEqual(parseCast("").entities, []);
  });

  test("the cards: the engine's four fields, empty cards skipped, errors name the card", () => {
    const cards = [
      { id: "mara", kind: "character", name: "Mara", descriptor: "a wiry woman", notes: "the smuggler" },
      { id: "", kind: "prop", name: "", descriptor: "", notes: "" },
      { id: "harbor", kind: "location", name: "the harbor", descriptor: " a rain-slick stone harbor ", notes: "" },
    ];
    assert.deepEqual(castFromCards(cards), { entities: [{ id: "mara", kind: "character", name: "Mara", descriptor: "a wiry woman" }, { id: "harbor", kind: "location", name: "the harbor", descriptor: "a rain-slick stone harbor" }], error: "" });
    assert.match(castFromCards([{ id: "Mara", kind: "character", name: "Mara", descriptor: "x" }]).error, /^Character 1 \(Mara\): the id is 1 to 40/);
    assert.match(castFromCards([{ id: "a", kind: "ghost", name: "A", descriptor: "x" }]).error, /Card 1 \(A\): the kind/);
    assert.match(castFromCards([{ id: "a", kind: "prop", name: "", descriptor: "x" }]).error, /^Prop 1: a name is required/);
    assert.match(castFromCards([{ id: "a", kind: "prop", name: "A", descriptor: "" }]).error, /descriptor is required/);
    assert.match(castFromCards([{ id: "a", kind: "prop", name: "A", descriptor: "x".repeat(601) }]).error, /over 600/);
    assert.match(castFromCards([cards[0], { ...cards[0], kind: "prop" }]).error, /Prop 2 \(Mara\): the id mara is used twice/);
    assert.deepEqual(castFromCards(null), { entities: [], error: "" });
    // A developed bible's cards, in cast / locations / props order, with notes kept.
    const b = { cast: [{ id: "mara", kind: "character", name: "Mara", descriptor: "d", notes: "n" }], locations: [{ id: "h", kind: "location", name: "H", descriptor: "d2" }], props: [] };
    assert.deepEqual(cardsOf(b), [{ id: "mara", kind: "character", name: "Mara", descriptor: "d", notes: "n" }, { id: "h", kind: "location", name: "H", descriptor: "d2", notes: "" }]);
    assert.equal(idFor("The Harbor!"), "the-harbor");
    assert.equal(idFor("Zoë"), "zoe");
    assert.equal(idFor("mara", ["mara", "mara-2"]), "mara-3");
    assert.equal(idFor("???"), "card");
  });

  test("the script: one beat a line, `! ` for a prompt as written", () => {
    assert.deepEqual(parseScript("Mara lights the lamp\n\n! RAW prompt\n"), [{ text: "Mara lights the lamp" }, { text: "RAW prompt", upsample: false }]);
  });

  test("the request: the world, the generation limits as the pod takes them", () => {
    const f = { title: " Harbor ", premise: " Noir. ", style: "35mm", cast: "mara | character | Mara | a wiry woman", model: "h3-plug4", engine: "h3", seconds: "5", lookahead: "2", buffer: "2", max: "30", upsample: true, resolution: "480p", aspect: "16:9", seed: "7", script: "", onEnd: "stop" };
    const b = storyBody(f);
    assert.equal(b.title, "Harbor");
    assert.deepEqual(b.world, { premise: "Noir.", style: "35mm", entities: [{ id: "mara", kind: "character", name: "Mara", descriptor: "a wiry woman" }] });
    assert.deepEqual(b.generation, { model: "h3-plug4", continuity: "last_frame", segmentSeconds: 5, lookahead: 2, bufferSegments: 2, maxSegments: 30, upsample: true, resolution: "480p", aspectRatio: "16:9", seed: 7 });
    assert.equal(b.script, undefined);
    assert.equal(storyBody({ ...f, engine: "h3" }).generation.continuity, "last_frame");
    assert.equal(storyBody({ ...f, engine: "fastvideo", model: "sfwan21-1.3b" }).generation.continuity, "native");
    assert.equal(storyBody({ ...f, seed: "" }).generation.seed, undefined);
    assert.equal(storyBody({ ...f, script: "one\ntwo", onEnd: "loop" }).onScriptEnd, "loop");
    assert.match(storyBody({ ...f, premise: " " }).error, /premise/);
    assert.match(storyBody({ ...f, cast: "x" }).error, /Cast line 1/);
    // The cast as cards, as the page sends it.
    const cards = storyBody({ ...f, cast: [{ id: "mara", kind: "character", name: "Mara", descriptor: "a wiry woman", notes: "kept on the page" }] });
    assert.deepEqual(cards.world.entities, [{ id: "mara", kind: "character", name: "Mara", descriptor: "a wiry woman" }]);
    assert.match(storyBody({ ...f, cast: [{ id: "", kind: "character", name: "Mara", descriptor: "x" }] }).error, /Character 1 \(Mara\): the id/);
  });

  test("playable segments are the finished ones with a video, in order; the texts", () => {
    const v = { id: "story_1", title: "Harbor", mode: "director", state: "paused", ready: 2, queued: 1,
      segments: [{ index: 0, status: "succeeded", video_url: "u0" }, { index: 1, status: "failed" }, { index: 2, status: "succeeded", video_url: "u2" }, { index: 3, status: "running" }] };
    assert.deepEqual(playable(v).map((s) => s.index), [0, 2]);
    assert.equal(playable(null).length, 0);
    assert.match(storyText(v), /Harbor · director · paused.*4 segments, 2 ready, 1 failed, 1 direction waiting/);
    assert.match(storyText(null), /No story/);
    assert.equal(eventLine({ type: "segment.failed", data: { segmentIndex: 3, error: "boom" } }), "#3 failed: boom");
    assert.match(eventLine({ type: "segment.expanded", data: { segmentIndex: 1, by: "fallback", cut: true, summary: "s" } }), /prompt model unavailable.*a cut/);
    assert.equal(eventLine({ type: "future.event" }), "future.event");
  });
});
