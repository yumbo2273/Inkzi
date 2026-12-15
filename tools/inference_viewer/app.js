import { fitCanvas, layout, penAt } from "./paper.js";
import { createInkLayer, createPencil, makePng, makePrintCanvas, paintPaper, parkedPencil } from "./scene.js";
import { clamp, mountSettings, settingsFrom } from "./settings.js";
import { createWritingSound } from "./sound.js";
import { createRegionInputs, normalizeRegions, placeRegions, regionItems } from "./fields.js";
import { createRegionEditor, createTemplateLayer, layoutTemplate, normalizeTemplate } from "./template.js";
import { createTemplateFlow } from "./import.js";

const element = (id) => document.getElementById(id);
const workspace = element("workspace");
const paperWindow = element("paper-window");
const paper = element("paper");
const editor = element("editor");
const paperInput = element("paper-input");
const pendingDraft = element("pending-draft");
const canvas = element("ink");
const background = element("sheet");
const writer = element("writer");
const playButton = element("play");
const exportButton = element("export-png");
const printButton = element("print-open");
const progress = element("progress");
const settingsToggle = element("settings-toggle");
const inspector = element("inspector");
const status = element("paper-status");
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
const inkLayer = createInkLayer(canvas);
const drawPencil = createPencil(element("pen"));
const sound = createWritingSound();
const storageKey = "inkzi.viewer.v1";
const streamType = "application/x-ndjson";

let settings = settingsFrom();
let writerPreference = "";
let writerScope = "";
let available = { writers: [], sampling: false };
let sections = [];
// Applied template state is owned here. The import flow only holds a draft;
// while a draft exists it is previewed instead of the applied template.
let template = null;
let regions = [];
let draft = null;
const regionJobs = new Map();
let saveTimer = null;
let saveWarned = false;
let regionInputs = null;
let regionEditor = null;
let templateLayer = null;
let flow = null;
let items = [];
let offset = { x: 0, y: 0 };
let viewport = {};
let scene;
let position = 0;
let frame = null;
let frameTime = null;
let request = null;
let composing = false;
let exporting = false;

const panel = mountSettings(element("settings"), changeSetting);

function message(text = "", isError = false) {
  status.textContent = text;
  status.dataset.error = String(isError);
}

function save() {
  const state = { format: "inkzi-settings", version: 1, writer: writerPreference, writerScope, settings,
    template,
    regions: regions.map(({ id, label, x, row, width, rows, text, written, optionsKey, items }) =>
      ({ id, label, x, row, width, rows, text, written, optionsKey, items })) };
  try {
    localStorage.setItem(storageKey, JSON.stringify(state));
    saveWarned = false;
    return true;
  } catch {
    // Stroke data is the bulky part: keep template, geometry, and text so the
    // page can be rewritten after a refresh, and say so instead of failing silently.
    try {
      const compact = { ...state, regions: state.regions.map((region) =>
        ({ ...region, written: "", optionsKey: "", items: null })) };
      localStorage.setItem(storageKey, JSON.stringify(compact));
      if (!saveWarned) message("本地保存空间不足：已保存模板和文字，笔迹刷新后需要重新生成。", true);
    } catch {
      if (!saveWarned) message("本地保存失败：刷新后模板和设置可能丢失。", true);
    }
    saveWarned = true;
    return false;
  }
}

function saveSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(save, 300);
}

function generationOptions() {
  const options = {};
  if (writer.value) options.writer = writer.value;
  if (available.sampling) {
    const model = settings.model;
    options.sampling = { temperature: model.temperature, top_k: model.topK, seed: model.seed };
  }
  return options;
}

const optionsKey = () => JSON.stringify(generationOptions());

let stored = null;
try {
  stored = JSON.parse(localStorage.getItem(storageKey));
  if (stored?.format === "inkzi-settings" && stored.version === 1) {
    settings = settingsFrom(stored.settings);
    writerPreference = typeof stored.writer === "string" ? stored.writer : "";
    writerScope = typeof stored.writerScope === "string" ? stored.writerScope : "";
  }
} catch { /* A fresh session uses the default settings. */ }

async function loadCapabilities() {
  try {
    const response = await fetch("/api/options");
    if (!response.ok) throw new Error("无法读取当前模型的设置。");
    const data = await response.json();
    available = { writers: data.writers ?? [], sampling: data.sampling === true };
    const scope = data.writer_scope ?? "";
    if (scope !== writerScope) writerPreference = "";
    writerScope = scope;
    if (data.text_characters) {
      const characters = Array.from(data.text_characters);
      element("vocabulary-count").textContent = characters.length.toLocaleString("zh-CN");
      element("vocabulary-characters").textContent = characters.join(" ");
      element("text-vocabulary").hidden = false;
    }
    const groups = new Map();
    for (const choice of available.writers) {
      let parent = writer;
      if (choice.group) {
        if (!groups.has(choice.group)) {
          const group = document.createElement("optgroup");
          group.label = choice.group;
          groups.set(choice.group, group);
          writer.append(group);
        }
        parent = groups.get(choice.group);
      }
      parent.append(new Option(choice.label, choice.id));
    }
    element("writer-field").hidden = element("random-writer").hidden = !available.writers.length;
    panel.showSampling(available.sampling);
    writer.value = available.writers.some(({ id }) => id === writerPreference) ? writerPreference : "";
  } catch (error) {
    message(error.message, true);
  }
}

