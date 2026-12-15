// Template workflow: import a table/text, carve input regions, apply, then write.
// This flow owns only the draft. The applied template lives in app.js; cancelling
// here discards the draft and leaves the applied template untouched.

import { parseTemplate } from "./template.js";
import { parseDocx } from "./docx.js";

const MAX_FILE_BYTES = 1_000_000;
const MAX_TEXT_CHARS = 200_000;

export function createTemplateFlow({ onDraft, onCancel, onApply, onOpen }) {
  const panel = document.getElementById("template-panel");
  const drop = document.getElementById("template-drop");
  const file = document.getElementById("template-file");
  const area = document.getElementById("template-text");
  const start = document.getElementById("region-start");
  const undo = document.getElementById("region-undo");
  const apply = document.getElementById("template-apply");
  const list = document.getElementById("region-list");
  const readout = document.getElementById("region-readout");
  const applyRow = document.getElementById("apply-row");
  const status = document.getElementById("template-status");
  const steps = document.getElementById("template-steps");

  let template = null;
  let regions = [];
  let paper = null;
  let marking = false;

  const say = (text, isError = false) => {
    status.textContent = text;
    status.dataset.error = String(isError);
  };

  const draft = () => onDraft({ template, regions, marking });

  function step(active) {
    for (const item of steps.children) {
      item.dataset.active = String(Number(item.dataset.step) === active);
      item.dataset.done = String(Number(item.dataset.step) < active);
    }
  }

  function renderRegions() {
    // Keep meaningful labels (Word import names fields after the
    // printed cell); only generic carved regions get renumbered.
    regions = regions.map((region, index) => ({
      ...region,
      label: region.label && !/^输入区 \d+$/.test(region.label)
        ? region.label : "输入区 " + (index + 1),
    }));
    list.replaceChildren();
    regions.forEach((region) => {
      const row = document.createElement("li");
      row.textContent = region.label + " · 第 " + region.row + " 行起 " + region.rows + " 行 · 宽 " + Math.round(region.width * 100) + "%";
      const remove = document.createElement("button");
      remove.type = "button";
      remove.textContent = "×";
      remove.setAttribute("aria-label", "删除 " + region.label);
      remove.addEventListener("click", () => {
        regions = regions.filter((entry) => entry.id !== region.id);
        renderRegions();
        draft();
      });
      row.append(remove);
      list.append(row);
    });
    readout.hidden = !regions.length;
    apply.disabled = !regions.length;
    undo.disabled = !regions.length;
  }

  function adopt(text, filename = "") {
    try {
      if (text.length > MAX_TEXT_CHARS) throw new Error("模板内容太长，最多 " + MAX_TEXT_CHARS + " 字。");
      template = parseTemplate(text, filename);
      regions = [];
      paper = null;
      renderRegions();
      step(2);
      say("已解析 " + template.rows.length + " 行。下一步在纸面上划出输入区。");
      applyRow.hidden = false;
      start.disabled = false;
      draft();
      start.focus({ preventScroll: true });
    } catch (error) {
      // Keep any earlier draft preview; a bad edit must not wipe the paper.
      say(error.message || "无法解析这个模板。", true);
    }
  }

  async function adoptDocx(selected) {
    const parsed = await parseDocx(await selected.arrayBuffer(), selected.name || "");
    template = parsed.template;
    regions = parsed.regions;
    paper = parsed.paper;
    area.value = "";
    renderRegions();
    step(regions.length ? 3 : 2);
    say("已导入 Word 模板" +
      (template.page ? "（" + (template.page.orientation === "landscape" ? "横向" : "纵向") + "版式）" : "") +
      "，已按空格自动设好 " + regions.length +
      " 个输入区，纸面已按模板比例摆好。可以点「开始在纸面划定」增删调整，或直接应用模板。");
    applyRow.hidden = false;
    start.disabled = false;
    draft();
    apply.focus({ preventScroll: true });
  }

  async function readFile(selected) {
    if (!selected) return;
    try {
      if (selected.size > MAX_FILE_BYTES) throw new Error("文件太大，最多 1 MB。");
      if (/\.docx$/i.test(selected.name || "")) {
        await adoptDocx(selected);
        return;
      }
      const text = await selected.text();
      if (!text.trim()) throw new Error("这个文件是空的。");
      area.value = text;
      adopt(text, selected.name || "");
    } catch (error) {
      say(error.message || "无法读取这个文件。", true);
    } finally {
      file.value = "";
    }
  }

  function clearDraft() {
    template = null;
    regions = [];
    paper = null;
    marking = false;
    area.value = "";
    file.value = "";
    renderRegions();
    applyRow.hidden = true;
    step(1);
    say("");
  }

  function open() {
    panel.hidden = false;
    onOpen?.();
    if (template) {
      // Resuming a draft (for example after carving): keep it as-is.
      marking = false;
      applyRow.hidden = false;
      step(regions.length ? 3 : 2);
      draft();
    } else {
      applyRow.hidden = true;
      step(1);
      say("");
    }
    area.focus({ preventScroll: true });
  }

  function cancel() {
    panel.hidden = true;
    clearDraft();
    onCancel();
  }

  function discard() {
    panel.hidden = true;
    clearDraft();
  }

  start.addEventListener("click", () => {
    if (!template) {
      say("先导入模板内容。", true);
      return;
    }
    marking = true;
    panel.hidden = true;
    applyRow.hidden = false;
    draft();
    say("在纸面上拖动鼠标或手指来划出输入区，然后点「应用模板」。");
  });

  undo.addEventListener("click", () => {
    regions = regions.slice(0, -1);
    renderRegions();
    draft();
  });

  apply.addEventListener("click", async () => {
    if (!template || !regions.length) return;
    apply.disabled = true;
    say("正在应用模板…");
    try {
      await onApply({ template, regions, paper });
      panel.hidden = true;
      clearDraft();
    } catch (error) {
      say(error.message || "应用模板失败。", true);
    } finally {
      apply.disabled = false;
    }
  });

  document.getElementById("template-open").addEventListener("click", open);
  document.getElementById("template-close").addEventListener("click", cancel);
  panel.addEventListener("keydown", (event) => {
    if (event.key === "Escape") cancel();
  });
  document.addEventListener("keydown", (event) => {
    if (marking && panel.hidden && event.key === "Escape") cancel();
  });
  drop.addEventListener("click", () => file.click());
  drop.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      file.click();
    }
  });
  file.addEventListener("change", () => readFile(file.files?.[0]));
  for (const type of ["dragenter", "dragover"]) {
    drop.addEventListener(type, (event) => {
      event.preventDefault();
      drop.dataset.over = "true";
    });
  }
  for (const type of ["dragleave", "dragend", "drop"]) {
    drop.addEventListener(type, () => { drop.dataset.over = "false"; });
  }
  drop.addEventListener("drop", (event) => {
    event.preventDefault();
    readFile(event.dataTransfer?.files?.[0]);
  });
  area.addEventListener("change", () => {
    const text = area.value;
    if (text.trim()) adopt(text);
  });

  return {
    open,
    cancel,
    discard,
    addRegion(region) {
      regions = regions.concat(region);
      renderRegions();
      step(3);
      marking = true;
      draft();
      panel.hidden = false;
      applyRow.hidden = false;
      say("已划出 " + regions.length + " 个输入区。还可以继续划，或点「应用模板」。");
    },
    get marking() {
      return marking;
    },
    get hasDraft() {
      return Boolean(template);
    },
  };
}
