import { clamp, paperFont } from "./settings.js";
import { regionBox, templateFrame } from "./template.js";

const mix = (a, b, t) => a + (b - a) * t;
const distance = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);
const pointBetween = (a, b, t) => [mix(a[0], b[0], t), mix(a[1], b[1], t)];
const markPattern = /^\p{Mark}+$/u;
const segmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;
const motion = {
  speed: .58, acceleration: .25, curveRadius: .28, startSpeed: .55, touch: 26,
  lift: 17, travel: 1.55, liftPause: 18, wordPause: 55, linePause: 100,
};
const wordSpace = .34;

function includePoint(bounds, x, y) {
  bounds[0] = Math.min(bounds[0], x);
  bounds[1] = Math.min(bounds[1], y);
  bounds[2] = Math.max(bounds[2], x);
  bounds[3] = Math.max(bounds[3], y);
}

function strokePoints(points) {
  const smoothed = points.map((point, i) => {
    if (i === 0 || i === points.length - 1) return point;
    const middle = pointBetween(points[i - 1], points[i + 1], .5);
    return pointBetween(point, middle, .154);
  });
  const result = [smoothed[0]];
  for (let i = 1; i < smoothed.length; i += 1) {
    const a = smoothed[i - 1], b = smoothed[i];
    const count = Math.min(200, Math.ceil(distance(a, b) / 3));
    for (let step = 1; step <= count; step += 1) result.push(pointBetween(a, b, step / count));
  }
  return result;
}

function layStroke(raw, start, em) {
  const points = strokePoints(raw);
  const [x, y] = points[0];
  const bounds = [x, y, x, y];
  const times = [0], spans = [0];
  let elapsed = 0;
  let length = 0;
  for (let i = 1; i < points.length; i += 1) {
    const before = points[i - 1], after = points[i];
    includePoint(bounds, ...after);
    const span = distance(before, after);
    const phase = (i - .5) / (points.length - 1);
    const ramp = Math.sin(Math.PI * phase);
    const momentum = mix(1, mix(motion.startSpeed, 1, ramp), motion.acceleration);
    const following = points[i + 1];
    const turn = following ? distance(after, following) + span - distance(before, following) : 0;
    elapsed += span / (motion.speed * momentum) + Math.max(0, turn) * (motion.curveRadius / motion.speed);
    length += span;
    times.push(elapsed);
    spans.push(length);
  }
  const active = Math.max(22, elapsed);
  return {
    kind: "ink", points, times, spans, length, elapsed, start, em, bounds,
    contact: start + motion.touch, end: start + motion.touch + active,
  };
}