function paperTint() {
  const color = settings.paper.color;
  const [r, g, b] = color.slice(1).match(/../g).map((channel) => parseInt(channel, 16));
  workspace.style.setProperty("--paper-color", color);
  workspace.style.setProperty("--paper-ui", .213 * r + .715 * g + .072 * b > 140 ? "#2d483c" : "#f3eedf");
}

function redrawAppearance(paperChanged) {
  if (paperChanged) {
    paperTint();
    paintPaper(background.getContext("2d"), scene, settings.paper);
  }
  inkLayer.reset();
  draw();
}

function changeSetting(group, key, value) {
  settings[group][key] = value;
  panel.sync(settings);
  if (group !== "model") redrawAppearance(group === "paper");
  save();
}

function resetSettings() {
  settings = settingsFrom();
  writerPreference = writer.value = "";
  panel.sync(settings);
  redrawAppearance(true);
  save();
  message("已恢复默认设置");
}

function writtenText() {
  return sections.map(({ separator, text }) => separator + text).join("");
}

function syncControls() {
  const hasInk = Boolean(scene.bounds);
  const playing = frame !== null || Boolean(request?.live && request.autoplay && !reducedMotion.matches);
  workspace.dataset.writing = String(playing || Boolean(request));
  element("rewrite").disabled = Boolean(request) || regionJobs.size > 0 ||
    (!sections.length && !regions.some((region) => region.text.trim()));
  element("replay").disabled = playButton.disabled = progress.disabled = !hasInk;
  exportButton.disabled = !scene.exportBounds || exporting || Boolean(request?.presented);
  printButton.disabled = exportButton.disabled;
  const action = playing ? "暂停" : (position > 0 && position < scene.duration ? "继续" : "播放");
  playButton.dataset.playing = String(playing);
  playButton.setAttribute("aria-label", action);
  playButton.title = action;
}

function placeEditor() {
  const anchor = scene.editor;
  const top = Math.round(anchor.y - anchor.fontSize * 1.03);
  const minWidth = Math.min(24, Math.max(0, scene.width - anchor.x - 5));
  const width = Math.max(anchor.width, minWidth) + "px";
  const maxHeight = Math.min(Math.max(anchor.fontSize * 1.3, scene.height - top - 4), scene.ruleGap * 3.4);
  const submitted = request?.draft;
  pendingDraft.hidden = !submitted;
  if (!submitted && pendingDraft.textContent) pendingDraft.textContent = "";
  let editorTop = top;
  if (submitted) {
    pendingDraft.style.left = anchor.x + "px";
    pendingDraft.style.top = top + "px";
    pendingDraft.style.width = width;
    pendingDraft.style.fontSize = anchor.fontSize + "px";
    pendingDraft.style.maxHeight = maxHeight + "px";
    pendingDraft.scrollTop = submitted.scrollTop;
    if (paperInput.value) editorTop += Math.ceil(pendingDraft.clientHeight / scene.ruleGap) * scene.ruleGap;
  }
  editor.style.left = anchor.x + "px";
  editor.style.top = editorTop + "px";
  editor.style.width = width;
  editor.style.setProperty("--caret-height", anchor.fontSize * .74 + "px");
  paperInput.style.fontSize = anchor.fontSize + "px";
  paperInput.style.height = "0";
  paperInput.style.height = Math.min(Math.max(anchor.fontSize * 1.28, paperInput.scrollHeight), maxHeight) + "px";
  paperInput.style.overflowY = paperInput.scrollHeight > paperInput.clientHeight + 1 ? "auto" : "hidden";
  editor.dataset.empty = String(!paperInput.value);
  paperInput.setAttribute("aria-busy", String(Boolean(request)));
}

function resizeScene(next, time) {
  const resized = next.width !== scene?.width || next.height !== scene?.height;
  scene = next;
  if (resized) {
    paper.style.height = scene.height + "px";
    paintPaper(fitCanvas(background, scene.width, scene.height), scene, settings.paper);
    fitCanvas(canvas, scene.width, scene.height);
  }
  inkLayer.configure(scene);
  position = clamp(time, 0, scene.duration);
  placeEditor();
  draw();
  syncControls();
}

const shownTemplate = () => (draft ? draft.template : template);
const shownRegions = () => (draft ? draft.regions : regions);

function placedRegions() {
  return placeRegions(scene, shownRegions());
}

function syncRegions() {
  const placed = placedRegions();
  regionInputs?.sync(placed);
  return placed;
}

function recompose(force = false) {
  if (!scene && !force) return;
  // Draft regions are geometry only; applied ink stays out of the preview.
  const placed = draft ? [] : placedRegions();
  items = flatten(sections).concat(regionItems(placed));
  viewport = {};
  arrange(true);
  syncRegions();
}

function extentRows() {
  return Math.max(shownTemplate()?.rows.length ?? 0,
    ...shownRegions().map((region) => region.row + region.rows - 1), 0);
}

