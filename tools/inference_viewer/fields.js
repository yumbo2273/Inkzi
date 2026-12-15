// Input regions carved from a template: fixed geometry plus the ink written into them.

import { regionBox } from "./template.js";

function validPoints(points) {
  return Array.isArray(points) && points.length > 0 && points.every((point) =>
    Array.isArray(point) && point.length === 2 && point.every(Number.isFinite));
}

function normalizeItem(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (raw.kind === "break") return { kind: "break", text: "\n" };
  if (typeof raw.text !== "string") return null;
  const text = raw.text.slice(0, 400);
  if (raw.kind === "space" || raw.kind === "literal") return { kind: raw.kind, text };
  if (raw.kind !== "ink" || !Number.isFinite(raw.advance) || raw.advance <= 0 ||
      !Array.isArray(raw.strokes)) return null;
  const strokes = raw.strokes.filter(validPoints)
    .map((stroke) => stroke.map(([x, y]) => [x, y]));
  if (!strokes.length) return null;
  return { kind: "ink", text, advance: Math.min(raw.advance, 40), strokes };
}

function legacyItems(raw) {
  if (!Array.isArray(raw?.strokes)) return null;
  const strokes = raw.strokes.filter(validPoints)
    .map((stroke) => stroke.map(([x, y]) => [x, y]));
  if (!strokes.length) return null;
  let right = 0;
  for (const stroke of strokes) for (const [x] of stroke) right = Math.max(right, x);
  return [{ kind: "ink", text: typeof raw.written === "string" ? raw.written : "",
    advance: Math.max(.5, Math.min(40, right + .1)), strokes }];
}

export function normalizeRegion(raw, index) {
  const items = Array.isArray(raw?.items)
    ? raw.items.map(normalizeItem).filter(Boolean)
    : legacyItems(raw);
  return {
    id: typeof raw?.id === "string" && raw.id.trim() ? raw.id.trim().slice(0, 40) : "r" + index,
    label: typeof raw?.label === "string" && raw.label.trim() ? raw.label.trim().slice(0, 30) : "输入区 " + (index + 1),
    x: Number.isFinite(raw?.x) ? Math.max(0, Math.min(1, raw.x)) : 0,
    row: Number.isFinite(raw?.row) ? Math.max(1, Math.round(raw.row)) : 1,
    width: Number.isFinite(raw?.width) ? Math.max(0.04, Math.min(1, raw.width)) : .3,
    rows: Number.isFinite(raw?.rows) ? Math.max(1, Math.round(raw.rows)) : 1,
    text: typeof raw?.text === "string" ? raw.text.slice(0, 400) : "",
    written: typeof raw?.written === "string" ? raw.written.slice(0, 400) : "",
    optionsKey: typeof raw?.optionsKey === "string" ? raw.optionsKey.slice(0, 200) : "",
    items: items?.length ? items : null,
  };
}

export function normalizeRegions(input) {
  if (!Array.isArray(input)) return [];
  const seen = new Set();
  return input.map((raw, index) => {
    const region = normalizeRegion(raw, index);
    if (seen.has(region.id)) region.id = region.id + "-" + index;
    seen.add(region.id);
    return region;
  });
}

// Absolute rectangles follow the laid-out paper so regions track size and margins.
// A Word template's frame gives the exact cell rectangle; ruled
// templates fall back to whole rule rows.
export function placeRegions(scene, regions) {
  if (!scene?.right) return [];
  if (scene.frame) {
    return regions.map((region) => ({ ...region, box: regionBox(scene.frame, region) }));
  }
  const span = scene.right - scene.margin;
  const gap = scene.ruleGap;
  return regions.map((region) => {
    const left = scene.margin + region.x * span + 6;
    const top = scene.firstRule + (region.row - 1) * gap;
    const width = Math.max(scene.em * 1.2, region.width * span - 12);
    const height = gap * region.rows;
    const fontSize = Math.max(12, Math.min(46, gap * .54));
    return {
      ...region,
      box: {
        left, top, width, height, lineHeight: gap, fontSize,
        baseline: top + gap - fontSize * .58,
      },
    };
  });
}

