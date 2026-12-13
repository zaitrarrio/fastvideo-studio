// In-place editing: a value is shown as text with an Edit button; Edit swaps the text for its
// field(s) where it stands, with Save and Cancel. The value changes on Save and never before:
// the fields work on a draft. Enter saves a one-line field, Ctrl/⌘ + Enter any field, Escape cancels;
// focus goes back to Edit.
//
//   inplaceText(host, {get, set, label, …})        one value (a title, a logline)
//   inplaceRecord(host, {value, fields, view, …})  several fields of one record (a bible card)

// A draft of `value`: the named fields as strings.
export function draftOf(value, fields) {
  return Object.fromEntries(fields.map((f) => [f.name, String(value?.[f.name] ?? "")]));
}
// The draft as it is saved: trimmed, only the named fields.
export function cleanDraft(fields, draft) {
  return Object.fromEntries(fields.map((f) => [f.name, String(draft?.[f.name] ?? "").trim()]));
}
export function isDirty(value, draft, fields) {
  const a = cleanDraft(fields, draftOf(value, fields)), b = cleanDraft(fields, draft);
  return fields.some((f) => a[f.name] !== b[f.name]);
}

const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const button = (cls, text) => { const b = el("button", cls, text); b.type = "button"; return b; };

function keys(node, { save, cancel, multiline }) {
  node.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); cancel(); }
    else if (e.key === "Enter" && (e.ctrlKey || e.metaKey || !multiline)) { e.preventDefault(); e.stopPropagation(); save(); }
  });
}

// `get()` → the value; `set(text)` saves it and may return an error string to refuse it.
export function inplaceText(host, { get, set, label = "value", multiline = false, maxLength = 200, placeholder = "", empty = "", rows = 3 } = {}) {
  let editing = false;
  host.classList.add("ip");
  function read() {
    editing = false; host.classList.remove("editing");
    const v = get() || "";
    const text = el("span", `ip-text${v ? "" : " none"}`, v || empty);
    const edit = button("ghost small ip-edit", "Edit");
    edit.setAttribute("aria-label", `Edit the ${label}`);
    edit.onclick = () => open();
    host.replaceChildren(text, edit);
  }
  function open() {
    if (editing) return;
    editing = true; host.classList.add("editing");
    const input = el(multiline ? "textarea" : "input", "ip-input");
    if (!multiline) input.type = "text"; else input.rows = rows;
    input.maxLength = maxLength; input.value = get() || ""; input.placeholder = placeholder;
    input.setAttribute("aria-label", label);
    const save = button("primary small ip-save", "Save"), cancel = button("ghost small ip-cancel", "Cancel");
    const err = el("span", "ip-err"); err.setAttribute("role", "alert");
    const done = (focus = true) => { read(); if (focus) host.querySelector(".ip-edit")?.focus(); };
    const doSave = () => { const why = set(input.value.trim()); if (why) { err.textContent = why; input.focus(); return; } done(); };
    save.onclick = doSave; cancel.onclick = () => done();
    keys(input, { save: doSave, cancel: () => done(), multiline });
    const acts = el("span", "ip-actions"); acts.append(save, cancel, err);
    host.replaceChildren(input, acts);
    input.focus(); input.select?.();
  }
  read();
  return { render: () => { if (!editing) read(); }, open, editing: () => editing, cancel: () => { if (editing) read(); } };
}

// `value`: the record. `fields`: [{name, label, tag: input | textarea, maxLength, wide, spellcheck}].
// `view(value)` → the read mode's node. `validate(draft)` → an error to refuse a save, or "".
// `onSave(draft)` stores the cleaned draft; `onCancel()` runs after a cancel (a new, never-saved
// record removes itself there). `actions`: the read mode's other buttons [{label, onClick}].
// `onInput(draft, name, inputs)`: a field changed (to fill one from another).
export function inplaceRecord(host, { value, fields, view, validate = () => "", onSave, onCancel = () => {}, actions = [], editLabel = "Edit", startEditing = false, onInput = null } = {}) {
  let editing = false;
  function read() {
    editing = false; host.classList.remove("editing");
    const body = view(value);
    const foot = el("div", "foot");
    const edit = button("ghost small ip-edit", editLabel);
    edit.onclick = () => open();
    const right = el("span", "ip-actions"); right.append(edit);
    for (const a of actions) { const b = button("ghost small", a.label); b.onclick = a.onClick; right.append(b); }
    foot.append(right);
    host.replaceChildren(body, foot);
  }
  function open() {
    if (editing) return;
    editing = true; host.classList.add("editing");
    const draft = draftOf(value, fields), inputs = {};
    const nodes = fields.map((f) => {
      const l = el("label", `field${f.wide ? " wide" : ""}`);
      const inp = el(f.tag === "textarea" ? "textarea" : "input");
      if (f.tag !== "textarea") inp.type = "text";
      inp.maxLength = f.maxLength || 200; inp.value = draft[f.name]; inp.dataset.field = f.name;
      if (f.spellcheck === false) inp.spellcheck = false;
      inp.addEventListener("input", () => { draft[f.name] = inp.value; err.textContent = ""; host.classList.remove("bad"); onInput?.(draft, f.name, inputs); });
      if (f.onBlur) inp.addEventListener("blur", () => f.onBlur(draft, inputs));
      inputs[f.name] = inp;
      l.append(el("span", "label", f.label), inp);
      return l;
    });
    const save = button("primary small ip-save", "Save"), cancel = button("ghost small ip-cancel", "Cancel");
    const err = el("span", "ip-err"); err.setAttribute("role", "alert");
    const doSave = () => {
      const clean = cleanDraft(fields, draft);
      const why = validate(clean);
      if (why) { err.textContent = why; host.classList.add("bad"); return; }
      onSave(clean); read(); host.querySelector(".ip-edit")?.focus();
    };
    const doCancel = () => { read(); onCancel(); host.querySelector(".ip-edit")?.focus(); };
    save.onclick = doSave; cancel.onclick = doCancel;
    for (const f of fields) keys(inputs[f.name], { save: doSave, cancel: doCancel, multiline: f.tag === "textarea" });
    const foot = el("div", "foot"); const acts = el("span", "ip-actions"); acts.append(save, cancel); foot.append(err, acts);
    host.replaceChildren(...nodes, foot);
    inputs[fields[0].name].focus();
  }
  if (startEditing) open(); else read();
  return { render: () => { if (!editing) read(); }, open, editing: () => editing };
}