// Attach the printed template cells and the export bounds to a
// freshly laid-out scene, whichever path produced it.
function decorateScene(next) {
  const shown = shownTemplate();
  next.templateCells = shown ? layoutTemplate(next, shown).rows.flatMap((row) => row.cells) : [];
  next.templatePage = shown?.page ?? null;
  next.templateContentWidth = shown?.contentWidth ?? null;
  next.exportBounds = next.bounds ? [...next.bounds] : null;
  for (const cell of next.templateCells) {
    if (!cell.text && !cell.border) continue;
    const cellBounds = [cell.left, cell.top, cell.left + cell.width, cell.top + cell.height];
    next.exportBounds = next.exportBounds
      ? [Math.min(next.exportBounds[0], cellBounds[0]), Math.min(next.exportBounds[1], cellBounds[1]),
         Math.max(next.exportBounds[2], cellBounds[2]), Math.max(next.exportBounds[3], cellBounds[3])]
      : cellBounds;
  }
  return next;
}

function arrange(force = false) {
  const width = paper.clientWidth, height = paperWindow.clientHeight;
  if (!width || (!force && viewport.width === width && viewport.height === height)) return;
  viewport = { width, height };
  const fraction = scene?.duration ? position / scene.duration : 0;
  const shown = shownTemplate();
  const next = decorateScene(layout(canvas.getContext("2d"), items, width, height, offset,
    extentRows(), shown));
  resizeScene(next, next.duration * fraction);
  syncRegions();
  templateLayer?.render(scene, shown);
}

function drawParkedPencil() {
  const top = paperWindow.scrollTop, height = paperWindow.clientHeight;
  const pose = parkedPencil(scene, position, top, height);
  drawPencil(pose, scene.width, settings.ink.color, top, height);
}

function draw() {
  if (!scene) return;
  const playing = frame !== null && position < scene.duration;
  const lastAction = scene.actions.at(-1);
  const writing = playing && position < (lastAction?.end ?? 0);
  const waiting = request?.live && request.autoplay && !reducedMotion.matches && position >= lastAction?.end;
  const top = paperWindow.scrollTop, height = paperWindow.clientHeight;
  const draft = reducedMotion.matches ? null : { top, height, color: workspace.style.getPropertyValue("--paper-ui") };
  inkLayer.draw(position, settings, !playing && position === scene.duration, draft);
  const pose = writing ? penAt(scene, position) : waiting ? { ...penAt(scene, lastAction.end), type: "pause" }
    : { type: "rest", point: [scene.editor.x, scene.editor.y] };
  if (writing || waiting) drawPencil(pose, scene.width, settings.ink.color, top, height);
  else drawParkedPencil();
  sound.update(pose, scene.width);
  const played = scene.duration ? Math.round(position / scene.duration * 1000) : 0;
  progress.value = played;
  progress.style.setProperty("--played", played / 10 + "%");
  if (writing) {
    const distance = pose.point[1] - top;
    if (distance > height - 115) paperWindow.scrollTop += (distance - height + 115) * .2;
    if (distance < 32 && paperWindow.scrollTop > 0) paperWindow.scrollTop -= (32 - distance) * .2;
  }
}

function stop() {
  if (frame !== null) cancelAnimationFrame(frame);
  frame = null;
  frameTime = null;
}

function tick(now) {
  if (frameTime !== null) {
    const delta = clamp(now - frameTime, 1, 100);
    const catchUp = clamp((scene.duration - position) / 8000, 1, 2.4);
    position = Math.min(scene.duration, position + delta * catchUp);
  }
  frameTime = now;
  if (position >= scene.duration) {
    stop();
    syncControls();
  } else {
    frame = requestAnimationFrame(tick);
  }
  draw();
}

function play(restart = false) {
  if (!scene.duration) return;
  if (request) request.autoplay = true;
  stop();
  if (reducedMotion.matches) {
    position = scene.duration;
  } else {
    if (restart || (position >= scene.duration && !request?.live)) position = 0;
    if (position < scene.duration) frame = requestAnimationFrame(tick);
  }
  syncControls();
  draw();
}

function validPoints(points) {
  return Array.isArray(points) && points.every((point) =>
    Array.isArray(point) && point.length === 2 && point.every(Number.isFinite));
}

function checkedItem(item) {
  if (item?.kind === "break") return item;
  if (!item || typeof item.text !== "string") throw new Error("推理服务返回了无效的书写单元。");
  if (item.kind === "space" || item.kind === "literal") return item;
  if (item.kind !== "ink" || !Number.isFinite(item.advance) || item.advance <= 0 ||
      !Array.isArray(item.strokes) || !item.strokes.some((stroke) => stroke?.length) ||
      !item.strokes.every(validPoints)) {
    throw new Error("推理服务返回了无效笔迹。");
  }
  return item;
}