export function layout(context, items, width, viewportHeight, offset, extentRows = 0, template = null) {
  const narrow = width < 620;
  // A Word template brings its own frame: the form is scaled to the
  // paper width at its printed proportions and orientation, and the
  // freehand ruled geometry only fills in around it.
  const frame = templateFrame(width, template);
  const em = frame
    ? Math.max(34, Math.min(59, frame.lineHeight * 1.18))
    : (narrow ? .82 : 1) * 59;
  const margin = frame ? frame.left : Math.min(narrow ? 25 : 56, width * .19);
  const lineWidth = narrow ? 520 : 1040;
  const penRoom = narrow ? 8 : 40;
  const available = frame ? frame.width
    : Math.max(1, Math.min(lineWidth, width - 2 * margin - Math.min(penRoom, width * .14)));
  const right = margin + available;
  // Keep the first strokes below the controls at the top of the paper.
  const ruleGap = frame ? frame.lineHeight : Math.round(em * 1.45);
  const firstRule = frame ? frame.top + ruleGap
    : Math.round(Math.max(em * 1.66, 57 + em * .9));
  const fontSize = Math.max(14, Math.round(em * .63));
  const font = fontSize + "px " + paperFont;
  const draftSize = Math.max(16, Math.round(em * .62));
  const draftFont = draftSize + "px " + paperFont;
  const actions = [];
  const drafts = [];
  const bounds = [Infinity, Infinity, -Infinity, -Infinity];
  const initial = [margin, firstRule];
  let left = initial[0], baseline = initial[1];
  let time = 0, last = initial, extraPause = 0, wordStart = 0;
  let draftEnd = 0;
  let previousInk = false;

  function addDrawing(action) {
    const [left, top, right, bottom] = action.bounds;
    includePoint(bounds, left, top);
    includePoint(bounds, right, bottom);
    action.baseline = baseline;
    actions.push(action);
  }

  function addDraft(text, advance, start, end) {
    context.font = draftFont;
    const parts = segmenter ? Array.from(segmenter.segment(text), ({ segment }) => segment) : Array.from(text);
    let width = 0;
    const letters = parts.map((text) => {
      const part = { text, x: width };
      width += context.measureText(text).width;
      return part;
    });
    const widthLimit = Math.min(advance, width);
    const finish = start + clamp((end - start) * .72, 145, 310);
    drafts.push({ text, letters, x: left, y: baseline, start, finish, width: widthLimit,
      scale: width ? widthLimit / width : 1 });
    draftEnd = Math.max(draftEnd, finish);
  }

  function nextLine() {
    left = margin;
    baseline += ruleGap;
    extraPause += motion.linePause;
    previousInk = false;
  }

  function move({ x, y, lineStart }) {
    if (lineStart && previousInk) leaveSpace();
    left = clamp((lineStart ? margin : left) + x, margin, Math.max(margin, right - em));
    baseline = clamp(baseline + y * ruleGap, firstRule, firstRule + 160 * ruleGap);
    extraPause += y ? motion.linePause : 0;
    previousInk = false;
  }

  function leaveSpace() {
    left += wordSpace * em;
    if (left + 1.4 * em > right) nextLine();
    previousInk = false;
  }

  function travel(point) {
    const span = distance(last, point);
    const duration = Math.min(620, span / motion.travel) + motion.liftPause;
    time += extraPause;
    extraPause = 0;
    if (duration > 0) {
      actions.push({ kind: "travel", from: last, to: point, start: time, end: time + duration });
      time += duration;
    }
  }

  function showMark(mark, x, y) {
    addDrawing({ kind: "mark", text: mark, x, y: y - 6, start: time, end: time,
      bounds: [x - fontSize * .35, y - 6 - fontSize, x + fontSize * .35, y] });
  }

  for (const item of items) {
    switch (item.kind) {
      case "submission":
        time = Math.max(time, draftEnd);
        continue;
      case "move":
        move(item);
        continue;
      case "pinned": {
        // A field lays its own units out inside its box: advances accumulate,
        // literals and spaces keep their place, lines wrap to the box width,
        // and the whole field shrinks until it fits its rows.
        const box = frame && item.region ? regionBox(frame, item.region) : item.box;
        item.box = box;
        const rows = Math.max(1, item.rows || 1);
        const lineHeight = box.height / rows;
        // Model sequences shrink as they grow: a long field's glyphs
        // arrive well under the em the box font size assumes. Scale
        // ink up so the median glyph height reaches .8em, keeping
        // advances in step so wrapping still matches the strokes.
        const extents = item.items
          .filter((unit) => unit.kind === "ink")
          .map((unit) => {
            let low = Infinity, high = -Infinity;
            for (const stroke of unit.strokes) {
              for (const [, py] of stroke) {
                if (py < low) low = py;
                if (py > high) high = py;
              }
            }
            return high - low;
          })
          .filter((extent) => Number.isFinite(extent) && extent > .05)
          .sort((a, b) => a - b);
        const medianExtent = extents.length
          ? extents[Math.floor(extents.length / 2)] : .8;
        const inkBoost = Math.max(1, Math.min(1.8, .8 / medianExtent));
        const unitWidth = (unit, scale) => {
          if (unit.kind === "ink") return unit.advance * box.fontSize * scale * inkBoost;
          if (unit.kind === "space") {
            let spaces = 0;
            for (const char of unit.text) spaces += char === "\t" ? 4 : 1;
            return wordSpace * box.fontSize * spaces * scale;
          }
          if (unit.kind === "literal") {
            context.font = Math.max(6, box.fontSize * scale) + "px " + paperFont;
            return context.measureText(unit.text).width + .07 * box.fontSize * scale;
          }
          return 0;
        };
        const wrap = (scale) => {
          const lines = [[]];
          let used = 0;
          for (const unit of item.items) {
            if (unit.kind === "break") {
              lines.push([]);
              used = 0;
              continue;
            }
            const advance = unitWidth(unit, scale);
            if (used > 0 && used + advance > box.width + .01) {
              lines.push([]);
              used = 0;
              if (unit.kind === "space") continue;
            }
            lines.at(-1).push({ unit, advance });
            used += advance;
          }
          return lines;
        };
        const fits = (scale) => {
          const lines = wrap(scale);
          return lines.length <= rows &&
            lines.every((line) => line.reduce((sum, part) => sum + part.advance, 0) <= box.width + .01);
        };
        let scale = 1;
        if (!fits(1)) {
          let low = .04, high = 1;
          for (let i = 0; i < 28; i += 1) {
            const middle = (low + high) / 2;
            if (fits(middle)) low = middle;
            else high = middle;
          }
          scale = low;
        }
        const lines = wrap(scale);
        const inkScale = box.fontSize * scale * inkBoost;
        lines.forEach((line, lineIndex) => {
          let x = box.left;
          // Centre the glyph in its line: ink rises about .8em above
          // the baseline and sits a little below it.
          const baselineY = box.top + lineHeight * (lineIndex + .5)
            + inkScale * .34;
          for (const { unit, advance } of line) {
            if (unit.kind === "ink") {
              for (const stroke of unit.strokes) {
                if (!stroke.length) continue;
                const points = stroke.map(([px, py]) => [x + px * inkScale, baselineY + py * inkScale]);
                travel(points[0]);
                const action = layStroke(points, time, inkScale);
                addDrawing(action);
                action.baseline = baselineY;
                time = action.end;
                last = action.points.at(-1);
                extraPause = motion.lift;
              }
            } else if (unit.kind === "literal") {
              const size = Math.max(6, box.fontSize * scale);
              travel([x + advance * .5, baselineY - size * .22]);
              const action = { kind: "literal", text: unit.text, x, y: baselineY,
                font: size + "px " + paperFont, start: time, end: time,
                bounds: [x, baselineY - size, x + advance, baselineY] };
              addDrawing(action);
              action.baseline = baselineY;
              last = [x + advance, baselineY];
              extraPause = motion.wordPause;
            }
            x += advance;
          }
        });
        extraPause += motion.wordPause;
        continue;
      }
      case "break":
        nextLine();
        continue;
      case "join":
        leaveSpace();
        continue;
      case "space": {
        let spaces = 0;
        for (const char of item.text) spaces += char === "\t" ? 4 : 1;
        left = Math.min(right, left + em * wordSpace * spaces);
        previousInk = false;
        continue;
      }
      case "literal":
        if (markPattern.test(item.text) && previousInk) {
          showMark(item.text, wordStart + (left - wordStart) / 2, baseline - em * .60);
          continue;
        }
        break;
    }

    const live = item.kind === "preview";
    const isInk = live || item.kind === "ink";
    if (!isInk && item.kind !== "literal") throw new Error("推理服务返回了不支持的书写单元。");
    context.font = font;
    const naturalWidth = item.kind === "ink" ? item.advance * em
      : context.measureText(item.text).width + (live ? .20 : .07) * em;
    if (!Number.isFinite(naturalWidth) || naturalWidth <= 0) throw new Error("推理服务返回了无效的书写宽度。");
    const advance = Math.min(naturalWidth, available);
    if (left > margin && left + advance > right + .01) nextLine();
    wordStart = left;
    if (isInk) {
      const scale = em * advance / naturalWidth;
      // Live points use the model's em coordinates until the final bounds are known.
      let pointScale = scale;
      if (live && item.fit !== "character") {
        const modelHeight = /\p{Script=Han}/u.test(item.text) ? .92 : .74;
        pointScale *= (item.fit === "han" ? .82 : .65) / modelHeight;
      }
      const origin = left + (live ? .10 * scale : 0);
      let firstContact = null;
      for (const stroke of item.strokes) {
        if (!stroke.length) continue;
        const points = stroke.map(([x, y]) => [origin + x * pointScale, baseline + y * pointScale]);
        travel(points[0]);
        const action = layStroke(points, time, scale);
        firstContact ??= action.contact;
        addDrawing(action);
        time = action.end;
        last = action.points.at(-1);
        extraPause = motion.lift;
      }
      if (firstContact !== null) addDraft(item.text, advance, firstContact, time);
      extraPause += motion.wordPause;
    } else {
      const decomposed = Array.from(item.text.normalize("NFD"));
      const latinMark = decomposed.length > 1 && /^\p{Script=Latin}$/u.test(decomposed[0]) &&
        markPattern.test(decomposed.slice(1).join(""));
      const label = latinMark ? decomposed[0] : item.text;
      travel([left + advance * .5, baseline - fontSize * .22]);
      addDrawing({ kind: "literal", text: label, x: left, y: baseline, start: time, end: time,
        bounds: [left, baseline - fontSize, left + advance, baseline] });
      if (latinMark) {
        showMark(decomposed.slice(1).join(""), left + advance * .5, baseline - fontSize * .6);
      }
      addDraft(item.text, advance, time, time);
      last = [left + advance, baseline];
      extraPause = motion.wordPause;
    }
    left += advance;
    previousInk = true;
  }

  if (previousInk) leaveSpace();
  if (offset.x || offset.y || offset.lineStart) move(offset);
  const pinned = items.filter((item) => item.kind === "pinned" && item.box);
  for (const item of pinned) {
    includePoint(bounds, item.box.left, item.box.top);
    includePoint(bounds, item.box.left + item.box.width, item.box.top + item.box.height);
  }
  const editor = { x: left, y: baseline, width: Math.max(1, right - left), fontSize: draftSize };
  const maxBaseline = Math.max(baseline, bounds[3]);
  return {
    actions, drafts, width, margin, right, firstRule, ruleGap, em, font, draftFont, draftSize, editor,
    frame,
    bounds: Number.isFinite(bounds[0]) ? bounds : null,
    height: Math.ceil(Math.max(viewportHeight, maxBaseline + Math.max(74, ruleGap * .72),
      frame ? frame.top + frame.height + 72
        : extentRows ? firstRule + extentRows * ruleGap + Math.max(74, ruleGap * .72) : 0)),
    duration: Math.max(time, draftEnd),
  };
}

