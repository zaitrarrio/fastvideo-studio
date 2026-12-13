// The app shell's layout state (web/js/layout.js): which views are tabs, which are pinned beside
// them, what each screen size shows; and the in-place editor's draft rules (web/js/inplace.js).
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { VIEWS, sizeOf, defaultLayout, loadLayout, reduce, resolve, BREAKS } from "../web/js/layout.js";
import { draftOf, isDirty, cleanDraft } from "../web/js/inplace.js";

describe("the layout", () => {
  test("three sizes: a phone, a window, a wide screen", () => {
    assert.equal(sizeOf(390), "narrow");
    assert.equal(sizeOf(BREAKS.narrow - 1), "narrow");
    assert.equal(sizeOf(BREAKS.narrow), "medium");
    assert.equal(sizeOf(1280), "medium");
    assert.equal(sizeOf(BREAKS.wide), "wide");
    assert.equal(sizeOf(1920), "wide");
    assert.deepEqual(VIEWS.map((v) => v.id), ["compose", "output", "queue", "session", "log", "endpoint"]);
  });

  test("wide: the form is a sidebar, pinned views sit in the dock, the rest are tabs", () => {
    const s = defaultLayout();
    assert.deepEqual(resolve(s, "wide"), { size: "wide", sidebar: true, tabs: ["output", "log", "endpoint"], docked: ["queue", "session"], active: "output" });
    const pinned = reduce(s, { type: "pin", view: "log" });
    assert.deepEqual(resolve(pinned, "wide").docked, ["queue", "session", "log"]);
    assert.deepEqual(resolve(pinned, "wide").tabs, ["output", "endpoint"]);
    const un = reduce(pinned, { type: "unpin", view: "queue" });
    assert.deepEqual(resolve(un, "wide").docked, ["session", "log"]);
    // The unpinned view opens as the tab, so it does not vanish from under the pointer.
    assert.equal(resolve(un, "wide").active, "queue");
    // The output is the stage: it cannot be pinned away, and the form is not a view to pin.
    assert.deepEqual(reduce(s, { type: "pin", view: "output" }), s);
    assert.deepEqual(reduce(s, { type: "pin", view: "compose" }), s);
    assert.deepEqual(reduce(s, { type: "pin", view: "nope" }), s);
  });

  test("showing a pinned view on a wide screen does not move it; elsewhere it is the tab", () => {
    const s = reduce(defaultLayout(), { type: "show", view: "queue" });
    assert.equal(resolve(s, "wide").active, "output");
    assert.deepEqual(resolve(s, "wide").docked, ["queue", "session"]);
    assert.equal(resolve(s, "medium").active, "queue");
    assert.deepEqual(resolve(s, "medium"), { size: "medium", sidebar: true, tabs: ["output", "queue", "session", "log", "endpoint"], docked: [], active: "queue" });
  });

  test("medium: no dock; the sidebar folds away and comes back", () => {
    let s = defaultLayout();
    assert.equal(resolve(s, "medium").sidebar, true);
    s = reduce(s, { type: "toggleSidebar" });
    assert.equal(resolve(s, "medium").sidebar, false);
    assert.equal(resolve(s, "wide").sidebar, false);
    s = reduce(s, { type: "toggleSidebar" });
    assert.equal(resolve(s, "medium").sidebar, true);
  });

  test("narrow: one view at a time, the form among them", () => {
    let s = defaultLayout();
    const r = resolve(s, "narrow");
    assert.deepEqual(r, { size: "narrow", sidebar: false, tabs: ["compose", "output", "queue", "session", "log", "endpoint"], docked: [], active: "compose" });
    s = reduce(s, { type: "show", view: "output" });
    assert.equal(resolve(s, "narrow").active, "output");
    // Back on a wider screen the form is the sidebar again, not a tab.
    s = reduce(s, { type: "show", view: "compose" });
    assert.equal(resolve(s, "narrow").active, "compose");
    assert.equal(resolve(s, "medium").active, "output");
    assert.equal(resolve(s, "medium").sidebar, true);
  });

  test("panels collapse, folds remember, widths stay in bounds", () => {
    let s = defaultLayout();
    s = reduce(s, { type: "collapse", view: "queue", on: true });
    assert.equal(s.collapsed.queue, true);
    s = reduce(s, { type: "collapse", view: "queue" });
    assert.equal(s.collapsed.queue, false);
    s = reduce(s, { type: "fold", id: "cmd", open: true });
    assert.equal(s.folds.cmd, true);
    s = reduce(s, { type: "resize", which: "side", px: 9999 });
    assert.equal(s.sideW, 640);
    s = reduce(s, { type: "resize", which: "side", px: 10 });
    assert.equal(s.sideW, 300);
    s = reduce(s, { type: "resize", which: "dock", px: 333.4 });
    assert.equal(s.dockW, 333);
    assert.equal(reduce(s, { type: "what" }), s);
  });

  test("a saved layout is read back; nonsense falls to the defaults", () => {
    const s = reduce(reduce(defaultLayout(), { type: "pin", view: "log" }), { type: "show", view: "endpoint" });
    assert.deepEqual(loadLayout(JSON.stringify(s)), s);
    assert.deepEqual(loadLayout("{bad"), defaultLayout());
    assert.deepEqual(loadLayout(null), defaultLayout());
    const odd = loadLayout(JSON.stringify({ active: "ghost", narrow: 7, pinned: ["output", "log", "log", "x"], sidebar: "yes", sideW: "wide", folds: { cmd: 1 }, collapsed: null }));
    assert.equal(odd.active, "output"); assert.equal(odd.narrow, "compose");
    assert.deepEqual(odd.pinned, ["log"]);
    assert.equal(odd.sidebar, true); assert.equal(odd.sideW, defaultLayout().sideW);
    assert.deepEqual(odd.folds, { cmd: true }); assert.deepEqual(odd.collapsed, {});
  });
});

describe("in-place editing", () => {
  const fields = [{ name: "name" }, { name: "descriptor" }, { name: "notes" }];
  test("an edit works on a draft: the value changes on save, never before", () => {
    const card = { id: "mara", kind: "character", name: "Mara", descriptor: "a wiry woman", notes: "" };
    const draft = draftOf(card, fields);
    assert.deepEqual(draft, { name: "Mara", descriptor: "a wiry woman", notes: "" });
    draft.descriptor = "a wiry woman in a green jacket";
    assert.equal(card.descriptor, "a wiry woman");
    assert.equal(isDirty(card, draft, fields), true);
    assert.equal(isDirty(card, draftOf(card, fields), fields), false);
  });
  test("a saved draft is trimmed; fields it does not name are left alone", () => {
    assert.deepEqual(cleanDraft(fields, { name: "  Mara ", descriptor: "x\n", notes: undefined, extra: 1 }), { name: "Mara", descriptor: "x", notes: "" });
    assert.equal(isDirty({ name: "Mara" }, { name: " Mara " }, [{ name: "name" }]), false);
  });
});