async function generate(text, options, signal, onProgress) {
  const response = await fetch("/api/generate", {
    method: "POST", headers: { "Content-Type": "application/json", Accept: streamType },
    body: JSON.stringify({ text, ...options }), signal,
  });
  if (!response.ok || response.headers.get("Content-Type")?.split(";")[0] !== streamType) {
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || "推理失败。");
    if (!Array.isArray(payload.items) || !payload.items.length) throw new Error("推理服务没有返回书写结果。");
    return payload.items.map(checkedItem);
  }

  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  const completed = [];
  let buffer = "", live = null;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) throw new Error("笔迹传输中断，请重试。");
      buffer += value;
      let start = 0, end;
      while ((end = buffer.indexOf("\n", start)) !== -1) {
        const event = JSON.parse(buffer.slice(start, end));
        start = end + 1;
        switch (event.type) {
          case "start":
            if (live || typeof event.text !== "string") throw new Error("推理服务返回了无效的书写单元。");
            live = { kind: "preview", text: event.text, fit: event.fit, strokes: [] };
            break;
          case "points": {
            const { stroke, points } = event;
            if (!live || !Number.isInteger(stroke) || stroke < 0 || stroke > live.strokes.length ||
                !validPoints(points) || !points.length) throw new Error("推理服务返回了无效笔迹。");
            if (stroke === live.strokes.length) live.strokes.push([]);
            live.strokes[stroke].push(...points);
            break;
          }
          case "item":
            completed.push(checkedItem(event.item));
            live = null;
            break;
          case "discard":
            live = null;
            break;
          case "done":
            if (live || !completed.length) throw new Error("推理服务没有返回完整笔迹。");
            return completed;
          case "error":
            throw new Error(event.error || "推理失败。");
          default:
            throw new Error("推理服务返回了未知的笔迹消息。");
        }
      }
      buffer = buffer.slice(start);
      if (start) onProgress(completed, live);
    }
  } finally {
    reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function flatten(segments) {
  return segments.flatMap(({ separator, offset: at, ink }, index) => {
    const prefix = [];
    if (index) prefix.push({ kind: "submission" });
    if (separator) prefix.push({ kind: "join" });
    if (at.x || at.y || at.lineStart) prefix.push({ kind: "move", ...at });
    return prefix.concat(ink);
  });
}

async function write(rewrite = false) {
  const text = paperInput.value;
  if (request) {
    if (!rewrite && text.trim()) request.queued = true;
    return;
  }
  if (rewrite && !sections.length) {
    await rewriteRegions();
    return;
  }
  if (!rewrite && !text.trim()) return;

  const oldText = writtenText();
  const separator = oldText && !/\s$/.test(oldText) && !/^\s/.test(text) ? " " : "";
  const entries = rewrite ? sections : [{ text, separator, offset }];
  const controller = new AbortController();
  const pending = { controller, queued: false, autoplay: true, redraw: null, presented: false,
    draft: rewrite ? null : { scrollTop: paperInput.scrollTop } };
  const options = generationOptions();

  request = pending;
  if (pending.draft) {
    pendingDraft.textContent = text;
    paperInput.value = "";
  }
  message("正在生成笔迹…");
  placeEditor();
  syncControls();

  const before = { items, offset, position, scrollTop: paperWindow.scrollTop };
  const prefix = rewrite ? [] : sections;
  const nextOffset = rewrite ? offset : { x: 0, y: 0 };
  const generated = [];
  let preview = null;

  function present() {
    pending.redraw = null;
    if (request !== pending) return;
    const partial = preview ? preview.ink.concat(preview.live?.strokes.length ? [preview.live] : []) : [];
    if (!pending.presented && !generated.length && !partial.some((item) => item.strokes?.length || item.kind === "literal")) return;
    const nextSections = prefix.concat(generated);
    if (partial.length) nextSections.push({ ...preview.segment, ink: partial });
    const nextItems = flatten(nextSections).concat(draft ? [] : regionItems(placedRegions()));
    const next = decorateScene(layout(canvas.getContext("2d"), nextItems, paper.clientWidth,
      paperWindow.clientHeight, nextOffset, extentRows(), shownTemplate()));
    const first = !pending.presented;
    pending.live = Boolean(preview?.live?.strokes.length);
    let start = first && rewrite ? 0 : position;
    if (first && pending.live && pending.autoplay && (rewrite || position >= scene.duration)) {
      const from = rewrite ? 0 : scene.actions.length;
      const firstStroke = next.actions.find((action, index) => index >= from && action.kind === "ink");
      if (firstStroke) start = firstStroke.contact;
    }
    if (first && rewrite) {
      stop();
      paperWindow.scrollTop = 0;
    }
    pending.presented = true;
    pending.draft = null;
    items = nextItems;
    offset = nextOffset;
    resizeScene(next, reducedMotion.matches && pending.autoplay ? next.duration : start);
    if (pending.autoplay && frame === null && position < scene.duration) play();
  }

  function schedulePresent() {
    if (pending.redraw === null && request === pending) pending.redraw = requestAnimationFrame(present);
  }

  let success = false;
  try {
    for (const segment of entries) {
      const ink = await generate(segment.text, options, controller.signal, (ink, live) => {
        preview = { segment, ink, live };
        schedulePresent();
      });
      if (request !== pending) return;
      preview = null;
      generated.push({ ...segment, ink });
      schedulePresent();
    }
    if (pending.redraw !== null) cancelAnimationFrame(pending.redraw);
    present();
    sections = prefix.concat(generated);
    const count = items.filter((item) => item.kind === "ink").length;
    canvas.setAttribute("aria-label", "手写轨迹 " + writtenText().slice(0, 260));
    message(count ? "已生成 " + count + " 个书写单元" : "已排版文字");
    success = true;
  } catch (error) {
    if (request === pending) {
      if (pending.presented) {
        stop();
        pending.live = false;
        items = before.items;
        offset = before.offset;
        const restored = decorateScene(layout(canvas.getContext("2d"), items, paper.clientWidth,
          paperWindow.clientHeight, offset, extentRows(), shownTemplate()));
        resizeScene(restored, before.position);
        paperWindow.scrollTop = before.scrollTop;
      }
      if (!rewrite) paperInput.value = text + (paperInput.value ? " " + paperInput.value : "");
      message(error.message || "推理失败。", true);
    }
  } finally {
    if (pending.redraw !== null) cancelAnimationFrame(pending.redraw);
    if (request === pending) {
      request = null;
      syncControls();
      placeEditor();
      if (success && pending.queued) write();
      if (success) recompose();
      if (success && rewrite) rewriteRegions();
    }
  }
}

function cancelRegionJobs() {
  for (const job of regionJobs.values()) job.controller.abort();
  regionJobs.clear();
  regionInputs?.clearBusy();
}

function clearPage() {
  request?.controller.abort();
  request = null;
  cancelRegionJobs();
  stop();
  if (scene.bounds && !reducedMotion.matches) {
    const leaving = document.createElement("canvas");
    leaving.width = canvas.width;
    leaving.height = canvas.height;
    leaving.style.height = canvas.style.height;
    leaving.getContext("2d").drawImage(canvas, 0, 0);
    paper.insertBefore(leaving, element("pen-pose"));
    const transition = leaving.animate([{ opacity: 1 }, { opacity: 0, transform: "translateY(14px)" }], {
      duration: 210, easing: "cubic-bezier(.45, 0, .55, 1)",
    });
    transition.finished.then(() => leaving.remove(), () => leaving.remove());
  }
  sections = [];
  items = [];
  offset = { x: 0, y: 0 };
  // Clear every stroke on the page, but keep the template geometry and the
  // typed field text so each region can be written again with Enter.
  regions = regions.map((region) => ({ ...region, written: "", optionsKey: "", items: null }));
  paperWindow.scrollTop = 0;
  paperInput.value = "";
  recompose(true);
  canvas.setAttribute("aria-label", "手写轨迹");
  save();
  message(regions.length ? "已清页：模板和输入文字保留，在输入区按 Enter 可重新生成。" : "");
  paperInput.focus({ preventScroll: true });
}

async function writeIntoRegion(id, text, force = false) {
  const region = regions.find((entry) => entry.id === id);
  if (!region) return;
  const value = text.replace(/\r\n?/g, "\n").slice(0, 400);
  const running = regionJobs.get(id);
  if (running) {
    // One generation per region; remember the latest commit for afterwards.
    running.pending = value;
    return;
  }
  if (!value.trim()) {
    regions = regions.map((entry) => (entry.id === id
      ? { ...entry, text: "", written: "", optionsKey: "", items: null } : entry));
    regionInputs.set(id, "");
    recompose(true);
    save();
    message("已清空「" + region.label + "」");
    return;
  }
  const key = optionsKey();
  if (!force && value === region.written && region.items?.length && key === region.optionsKey) return;

  const controller = new AbortController();
  const job = { controller, text: value, pending: null };
  regionJobs.set(id, job);
  regionInputs.setBusy(id, true);
  syncControls();
  message("正在写入「" + region.label + "」…");
  try {
    // The model normalizes a whole sequence into a fixed coordinate
    // space, so a long field comes back squeezed into one tiny line.
    // Generate in short chunks instead; each chunk keeps natural
    // glyph size and the field layout wraps between chunks.
    const units = [];
    const lines = value.split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      if (index) units.push({ kind: "break", text: "\n" });
      const chars = [...lines[index]];
      for (let start = 0; start < chars.length; start += 6) {
        const chunk = chars.slice(start, start + 6).join("");
        if (!chunk.trim() && chunk) {
          units.push({ kind: "space", text: chunk });
          continue;
        }
        if (!chunk) continue;
        // A trailing space keeps the model from swallowing the
        // chunk's last character (e.g. the 日 in a date); drop the
        // space unit it returns so chunks join without a gap.
        const generated = await generate(chunk + "  ", generationOptions(), controller.signal, () => {});
        while (generated.at(-1)?.kind === "space") generated.pop();
        units.push(...generated);
        if (regionJobs.get(id) !== job) return;
      }
    }
    if (regionJobs.get(id) !== job) return;
    if (!units.some((unit) => unit.kind === "ink" || unit.kind === "literal")) {
      throw new Error("「" + value + "」没有生成可用的笔迹。");
    }
    const current = regions.find((entry) => entry.id === id);
    if (!current) return;
    if (current.text !== value && job.pending === null) {
      // The user kept typing: keep their text visible, drop the stale ink.
      message("「" + region.label + "」的文字已变化，未覆盖新输入；按 Enter 重新生成。");
      return;
    }
    regions = regions.map((entry) => (entry.id === id
      ? { ...entry, items: units, written: value, optionsKey: key,
          text: job.pending ?? entry.text } : entry));
    recompose(true);
    position = scene.duration;
    draw();
    save();
    message("已写入「" + region.label + "」");
  } catch (error) {
    if (regionJobs.get(id) === job && error.name !== "AbortError") {
      // Text stays in the box (dirty state) so the user can retry.
      message(error.message || "写入失败。", true);
      syncRegions();
    }
  } finally {
    if (regionJobs.get(id) === job) {
      regionJobs.delete(id);
      regionInputs.setBusy(id, false);
      syncControls();
      const pending = job.pending;
      if (pending !== null && (pending !== value || optionsKey() !== key)) {
        writeIntoRegion(id, pending, pending === value)
          .catch((error) => message(error.message || "写入失败。", true));
      }
    }
  }
}

