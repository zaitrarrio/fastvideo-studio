// The app shell: the form as a sidebar, the views as tabs, views pinned beside the tabs in a
// dock, and what each of that becomes on a smaller screen.
//
//   wide    (≥ 1360 px)  sidebar | tabs + the active view | dock (the pinned views, stacked)
//   medium  (≥ 760 px)   sidebar | tabs + the active view      (pinned views are tabs again)
//   narrow  (< 760 px)   one view at a time; the form is the first tab; the tabs sit at the bottom
//
// The state is one small object in localStorage (`studio.layout`), changed only through `reduce`,
// and `resolve` says what a screen size shows of it; both are pure (tests/layout.test.mjs). `mount`
// is the DOM: it moves the view sections between the main column and the dock, draws the tabs and
// each view's tools (pin, collapse), keeps the folds' open state, and resizes the sidebar.

export const VIEWS = [
  { id: "compose", label: "Compose", narrowOnly: true },
  { id: "output", label: "Output" },
  { id: "queue", label: "Queue", pinnable: true },
  { id: "session", label: "Session", pinnable: true },
  { id: "log", label: "Log", pinnable: true },
  { id: "endpoint", label: "Endpoint", pinnable: true },
];
const BY_ID = Object.fromEntries(VIEWS.map((v) => [v.id, v]));
export const BREAKS = { narrow: 760, wide: 1360 };
const SIDE = { min: 300, max: 640, dflt: 400 };
const DOCK = { min: 260, max: 560, dflt: 340 };
export const LAYOUT_KEY = "studio.layout";

export const sizeOf = (width) => (width < BREAKS.narrow ? "narrow" : width < BREAKS.wide ? "medium" : "wide");

export function defaultLayout() {
  return { active: "output", narrow: "compose", pinned: ["queue", "session"], sidebar: true, sideW: SIDE.dflt, dockW: DOCK.dflt, folds: {}, collapsed: {} };
}

const clamp = (x, { min, max }) => Math.round(Math.min(max, Math.max(min, x)));
const flags = (o) => (o && typeof o === "object" && !Array.isArray(o) ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, !!v])) : {});

// A saved layout, with anything it should not hold replaced by the default.
export function loadLayout(text) {
  const d = defaultLayout();
  let v;
  try { v = JSON.parse(text || "null"); } catch { v = null; }
  if (!v || typeof v !== "object") return d;
  return {
    active: BY_ID[v.active] && !BY_ID[v.active].narrowOnly ? v.active : d.active,
    narrow: BY_ID[v.narrow] ? v.narrow : d.narrow,
    pinned: Array.isArray(v.pinned) ? [...new Set(v.pinned.filter((id) => BY_ID[id]?.pinnable))] : d.pinned,
    sidebar: typeof v.sidebar === "boolean" ? v.sidebar : d.sidebar,
    sideW: Number.isFinite(v.sideW) ? clamp(v.sideW, SIDE) : d.sideW,
    dockW: Number.isFinite(v.dockW) ? clamp(v.dockW, DOCK) : d.dockW,
    folds: flags(v.folds), collapsed: flags(v.collapsed),
  };
}

export function reduce(s, a) {
  switch (a?.type) {
    case "show": {
      if (!BY_ID[a.view]) return s;
      // The phone remembers its own tab (the form is one there); wider screens never show the form as a tab.
      return { ...s, narrow: a.view, active: BY_ID[a.view].narrowOnly ? s.active : a.view };
    }
    case "pin": return BY_ID[a.view]?.pinnable && !s.pinned.includes(a.view) ? { ...s, pinned: [...s.pinned, a.view], active: s.active === a.view ? "output" : s.active, collapsed: { ...s.collapsed, [a.view]: false } } : s;
    case "unpin": return s.pinned.includes(a.view) ? { ...s, pinned: s.pinned.filter((v) => v !== a.view), active: a.view, collapsed: { ...s.collapsed, [a.view]: false } } : s;
    case "toggleSidebar": return { ...s, sidebar: !s.sidebar };
    case "collapse": return BY_ID[a.view] ? { ...s, collapsed: { ...s.collapsed, [a.view]: a.on ?? !s.collapsed[a.view] } } : s;
    case "fold": return { ...s, folds: { ...s.folds, [String(a.id)]: !!a.open } };
    case "resize": return a.which === "side" ? { ...s, sideW: clamp(a.px, SIDE) } : a.which === "dock" ? { ...s, dockW: clamp(a.px, DOCK) } : s;
    default: return s;
  }
}