// Written regions become one pinned unit; paper.js lays its items out in the box.
export function regionItems(placed) {
  const items = [];
  for (const region of placed) {
    if (!region.items?.length) continue;
    items.push({
      kind: "pinned",
      text: region.written || region.label,
      // Carry the region geometry, not just today's pixels, so a
      // resize re-lays the ink inside the template cell.
      region: { x: region.x, row: region.row, width: region.width, rows: region.rows },
      box: region.box,
      rows: region.rows,
      items: region.items,
    });
  }
  return items;
}

export function createRegionInputs(host, callbacks) {
  const boxes = new Map();
  const busy = new Set();
  let readonly = false;

  function mark(box, region) {
    box.dataset.filled = String(Boolean(box.value.trim()));
    box.dataset.inked = String(Boolean(region?.items?.length));
    box.dataset.dirty = String(Boolean(box.value.trim()) && box.value !== (region?.written ?? ""));
    box.dataset.busy = String(busy.has(region?.id));
    box.setAttribute("aria-busy", String(busy.has(region?.id)));
  }

  function setBusy(id, value) {
    if (value) busy.add(id);
    else busy.delete(id);
    const box = boxes.get(id);
    if (box) {
      box.dataset.busy = String(value);
      box.setAttribute("aria-busy", String(value));
    }
  }

  function build(regions, options = {}) {
    readonly = Boolean(options.readonly);
    host.replaceChildren();
    boxes.clear();
    for (const region of regions) {
      const box = document.createElement("textarea");
      box.className = "field-box region-box";
      box.id = "region-" + region.id;
      box.rows = Math.max(1, region.rows);
      box.spellcheck = false;
      box.readOnly = readonly;
      // A meaningful label is already printed beside the cell in
      // the template; repeating it inside the box doubles it.
      box.placeholder = /^输入区 \d+$/.test(region.label) ? region.label : "";
      box.title = region.label;
      box.setAttribute("aria-label", region.label);
      box.value = region.text ?? "";
      box.dataset.written = region.written ?? "";
      mark(box, region);
      let composing = false;
      box.addEventListener("compositionstart", () => { composing = true; });
      box.addEventListener("compositionend", () => { composing = false; });
      box.addEventListener("input", () => {
        box.dataset.filled = String(Boolean(box.value.trim()));
        box.dataset.dirty = String(Boolean(box.value.trim()) && box.value !== box.dataset.written);
        if (!readonly) callbacks.onInput(region.id, box.value);
      });
      box.addEventListener("keydown", (event) => {
        if (composing || event.isComposing || event.keyCode === 229) return;
        if (event.key === "Enter" && !event.shiftKey) {
          event.preventDefault();
          box.blur();
        }
      });
      box.addEventListener("blur", () => {
        if (!readonly) callbacks.onCommit(region.id, box.value);
      });
      host.append(box);
      boxes.set(region.id, box);
    }
  }

  return {
    build,
    sync(placed) {
      for (const region of placed) {
        const box = boxes.get(region.id);
        if (!box) continue;
        const { left, top, width, height, fontSize, lineHeight } = region.box;
        Object.assign(box.style, {
          left: left + "px", top: top + "px", width: width + "px",
          height: height + "px", fontSize: fontSize + "px",
          lineHeight: (lineHeight || height) + "px",
        });
        box.placeholder = /^输入区 \d+$/.test(region.label) ? region.label : "";
        box.title = region.label;
        box.rows = Math.max(1, region.rows);
        box.readOnly = readonly;
        box.dataset.written = region.written ?? "";
        // Never clobber text the user is actively editing.
        if (document.activeElement !== box && box.value !== region.text) box.value = region.text;
        mark(box, region);
      }
    },
    set(id, text) {
      const box = boxes.get(id);
      if (!box || document.activeElement === box) return;
      box.value = text;
      box.dataset.filled = String(Boolean(text.trim()));
      box.dataset.dirty = String(Boolean(text.trim()) && text !== box.dataset.written);
    },
    setBusy,
    clearBusy() {
      for (const id of [...busy]) setBusy(id, false);
    },
    focus(id) {
      boxes.get(id)?.focus({ preventScroll: false });
    },
    find(id) {
      return boxes.get(id);
    },
  };
}