function commitRegion(id, text) {
  writeIntoRegion(id, text).catch((error) => message(error.message || "写入失败。", true));
}

async function rewriteRegions() {
  for (const region of [...regions]) {
    if (region.text.trim()) await writeIntoRegion(region.id, region.text, true);
  }
}

function buildRegionInputs() {
  regionInputs.build(shownRegions(), { readonly: Boolean(draft) });
}

function applyTemplate(next) {
  request?.controller.abort();
  request = null;
  stop();
  cancelRegionJobs();
  if (next.paper) {
    settings = settingsFrom({ ...settings, paper: { ...settings.paper, ...next.paper } });
    panel.sync(settings);
    paperTint();
  }
  template = normalizeTemplate(next.template);
  regions = normalizeRegions(next.regions.map((region, index) => ({
    ...region, label: region.label || "输入区 " + (index + 1),
    text: "", written: "", optionsKey: "", items: null,
  })));
  draft = null;
  workspace.dataset.marking = "false";
  regionEditor?.disable();
  sections = [];
  offset = { x: 0, y: 0 };
  paperWindow.scrollTop = 0;
  paperInput.value = "";
  buildRegionInputs();
  recompose(true);
  position = 0;
  redrawAppearance(true);
  syncControls();
  save();
  message(template.page
    ? "模板已应用：已按 Word 的" + (template.page.orientation === "landscape" ? "横向" : "纵向") +
      "版式和行高摆好，在输入区里输入文字，按 Enter 生成手写笔迹。"
    : "模板已应用：在输入区里输入文字，按 Enter 生成手写笔迹。");
  const first = regions[0];
  if (first) regionInputs.focus(first.id);
  rememberTemplate();
}