export function fitCanvas(canvas, width, height) {
  const ratio = Math.min(window.devicePixelRatio || 1, 2, 15500 / height, 15500 / width,
    Math.sqrt(7200000 / (width * height)));
  canvas.width = Math.max(1, Math.round(width * ratio));
  canvas.height = Math.max(1, Math.round(height * ratio));
  canvas.style.height = height + "px";
  const context = canvas.getContext("2d");
  context.setTransform(canvas.width / width, 0, 0, canvas.height / height, 0, 0);
  return context;
}

export function strokeAt(action, time) {
  const { points, times, spans } = action;
  if (points.length === 1) return { point: points[0], index: 0, fraction: 0, span: 0, angle: 0 };
  const ratio = clamp((time - action.contact) / (action.end - action.contact), 0, 1);
  const target = action.elapsed * ratio;
  let lo = 1, hi = times.length - 1;
  while (lo < hi) {
    const middle = (lo + hi) >> 1;
    if (times[middle] < target) lo = middle + 1;
    else hi = middle;
  }
  const fraction = (target - times[lo - 1]) / (times[lo] - times[lo - 1] || 1);
  const a = points[lo - 1], b = points[lo];
  return { point: pointBetween(a, b, fraction), index: lo, fraction, span: mix(spans[lo - 1], spans[lo], fraction),
    angle: Math.atan2(b[1] - a[1], b[0] - a[0]) };
}

