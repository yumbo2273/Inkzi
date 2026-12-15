// Template creation: parse an imported table or text, render it on the paper,
// and let the user carve input regions out of it.

const SEPARATORS = [
  { test: /\.(csv)$/i, delimiter: "," },
  { test: /\.(tsv)$/i, delimiter: "\t" },
];
const MAX_ROWS = 1000;
const MAX_COLUMNS = 50;

function guessDelimiter(lines) {
  const sample = lines.filter((line) => line.trim()).slice(0, 12);
  if (!sample.length) return null;
  const scored = [
    { delimiter: "\t", hits: sample.filter((line) => line.includes("\t")).length },
    { delimiter: "|", hits: sample.filter((line) => line.trim().startsWith("|") || line.split("|").length > 2).length },
    { delimiter: ",", hits: sample.filter((line) => line.includes(",")).length },
  ];
  const best = scored.sort((a, b) => b.hits - a.hits)[0];
  return best.hits >= Math.ceil(sample.length * .6) ? best.delimiter : null;
}

// RFC 4180-style rows for comma/tab files: quoted cells may hold the
// delimiter, doubled quotes, and line breaks.
function parseDelimited(text, delimiter) {
  const rows = [];
  let row = [], cell = "", quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') { cell += '"'; i += 1; }
      else if (char === '"') quoted = false;
      else cell += char;
    } else if (char === '"' && cell === "") {
      quoted = true;
    } else if (char === delimiter) {
      row.push(cell); cell = "";
    } else if (char === "\n") {
      row.push(cell); cell = "";
      rows.push(row); row = [];
    } else {
      cell += char;
    }
  }
  row.push(cell);
  rows.push(row);
  return rows;
}

function splitCells(line, delimiter) {
  if (!delimiter) return [line];
  let parts = line.split(delimiter).map((part) => part.trim());
  if (delimiter === "|") {
    if (parts[0] === "") parts = parts.slice(1);
    if (parts.at(-1) === "") parts = parts.slice(0, -1);
    // Drop the markdown alignment row: | --- | :---: |
    if (parts.length && parts.every((part) => /^:?-{2,}:?$/.test(part))) return null;
  }
  return parts;
}

export function parseTemplate(text, filename = "") {
  const clean = String(text).replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = clean.split("\n");
  const named = SEPARATORS.find(({ test }) => test.test(filename));
  const delimiter = named?.delimiter ?? guessDelimiter(lines);
  const rawRows = delimiter === "," || delimiter === "\t"
    ? parseDelimited(clean, delimiter).map((cells) => cells.map((cell) => cell.trim()))
    : lines.map((line) => (line.trim() ? splitCells(line, delimiter) : null));
  const cellRows = rawRows.filter((cells) => cells && cells.some((cell) => cell !== ""));
  if (!cellRows.length) throw new Error("这个文件没有可用的内容。");
  if (cellRows.length > MAX_ROWS) throw new Error("模板行数太多，最多 " + MAX_ROWS + " 行。");
  // One shared column grid keeps short rows aligned with the widest row.
  const columns = Math.max(...cellRows.map((cells) => cells.length));
  if (columns > MAX_COLUMNS) throw new Error("模板列数太多，最多 " + MAX_COLUMNS + " 列。");
  const rows = cellRows.map((cells) => ({
    cells: cells.map((cell, index) => ({
      text: cell.slice(0, 200),
      x: index / columns,
      width: 1 / columns,
    })),
  }));
  return { rows, delimiter, filename };
}

const finiteIn = (value, min, max) => Number.isFinite(value)
  ? Math.max(min, Math.min(max, value)) : null;