// --- Home screen: pick a template, import one, or open settings. ---
// Applied templates are kept in a small library so the first screen can
// offer them again; only geometry is stored, never filled-in text.
const libraryKey = "inkzi.library.v1";
const home = element("home");

function loadLibrary() {
  try {
    const list = JSON.parse(localStorage.getItem(libraryKey));
    return Array.isArray(list) ? list.filter((entry) => entry?.template) : [];
  } catch { return []; }
}

function rememberTemplate() {
  if (!template) return;
  const name = (template.filename || "未命名模板").replace(/\.[^.]+$/, "");
  const entry = {
    name, savedAt: Date.now(), template,
    regions: regions.map(({ id, label, x, row, width, rows }) => ({ id, label, x, row, width, rows })),
  };
  const list = [entry, ...loadLibrary().filter((item) => item.name !== name)].slice(0, 24);
  try { localStorage.setItem(libraryKey, JSON.stringify(list)); } catch { /* library is a convenience */ }
}

function renderHome() {
  const list = loadLibrary();
  const box = element("home-library");
  box.replaceChildren();
  element("home-library-empty").hidden = list.length > 0;
  element("home-library-count").textContent = list.length ? list.length + " 张已保存" : "";
  for (const entry of list) {
    const card = document.createElement("button");
    card.type = "button";
    card.className = "home-card";
    const landscape = entry.template.page?.orientation === "landscape";
    const sheet = document.createElement("span");
    sheet.className = "home-sheet";
    sheet.style.aspectRatio = landscape ? "1.55" : "0.72";
    const name = document.createElement("span");
    name.className = "home-card-name";
    name.textContent = entry.name;
    const meta = document.createElement("span");
    meta.className = "home-card-meta";
    meta.textContent = (landscape ? "横向" : "纵向") + " · " + entry.regions.length + " 个输入区";
    card.append(sheet, name, meta);
    card.addEventListener("click", () => {
      home.hidden = true;
      applyTemplate({ template: entry.template, regions: entry.regions });
    });
    box.append(card);
  }
  const cont = element("home-continue");
  if (template) {
    cont.hidden = false;
    cont.textContent = "继续填写《" + (template.filename || "当前模板").replace(/\.[^.]+$/, "") + "》→";
  } else cont.hidden = true;
}

function showHome() {
  renderHome();
  home.hidden = false;
}

function resetTemplate() {
  request?.controller.abort();
  request = null;
  stop();
  cancelRegionJobs();
  template = null;
  regions = [];
  draft = null;
  workspace.dataset.marking = "false";
  regionEditor?.disable();
  buildRegionInputs();
  templateLayer?.clear();
  recompose(true);
  save();
  message("已移除模板");
  paperInput.focus({ preventScroll: true });
}

function chooseRandomWriter() {
  const candidates = available.writers.filter(({ id }) => id !== writer.value);
  const choice = candidates[Math.floor(Math.random() * candidates.length)] ?? available.writers[0];
  if (!choice) return;
  writerPreference = writer.value = choice.id;
  save();
}