// What a screen of `size` shows: { size, sidebar, tabs, docked, active }.
export function resolve(s, size) {
  if (size === "narrow") return { size, sidebar: false, tabs: VIEWS.map((v) => v.id), docked: [], active: BY_ID[s.narrow] ? s.narrow : "compose" };
  const docked = size === "wide" ? s.pinned.filter((id) => BY_ID[id]?.pinnable) : [];
  const tabs = VIEWS.filter((v) => !v.narrowOnly && !docked.includes(v.id)).map((v) => v.id);
  return { size, sidebar: s.sidebar, tabs, docked, active: tabs.includes(s.active) ? s.active : "output" };
}

// ---- the DOM ----------------------------------------------------------------------------------
const ICON = {
  pin: '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M5.5 2h5l-.6 4.2 2.1 2.3v1H4v-1l2.1-2.3zM8 9.5V14" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" stroke-linecap="round"/></svg>',
  unpin: '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M5.5 2h5l-.6 4.2 2.1 2.3v1H4v-1l2.1-2.3zM8 9.5V14" fill="currentColor" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" stroke-linecap="round"/></svg>',
  chevron: '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
};

// `store`: (key, value?) → string (api.js `store`). `onChange(resolved, state)` after every change.
export function mount({ store, onChange = () => {}, win = window, doc = document } = {}) {
  const $ = (id) => doc.getElementById(id);
  const app = $("app"), main = $("main"), dock = $("dock"), tabs = $("vtabs");
  const viewEl = Object.fromEntries(VIEWS.map((v) => [v.id, $(`view-${v.id}`)]));
  const badges = {};
  let state = loadLayout(store(LAYOUT_KEY));
  let size = sizeOf(win.innerWidth);
  let shown = null;

  const save = () => store(LAYOUT_KEY, JSON.stringify(state));
  function dispatch(action) {
    const next = reduce(state, action);
    if (next === state) return;
    state = next; save(); apply();
  }

  function toolsFor(id, r) {
    const box = viewEl[id]?.querySelector(".vtools"); if (!box) return;
    const docked = r.docked.includes(id);
    const parts = [];
    if (BY_ID[id].pinnable && r.size === "wide") parts.push(`<button type="button" class="icon" data-pin="${id}" aria-pressed="${docked}" title="${docked ? "Unpin: back to a tab" : "Pin beside the tabs: stays in view"}" aria-label="${docked ? "Unpin" : "Pin"} ${BY_ID[id].label}">${docked ? ICON.unpin : ICON.pin}</button>`);
    if (docked) parts.push(`<button type="button" class="icon chev" data-collapse="${id}" aria-expanded="${!state.collapsed[id]}" title="${state.collapsed[id] ? "Expand" : "Collapse"}" aria-label="${state.collapsed[id] ? "Expand" : "Collapse"} ${BY_ID[id].label}">${ICON.chevron}</button>`);
    box.innerHTML = parts.join("");
  }

  function apply() {
    const r = resolve(state, size);
    app.dataset.size = r.size;
    app.dataset.sidebar = r.sidebar ? "open" : "closed";
    app.dataset.dock = r.docked.length ? "open" : "closed";
    app.dataset.active = r.active;
    app.style.setProperty("--side-w", `${state.sideW}px`);
    app.style.setProperty("--dock-w", `${state.dockW}px`);
    // The views: docked ones move into the dock (in pin order), the others stay in the main column.
    for (const v of VIEWS) {
      const node = viewEl[v.id]; if (!node || v.id === "compose") continue;
      const wantDock = r.docked.includes(v.id);
      if (wantDock && node.parentElement !== dock) dock.append(node);
      if (!wantDock && node.parentElement !== main) main.append(node);
    }
    for (const id of r.docked) dock.append(viewEl[id]);
    for (const v of VIEWS) {
      const node = viewEl[v.id]; if (!node) continue;
      const docked = r.docked.includes(v.id);
      const visible = docked || (v.id === "compose" ? (r.size === "narrow" ? r.active === "compose" : r.sidebar) : r.active === v.id);
      node.dataset.shown = visible ? "yes" : "no";
      node.dataset.docked = docked ? "yes" : "no";
      node.dataset.collapsed = docked && state.collapsed[v.id] ? "yes" : "no";
      toolsFor(v.id, r);
    }
    tabs.innerHTML = r.tabs.map((id) => `<button type="button" role="tab" id="tab-${id}" data-view="${id}" aria-selected="${r.active === id}" aria-controls="view-${id}" tabindex="${r.active === id ? 0 : -1}"><span>${BY_ID[id].label}</span><span class="badge ${badges[id]?.kind || ""}"${badges[id]?.text ? "" : " hidden"}>${badges[id]?.text || ""}</span></button>`).join("");
    const st = $("side-toggle");
    if (st) { st.setAttribute("aria-expanded", String(r.sidebar)); st.title = r.sidebar ? "Hide the form" : "Show the form"; st.setAttribute("aria-label", st.title); }
    const changed = shown !== `${r.size}:${r.active}:${r.docked.join(",")}`;
    shown = `${r.size}:${r.active}:${r.docked.join(",")}`;
    onChange(r, state, changed);
  }

  tabs.addEventListener("click", (e) => { const v = e.target.closest("[data-view]")?.dataset.view; if (v) dispatch({ type: "show", view: v }); });
  // Arrow keys move between the tabs, as a tab list should.
  tabs.addEventListener("keydown", (e) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
    const list = [...tabs.querySelectorAll("[data-view]")], i = list.indexOf(doc.activeElement); if (i < 0) return;
    e.preventDefault();
    const j = e.key === "Home" ? 0 : e.key === "End" ? list.length - 1 : (i + (e.key === "ArrowRight" ? 1 : -1) + list.length) % list.length;
    dispatch({ type: "show", view: list[j].dataset.view });
    tabs.querySelector(`[data-view="${list[j].dataset.view}"]`)?.focus();
  });
  app.addEventListener("click", (e) => {
    const pin = e.target.closest("[data-pin]");
    if (pin) { dispatch({ type: state.pinned.includes(pin.dataset.pin) && size === "wide" ? "unpin" : "pin", view: pin.dataset.pin }); return; }
    const col = e.target.closest("[data-collapse]");
    if (col) dispatch({ type: "collapse", view: col.dataset.collapse });
  });
  $("side-toggle")?.addEventListener("click", () => dispatch({ type: "toggleSidebar" }));

  // Folds (details[data-fold]): the saved open state is applied once, and every toggle is kept.
  for (const d of doc.querySelectorAll("details[data-fold]")) if (d.dataset.fold in state.folds) d.open = state.folds[d.dataset.fold];
  doc.addEventListener("toggle", (e) => { const d = e.target; if (d instanceof win.HTMLDetailsElement && d.dataset.fold) { state = reduce(state, { type: "fold", id: d.dataset.fold, open: d.open }); save(); } }, true);

  // The sidebar's edge: drag it, or focus it and use the arrow keys.
  const rz = $("side-resizer");
  if (rz) {
    rz.addEventListener("pointerdown", (e) => {
      e.preventDefault(); rz.setPointerCapture(e.pointerId); app.classList.add("resizing");
      const move = (m) => { state = reduce(state, { type: "resize", which: "side", px: m.clientX - app.getBoundingClientRect().left }); app.style.setProperty("--side-w", `${state.sideW}px`); };
      const up = () => { rz.removeEventListener("pointermove", move); rz.removeEventListener("pointerup", up); rz.removeEventListener("pointercancel", up); app.classList.remove("resizing"); save(); };
      rz.addEventListener("pointermove", move); rz.addEventListener("pointerup", up); rz.addEventListener("pointercancel", up);
    });
    rz.addEventListener("keydown", (e) => { if (e.key === "ArrowLeft" || e.key === "ArrowRight") { e.preventDefault(); dispatch({ type: "resize", which: "side", px: state.sideW + (e.key === "ArrowRight" ? 24 : -24) }); } });
    rz.addEventListener("dblclick", () => dispatch({ type: "resize", which: "side", px: SIDE.dflt }));
  }

  let raf = 0;
  win.addEventListener("resize", () => { win.cancelAnimationFrame?.(raf); raf = win.requestAnimationFrame(() => { const s = sizeOf(win.innerWidth); if (s !== size) { size = s; apply(); } }); });
  apply();

  return {
    show: (view) => dispatch({ type: "show", view }),
    // Bring a view in front of the reader whatever the size: the tab, or the dock's panel expanded.
    reveal(view) {
      const r = resolve(state, size);
      if (view === "compose" && r.size !== "narrow") { if (!r.sidebar) dispatch({ type: "toggleSidebar" }); return; }
      if (r.docked.includes(view)) { if (state.collapsed[view]) dispatch({ type: "collapse", view, on: false }); viewEl[view]?.scrollIntoView?.({ block: "nearest" }); }
      else dispatch({ type: "show", view });
    },
    isVisible(view) { const r = resolve(state, size); return r.docked.includes(view) ? !state.collapsed[view] : view === "compose" && r.size !== "narrow" ? r.sidebar : r.active === view; },
    // A count or a mark on a view's tab: `kind` is "" | wait | bad.
    badge(view, text, kind = "") {
      const next = { text: text ? String(text) : "", kind };
      if (badges[view]?.text === next.text && badges[view]?.kind === next.kind) return;
      badges[view] = next;
      const b = tabs.querySelector(`[data-view="${view}"] .badge`);
      if (b) { b.textContent = next.text; b.className = `badge ${kind}`; b.hidden = !next.text; }
    },
    openFold(id) { const d = doc.querySelector(`details[data-fold="${id}"]`); if (d && !d.open) d.open = true; },
    resolved: () => resolve(state, size),
    state: () => state,
  };
}