export function normalizeTemplate(raw) {
  if (!raw || !Array.isArray(raw.rows) || !raw.rows.length || raw.rows.length > MAX_ROWS) return null;
  const rows = [];
  for (const row of raw.rows) {
    if (!Array.isArray(row?.cells) || !row.cells.length || row.cells.length > MAX_COLUMNS) return null;
    const cells = [];
    for (const cell of row.cells) {
      if (typeof cell?.text !== "string" || !Number.isFinite(cell.x) || !Number.isFinite(cell.width)) return null;
      cells.push({
        text: cell.text.slice(0, 200),
        x: Math.max(0, Math.min(1, cell.x)),
        width: Math.max(.01, Math.min(1, cell.width)),
        // Printed-form styling: border sides drawn from "tlrb", text
        // alignment, and the Word font size / family / weight.
        border: typeof cell.border === "string"
          ? [...new Set(cell.border)].filter((side) => "tlrb".includes(side)).join("") : "",
        borderWidth: finiteIn(cell.borderWidth, 0, 6) ?? 0,
        align: cell.align === "center" || cell.align === "right" ? cell.align : "left",
        valign: cell.valign === "center" || cell.valign === "bottom" ? cell.valign : "top",
        fontPt: finiteIn(cell.fontPt, 6, 72),
        fontFamily: typeof cell.fontFamily === "string"
          ? cell.fontFamily.replace(/[^\p{L}\p{N} _-]/gu, "").slice(0, 40) : "",
        fontScale: Number.isFinite(cell.fontScale) ? Math.max(.5, Math.min(3, cell.fontScale)) : 1,
        weight: Number.isFinite(cell.weight) ? Math.max(100, Math.min(900, cell.weight)) : 400,
      });
    }
    rows.push({ cells, height: finiteIn(row.height, 60, 30000) });
  }
  const page = raw.page && Number.isFinite(raw.page.width) && Number.isFinite(raw.page.height)
    ? {
      width: finiteIn(raw.page.width, 1000, 60000),
      height: finiteIn(raw.page.height, 1000, 60000),
      orientation: raw.page.orientation === "landscape" ? "landscape" : "portrait",
      marginTop: finiteIn(raw.page.marginTop, 0, 10000) ?? 0,
      marginRight: finiteIn(raw.page.marginRight, 0, 10000) ?? 0,
      marginBottom: finiteIn(raw.page.marginBottom, 0, 10000) ?? 0,
      marginLeft: finiteIn(raw.page.marginLeft, 0, 10000) ?? 0,
    }
    : null;
  return {
    rows,
    delimiter: typeof raw.delimiter === "string" ? raw.delimiter : null,
    filename: typeof raw.filename === "string" ? raw.filename.slice(0, 200) : "",
    page,
    contentWidth: finiteIn(raw.contentWidth, 1000, 60000),
  };
}

// A Word template carries its own geometry: table width and row
// heights in twips, plus the page size and orientation. The frame
// scales that geometry to the paper width, so a landscape form is
// laid out landscape at its printed proportions instead of being
// stretched over the freehand ruled lines. Templates without Word
// geometry (CSV/text) return null and keep the ruled layout.
export function templateFrame(width, template) {
  if (!width || !template?.contentWidth || !template.rows?.some((row) => row.height)) return null;
  const side = Math.max(16, Math.min(56, width * .035));
  const available = Math.max(200, width - side * 2);
  const scale = available / template.contentWidth;
  const top = Math.max(64, Math.min(104, (template.page?.marginTop || 567) * scale + 24));
  const rowHeights = template.rows.map((row) => (row.height || 560) * scale);
  const rowTops = [];
  let height = 0;
  for (const rowHeight of rowHeights) {
    rowTops.push(height);
    height += rowHeight;
  }
  const sorted = [...rowHeights].sort((a, b) => a - b);
  return {
    left: side,
    top,
    width: available,
    height,
    scale,
    rowHeights,
    rowTops,
    lineHeight: sorted[Math.floor(sorted.length / 2)] || 40,
    orientation: template.page?.orientation ?? (available > height ? "landscape" : "portrait"),
  };
}

// The rectangle a fill-in region occupies inside the frame, inset by
// the Word default cell margin so ink and typing clear the border.
export function regionBox(frame, region) {
  const rows = Math.max(1, region.rows || 1);
  const first = Math.max(0, Math.min(frame.rowHeights.length - 1, (region.row || 1) - 1));
  const height = frame.rowHeights.slice(first, first + rows)
    .reduce((sum, rowHeight) => sum + rowHeight, 0) || frame.lineHeight * rows;
  const inset = Math.max(4, 108 * frame.scale);
  const lineHeight = height / rows;
  const fontSize = Math.max(12, Math.min(46, lineHeight * .54));
  return {
    left: frame.left + region.x * frame.width + inset,
    top: frame.top + (frame.rowTops[first] ?? 0),
    width: Math.max(24, region.width * frame.width - inset * 2),
    height,
    lineHeight,
    fontSize,
    baseline: frame.top + (frame.rowTops[first] ?? 0) + lineHeight - fontSize * .58,
  };
}