function focusPaper() {
  paperInput.focus({ preventScroll: true });
  paperInput.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function openSettings(open) {
  inspector.hidden = !open;
  settingsToggle.setAttribute("aria-expanded", String(open));
  const focus = open ? element("close-settings") : settingsToggle;
  focus.focus({ preventScroll: true });
}

async function exportPng() {
  if (!scene.exportBounds || exporting) return;
  exporting = true;
  syncControls();
  try {
    const blob = await new Promise((resolve) => makePng(scene, settings).toBlob(resolve, "image/png"));
    if (!blob) throw new Error("无法生成 PNG。");
    const url = URL.createObjectURL(blob);
    const download = document.createElement("a");
    download.href = url;
    download.download = "inkzi.png";
    document.body.append(download);
    download.click();
    download.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  } catch (error) {
    message(error.message || "无法生成 PNG。", true);
  } finally {
    exporting = false;
    syncControls();
  }
}


// ---- Printing: full page (template + ink) or overprint (ink only
// onto a pre-printed form), with mm calibration kept per browser.
const printPanel = element("print-panel");
const printSettingsKey = "inkzi.print.v1";
function loadPrintSettings() {
  try { return JSON.parse(localStorage.getItem(printSettingsKey)) || {}; } catch { return {}; }
}
function printOptions() {
  const mode = document.querySelector('input[name="print-mode"]:checked')?.value ?? "full";
  const paperChoice = element("print-paper").value;
  const sizes = { a4: [210, 297], a5: [148, 210], b5: [176, 250] };
  let paperMm = null;
  if (sizes[paperChoice]) {
    const landscape = scene.templatePage
      ? scene.templatePage.width > scene.templatePage.height
      : scene.frame?.orientation === "landscape";
    paperMm = landscape ? [...sizes[paperChoice]].reverse() : sizes[paperChoice];
  }
  return {
    inkOnly: mode === "ink",
    paperMm,
    scalePct: Number(element("print-scale").value) || 100,
    offsetXMm: Number(element("print-offset-x").value) || 0,
    offsetYMm: Number(element("print-offset-y").value) || 0,
  };
}
function refreshPrintPreview() {
  if (!scene.exportBounds) return;
  const options = printOptions();
  localStorage.setItem(printSettingsKey, JSON.stringify({
    mode: options.inkOnly ? "ink" : "full",
    paper: element("print-paper").value,
    scalePct: options.scalePct, offsetXMm: options.offsetXMm, offsetYMm: options.offsetYMm,
  }));
  const { canvas: page, paperMm } = makePrintCanvas(scene, settings, { ...options, dpi: 150 });
  element("print-preview").src = page.toDataURL("image/png");
  element("print-status").textContent =
    (options.inkOnly ? "套打：只打印笔迹，请把现成表单放进打印机。" : "整页打印：模板和笔迹一起打在白纸上。") +
    ` 纸张 ${Math.round(paperMm[0])}×${Math.round(paperMm[1])}mm。`;
  return paperMm;
}
function openPrint() {
  const saved = loadPrintSettings();
  const mode = saved.mode === "ink" ? "ink" : "full";
  document.querySelector(`input[name="print-mode"][value="${mode}"]`).checked = true;
  element("print-paper").value = saved.paper ?? "auto";
  element("print-scale").value = saved.scalePct ?? 100;
  element("print-offset-x").value = saved.offsetXMm ?? 0;
  element("print-offset-y").value = saved.offsetYMm ?? 0;
  printPanel.hidden = false;
  refreshPrintPreview();
}
function doPrint() {
  const options = printOptions();
  const { canvas: page, paperMm } = makePrintCanvas(scene, settings, options);
  const image = element("print-image");
  image.src = page.toDataURL("image/png");
  image.style.width = paperMm[0] + "mm";
  image.style.height = paperMm[1] + "mm";
  element("print-page-style").textContent =
    `@page { size: ${paperMm[0]}mm ${paperMm[1]}mm; margin: 0; }`;
  const start = () => window.print();
  if (image.complete) start(); else image.onload = start;
}
printButton.addEventListener("click", openPrint);
element("print-close").addEventListener("click", () => { printPanel.hidden = true; });
element("print-go").addEventListener("click", doPrint);
printPanel.addEventListener("change", refreshPrintPreview);
printPanel.addEventListener("input", refreshPrintPreview);
printPanel.addEventListener("keydown", (event) => {
  if (event.key === "Escape") printPanel.hidden = true;
});

settingsToggle.addEventListener("click", () => openSettings(inspector.hidden));
element("home-open").addEventListener("click", showHome);
element("home-continue").addEventListener("click", () => { home.hidden = true; });
element("home-blank").addEventListener("click", () => {
  home.hidden = true;
  if (template) resetTemplate();
  paperInput.focus({ preventScroll: true });
});
element("home-import").addEventListener("click", () => {
  home.hidden = true;
  element("template-open").click();
});
element("home-settings").addEventListener("click", () => openSettings(true));
element("close-settings").addEventListener("click", () => openSettings(false));
inspector.addEventListener("keydown", (event) => {
  if (event.key === "Escape") openSettings(false);
});
element("clear").addEventListener("click", clearPage);
element("rewrite").addEventListener("click", () => write(true));
element("random-writer").addEventListener("click", chooseRandomWriter);
element("reset-settings").addEventListener("click", resetSettings);
exportButton.addEventListener("click", exportPng);
element("replay").addEventListener("click", () => play(true));
playButton.addEventListener("click", () => {
  if (playButton.dataset.playing !== "true") play();
  else {
    if (request) request.autoplay = false;
    stop();
    syncControls();
    draw();
  }
});
writer.addEventListener("change", () => { writerPreference = writer.value; save(); });
paper.addEventListener("click", (event) => {
  if (draft?.marking) return;
  if (event.target.closest(".field-box, #region-layer, #editor, button, textarea, select, a")) return;
  if (document.activeElement !== paperInput) focusPaper();
});
paperInput.addEventListener("compositionstart", () => { composing = true; });
paperInput.addEventListener("compositionend", () => { composing = false; });
paperInput.addEventListener("input", placeEditor);
paperWindow.addEventListener("scroll", () => {
  if (!scene || frame !== null) return;
  if (position < scene.duration && !reducedMotion.matches) draw();
  else drawParkedPencil();
}, { passive: true });
paperInput.addEventListener("keydown", (event) => {
  if (composing || event.isComposing || event.keyCode === 229) return;
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    if (paperInput.value.trim()) write();
    else if (!request) {
      offset = { x: 0, y: Math.min(160, offset.y + 1), lineStart: true };
      arrange(true);
      focusPaper();
    }
  } else if (!paperInput.value && !request && /^Arrow(Up|Down|Left|Right)$/.test(event.key)) {
    event.preventDefault();
    const dx = { ArrowLeft: -18, ArrowRight: 18 }[event.key] ?? 0;
    const dy = { ArrowUp: -1, ArrowDown: 1 }[event.key] ?? 0;
    offset = { ...offset, x: clamp(offset.x + dx, -scene.width, scene.width), y: clamp(offset.y + dy, -160, 160) };
    arrange(true);
    focusPaper();
  }
});
progress.addEventListener("input", () => {
  if (request) request.autoplay = false;
  stop();
  position = Number(progress.value) / 1000 * scene.duration;
  syncControls();
  draw();
});
for (const type of ["pointerdown", "keydown"]) {
  window.addEventListener(type, sound.unlock, { capture: true, passive: true });
}
document.addEventListener("visibilitychange", () => {
  if (document.hidden && scene) sound.update({ type: "rest", point: [scene.editor.x, scene.editor.y] }, scene.width);
});