export function drawnBounds(action, time) {
  if (action.kind !== "ink" || time >= action.end) return action.bounds;
  const { point: [x, y], index } = strokeAt(action, time);
  const bounds = [x, y, x, y];
  for (let i = 0; i < index; i += 1) includePoint(bounds, ...action.points[i]);
  return bounds;
}

export function penAt(scene, time) {
  const actions = scene.actions;
  let lo = 0, hi = actions.length;
  while (lo < hi) {
    const middle = (lo + hi) >> 1;
    if (actions[middle].end < time) lo = middle + 1;
    else hi = middle;
  }
  const action = actions[lo];
  if (action?.kind === "ink") {
    if (time >= action.start) return { ...strokeAt(action, time), type: "ink" };
    return { point: action.points[0], angle: 0, lift: 0, type: "pause" };
  }
  if (action?.kind === "travel") {
    const t = clamp((time - action.start) / (action.end - action.start), 0, 1);
    const fraction = t * t * (3 - 2 * t);
    const [a, b] = [action.from, action.to];
    return { point: pointBetween(a, b, fraction), angle: Math.atan2(b[1] - a[1], b[0] - a[0]),
      lift: Math.sin(t * Math.PI), type: "travel" };
  }
  return { point: [action?.x ?? scene.editor.x, action?.y ?? scene.editor.y], angle: 0, type: "pause" };
}