export function layoutTemplate(scene, template) {
  const frame = scene.frame ?? templateFrame(scene.width, template);
  if (frame) {
    const rows = template.rows.map((row, index) => {
      const top = frame.top + frame.rowTops[index];
      const height = frame.rowHeights[index];
      const cells = row.cells.map((cell) => ({
        text: cell.text,
        left: frame.left + cell.x * frame.width,
        width: cell.width * frame.width,
        top,
        height,
        border: cell.border ?? "",
        // Border width and font size are points in Word; 20 twips
        // make a point, and the frame scale is pixels per twip.
        borderWidth: cell.borderWidth ? cell.borderWidth * 20 * frame.scale : 1.5,
        align: cell.align ?? "left",
        valign: cell.valign ?? "center",
        weight: cell.weight ?? 400,
        fontFamily: cell.fontFamily ?? "",
        pad: Math.max(3, 108 * frame.scale),
        fontSize: cell.fontPt
          ? cell.fontPt * 20 * frame.scale
          : Math.max(12, scene.em * .34 * (cell.fontScale ?? 1)),
      }));
      return { cells, top, height };
    });
    return { rows, height: frame.top + frame.height, frame };
  }
  const gap = scene.ruleGap;
  const span = scene.right - scene.margin;
  const rows = [];
  template.rows.forEach((row, index) => {
    const top = scene.firstRule + index * gap;
    const cells = row.cells.map((cell) => ({
      text: cell.text,
      left: scene.margin + cell.x * span,
      width: Math.max(scene.em * 1.2, cell.width * span),
      top,
      height: gap,
      border: cell.border ?? "",
      borderWidth: 1.5,
      align: cell.align ?? "left",
      valign: "center",
      weight: cell.weight ?? 400,
      fontFamily: "",
      pad: 6,
      fontSize: Math.max(12, Math.round(scene.em * .34 * (cell.fontScale ?? 1))),
    }));
    rows.push({ cells, top, height: gap });
  });
  return { rows, height: scene.firstRule + rows.length * gap, frame: null };
}

export function createTemplateLayer(host) {
  return {
    render(scene, template) {
      host.replaceChildren();
      if (!scene?.right || !template?.rows?.length) return;
      const laid = layoutTemplate(scene, template);
      const fragment = document.createDocumentFragment();
      for (const row of laid.rows) {
        for (const cell of row.cells) {
          const node = document.createElement("div");
          node.className = "template-cell";
          node.textContent = cell.text;
          node.style.left = cell.left + "px";
          node.style.top = cell.top + "px";
          node.style.width = cell.width + "px";
          node.style.height = cell.height + "px";
          node.style.fontSize = cell.fontSize + "px";
          node.style.textAlign = cell.align;
          node.style.fontWeight = String(cell.weight);
          node.style.padding = "0 " + cell.pad + "px";
          node.style.alignItems = cell.valign === "bottom" ? "flex-end"
            : cell.valign === "top" ? "flex-start" : "center";
          node.style.justifyContent = cell.align === "center" ? "center"
            : cell.align === "right" ? "flex-end" : "flex-start";
          if (cell.fontFamily) {
            node.style.fontFamily = '"' + cell.fontFamily +
              '", "Songti SC", "STSong", SimSun, serif';
          }
          if (cell.border) {
            node.dataset.border = cell.border;
            const width = cell.borderWidth + "px";
            node.style.borderTopWidth = cell.border.includes("t") ? width : "0";
            node.style.borderLeftWidth = cell.border.includes("l") ? width : "0";
            node.style.borderRightWidth = cell.border.includes("r") ? width : "0";
            node.style.borderBottomWidth = cell.border.includes("b") ? width : "0";
          }
          fragment.append(node);
        }
      }
      host.append(fragment);
      host.style.height = laid.height + "px";
    },
    clear() {
      host.replaceChildren();
      host.style.height = "";
    },
  };
}