panel.sync(settings);
panel.showSampling(false);
regions = normalizeRegions(stored?.regions);
template = normalizeTemplate(stored?.template);
if (!template) regions = [];
templateLayer = createTemplateLayer(element("template-layer"));
regionInputs = createRegionInputs(element("field-layer"), {
  onInput(id, text) {
    regions = regions.map((entry) => (entry.id === id ? { ...entry, text } : entry));
    saveSoon();
  },
  onCommit: commitRegion,
});
buildRegionInputs();
regionEditor = createRegionEditor(element("region-layer"), {
  onChange(next) {
    flow.addRegion(next.at(-1));
  },
});

let focusBeforeDraft = null;
flow = createTemplateFlow({
  onOpen() {
    element("template-current").hidden = !template;
    if (!draft) {
      const active = document.activeElement;
      focusBeforeDraft = active?.classList?.contains("field-box") ? active.id.replace(/^region-/, "") : null;
    }
  },
  onDraft(next) {
    draft = { template: next.template, regions: normalizeRegions(next.regions), marking: Boolean(next.marking) };
    workspace.dataset.marking = String(draft.marking);
    regionEditor.setRegions(draft.regions);
    buildRegionInputs();
    recompose(true);
    if (draft.marking && scene) regionEditor.enable(scene);
    else regionEditor.disable();
  },
  onCancel() {
    draft = null;
    workspace.dataset.marking = "false";
    regionEditor.disable();
    buildRegionInputs();
    recompose(true);
    if (focusBeforeDraft && regions.some((region) => region.id === focusBeforeDraft)) {
      regionInputs.focus(focusBeforeDraft);
    } else {
      paperInput.focus({ preventScroll: true });
    }
    focusBeforeDraft = null;
  },
  onApply(next) {
    applyTemplate(next);
    focusBeforeDraft = null;
  },
});
element("template-remove").addEventListener("click", () => {
  flow.discard();
  element("template-current").hidden = true;
  resetTemplate();
});
paperTint();
arrange();
recompose(true);
if (template && /\.docx$/i.test(template.filename) && !template.contentWidth) {
  // Imported before Word geometry was kept: the proportions cannot
  // be recovered from the stored rows, so say what fixes it.
  message("这个 Word 模板是旧版导入的，版式比例没有保存。重新导入一次 Word 文件，就会按原版式摆好。", true);
}
if (scene.bounds) {
  position = scene.duration;
  draw();
  syncControls();
}
new ResizeObserver(() => arrange()).observe(paperWindow);
loadCapabilities();
// First screen is the home page: pick a template, import one, or settings.
rememberTemplate();
showHome();