// Drag on the overlay to carve a region. Regions snap to whole rule rows.
export function createRegionEditor(overlay, callbacks) {
  let scene = null;
  let dragging = null;
  let regions = [];

  const local = (event) => {
    const rect = overlay.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top + overlay.scrollTop };
  };

  function snap(point) {
    const frame = scene.frame;
    if (frame) {
      const y = point.y - frame.top;
      let row = frame.rowHeights.length;
      for (let index = 0; index < frame.rowHeights.length; index += 1) {
        if (y < frame.rowTops[index] + frame.rowHeights[index]) { row = index + 1; break; }
      }
      const x = Math.max(0, Math.min(1, (point.x - frame.left) / frame.width));
      return { row: Math.max(1, row), x };
    }
    const gap = scene.ruleGap;
    const span = Math.max(1, scene.right - scene.margin);
    const row = Math.max(1, Math.round((point.y - scene.firstRule) / gap) + 1);
    const x = Math.max(0, Math.min(1, (point.x - scene.margin) / span));
    return { row, x };
  }

  function preview(region) {
    let node = overlay.querySelector(".region-draft");
    if (!node) {
      node = document.createElement("div");
      node.className = "region-draft";
      overlay.append(node);
    }
    const box = toBox(region);
    Object.assign(node.style, {
      left: box.left + "px", top: box.top + "px",
      width: box.width + "px", height: box.height + "px",
    });
  }

  function toBox(region) {
    const frame = scene.frame;
    if (frame) {
      const first = Math.max(0, Math.min(frame.rowHeights.length - 1, region.row - 1));
      return {
        left: frame.left + region.x * frame.width,
        top: frame.top + frame.rowTops[first],
        width: Math.max(12, region.width * frame.width),
        height: frame.rowHeights.slice(first, first + Math.max(1, region.rows))
          .reduce((sum, rowHeight) => sum + rowHeight, 0),
      };
    }
    const gap = scene.ruleGap;
    const span = scene.right - scene.margin;
    return {
      left: scene.margin + region.x * span,
      top: scene.firstRule + (region.row - 1) * gap,
      width: Math.max(scene.em, region.width * span),
      height: gap * Math.max(1, region.rows),
    };
  }

  overlay.addEventListener("pointerdown", (event) => {
    if (!scene || event.target.closest(".field-box, .region-mark")) return;
    overlay.setPointerCapture(event.pointerId);
    const start = snap(local(event));
    dragging = { start, end: start };
    preview({ x: start.x, row: start.row, width: 0, rows: 1 });
  });

  overlay.addEventListener("pointermove", (event) => {
    if (!dragging) return;
    const point = snap(local(event));
    dragging.end = point;
    const left = Math.min(dragging.start.x, point.x);
    const right = Math.max(dragging.start.x, point.x);
    const first = Math.min(dragging.start.row, point.row);
    preview({ x: left, row: first, width: Math.max(.02, right - left), rows: Math.abs(point.row - dragging.start.row) + 1 });
  });

  overlay.addEventListener("pointerup", (event) => {
    if (!dragging) return;
    const point = snap(local(event));
    const left = Math.min(dragging.start.x, point.x);
    const right = Math.max(dragging.start.x, point.x);
    const first = Math.min(dragging.start.row, point.row);
    const rows = Math.abs(point.row - dragging.start.row) + 1;
    dragging = null;
    overlay.querySelector(".region-draft")?.remove();
    const width = right - left;
    if (width < .02 && rows <= 1) return;
    const region = {
      id: "r" + Date.now().toString(36) + Math.floor(Math.random() * 1000).toString(36),
      label: "输入区 " + (regions.length + 1),
      x: left, row: first, width: Math.max(.04, width), rows,
    };
    regions = regions.concat(region);
    callbacks.onChange(regions);
  });

  overlay.addEventListener("pointercancel", () => {
    dragging = null;
    overlay.querySelector(".region-draft")?.remove();
  });

  return {
    enable(nextScene) {
      scene = nextScene;
      overlay.dataset.active = "true";
    },
    disable() {
      scene = null;
      dragging = null;
      overlay.dataset.active = "false";
      overlay.querySelector(".region-draft")?.remove();
    },
    setRegions(next) {
      regions = next;
    },
    box: toBox,
  };
}
