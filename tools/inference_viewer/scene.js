import { clamp } from "./settings.js";
import { drawnBounds, fitCanvas, strokeAt } from "./paper.js";

const FULL_CIRCLE = Math.PI * 2;
const mix = (a, b, t) => a + (b - a) * t;
const paperDefaults = {
  texture: 1.2, relief: .18, ruleColor: "#6d9c94", ruleWidth: .8,
  ruleStrength: .38, marginColor: "#bd7563", marginOffset: 11, marginStrength: .4,
};
const rules = { wobble: .19, wobbleScale: 58, widthVariation: .18, mottle: .18, seed: 28 };
const brush = {
  opacity: .94, cover: .32, touch: .6, attack: .18, release: .2, lift: .46, jitter: .12, pressure: .28,
  wicking: .20, spread: .3, blob: .12, edge: .12, grain: .15, grainDepth: .25, grainSoftness: .35, wet: .38, dry: 340,
};

function noise(seed) {
  let n = seed | 0;
  return () => {
    n = (Math.imul(n, 1664525) + 1013904223) | 0;
    return (n >>> 0) / 4294967296;
  };
}

function circle(ctx, x, y, radius) {
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, FULL_CIRCLE);
  ctx.fill();
}

function texturePattern(ctx, paper, zoom) {
  const canvas = document.createElement("canvas");
  const size = 128;
  canvas.width = canvas.height = size;
  const layer = canvas.getContext("2d");
  const random = noise(rules.seed);
  const tile = layer.createImageData(size, size);
  const strength = 21.26;
  for (let i = 0; i < tile.data.length; i += 4) {
    const shade = random() - .5;
    tile.data[i] = shade > 0 ? 255 : 32;
    tile.data[i + 1] = shade > 0 ? 255 : 30;
    tile.data[i + 2] = shade > 0 ? 250 : 20;
    tile.data[i + 3] = Math.round(Math.abs(shade) * strength);
  }
  layer.putImageData(tile, 0, 0);
  layer.lineWidth = .55;
  for (let i = 0; i < 350; i += 1) {
    const x = random() * size, y = random() * size;
    layer.strokeStyle = i % 2 ? "rgba(255,255,252,.5)" : "rgba(74,58,34,.34)";
    layer.globalAlpha = paper.relief * random();
    layer.beginPath();
    layer.moveTo(x, y);
    layer.lineTo(x + 1 + random() * 3, y - .3 + random());
    layer.stroke();
  }
  const pattern = ctx.createPattern(canvas, "repeat");
  if (pattern) pattern.setTransform(new DOMMatrix().scaleSelf(paper.texture * Math.max(.15, 1 / zoom)));
  return pattern;
}

function printRule(ctx, start, end, position, vertical, seed, paper) {
  const random = noise(seed);
  const wobble = (offset) => Math.sin(offset / rules.wobbleScale + seed) * rules.wobble;
  const step = 9;
  const drawPoint = (offset, across) => vertical ? [across, offset] : [offset, across];
  for (let offset = start; offset < end; offset += step) {
    const to = Math.min(offset + step + .25, end);
    const change = random() - .5;
    const alpha = random();
    const a = drawPoint(offset, position + wobble(offset));
    const b = drawPoint(to, position + wobble(to));
    ctx.lineWidth = paper.ruleWidth * (1 + change * rules.widthVariation);
    ctx.globalAlpha = paper.ruleStrength * (1 - alpha * rules.mottle);
    ctx.beginPath();
    ctx.moveTo(...a);
    ctx.lineTo(...b);
    ctx.stroke();
    if (random() < .0072) circle(ctx, ...a, ctx.lineWidth * (1 + random()));
    if (random() < .0336) {
      ctx.globalAlpha *= .4 + random() * .45;
      const point = drawPoint(offset + random() * step, position + wobble(offset) + (random() - .5) * 6);
      circle(ctx, ...point, .7 * (.35 + random()));
    }
  }
}

export function paintPaper(ctx, scene, options, view = { x: 0, y: 0, width: scene.width, height: scene.height }, zoom = 1) {
  const paper = { ...paperDefaults, ...options };
  const { x, y, width, height } = view;
  ctx.save();
  ctx.fillStyle = paper.color;
  ctx.fillRect(x, y, width, height);
  // Pure white stays pure white: no texture or lighting tint over it.
  const plainWhite = String(paper.color).toLowerCase() === "#ffffff";
  const pattern = plainWhite ? null : texturePattern(ctx, paper, zoom);
  if (pattern) {
    ctx.fillStyle = pattern;
    ctx.fillRect(x, y, width, height);
  }
  if (!plainWhite) {
  const lighting = ctx.createRadialGradient(x + width * .35, y + height * .2, 0,
    x + width * .45, y + height * .26, Math.max(width, height) * .9);
  lighting.addColorStop(0, "rgba(255,253,237,.07)");
  lighting.addColorStop(.58, "rgba(127,101,68,0)");
  lighting.addColorStop(1, "rgba(63,54,48,.1164)");
  ctx.fillStyle = lighting;
  ctx.fillRect(x, y, width, height);
  }

  const top = Math.max(0, y);
  const bottom = y + height;
  ctx.lineCap = "butt";
  ctx.strokeStyle = ctx.fillStyle = paper.ruleColor;
  if (paper.type !== "blank" && scene.frame && paper.type === "lined") {
    // Ruled paper under a form: rules follow the template rows.
    scene.frame.rowTops.forEach((rowTop, index) => {
      const yy = scene.frame.top + rowTop + scene.frame.rowHeights[index];
      if (yy >= top && yy < bottom) {
        printRule(ctx, scene.frame.left, scene.frame.left + scene.frame.width,
          yy, false, rules.seed + index, paper);
      }
    });
  } else if (paper.type !== "blank") {
    const firstIndex = Math.floor((top - scene.firstRule) / scene.ruleGap);
    const first = scene.firstRule + firstIndex * scene.ruleGap;
    const pitch = paper.type === "lined" ? scene.ruleGap : scene.ruleGap / 2;
    let index = firstIndex * (paper.type === "lined" ? 1 : 2);
    for (let yy = first; yy < bottom; yy += pitch, index += 1) {
      if (yy < top) continue;
      if (paper.type === "dot") {
        ctx.globalAlpha = paper.ruleStrength;
        for (let xx = scene.margin + Math.floor((x - scene.margin) / pitch) * pitch; xx < x + width; xx += pitch) {
          circle(ctx, xx, yy, paper.ruleWidth);
        }
      } else {
        printRule(ctx, x, x + width, yy, false, rules.seed + index, paper);
      }
    }
    if (paper.type === "grid") {
      const firstColumn = Math.floor((x - scene.margin) / pitch);
      let index = firstColumn;
      for (let xx = scene.margin + firstColumn * pitch; xx < x + width; xx += pitch, index += 1) {
        if (xx >= x) printRule(ctx, top, bottom, xx, true, rules.seed - index, paper);
      }
    }
  }
  if (paper.type !== "blank" && !scene.frame) {
    const xx = Math.max(1, scene.margin - paper.marginOffset);
    ctx.strokeStyle = paper.marginColor;
    ctx.globalAlpha = paper.marginStrength;
    ctx.lineWidth = paper.ruleWidth + .15;
    ctx.beginPath();
    ctx.moveTo(xx, y);
    ctx.lineTo(xx, bottom);
    ctx.stroke();
  }
  ctx.restore();
}

function inkWidth(action, spans, ink, i) {
  const t = action.length ? spans / action.length : .5;
  const attack = mix(ink.touch, 1, clamp(t / ink.attack, 0, 1));
  const release = mix(ink.lift, 1, clamp((1 - t) / ink.release, 0, 1));
  const pressure = Math.min(attack, release) + Math.sin(i * 2.781 + action.start * .01) * ink.jitter;
  return ink.width * Math.sqrt(action.em / 59) * Math.max(.12, mix(1, pressure, ink.pressure));
}

function inkOutline(action, current, ink) {
  const path = new Path2D();
  const [x, y] = action.points[0];
  const initialRadius = inkWidth(action, 0, ink, 0) / 2;
  if (!current.index || current.span < .02) {
    path.arc(x, y, initialRadius, 0, FULL_CIRCLE);
    return path;
  }

  const top = [], bottom = [];
  for (let i = 0; i <= current.index; i += 1) {
    const point = i < current.index ? action.points[i] : current.point;
    const span = i < current.index ? action.spans[i] : current.span;
    const previous = action.points[Math.max(0, i - 1)];
    const following = i < current.index ? action.points[i + 1] : current.point;
    const angle = Math.atan2(following[1] - previous[1], following[0] - previous[0]);
    const radius = inkWidth(action, span, ink, i) / 2;
    const dx = Math.sin(angle) * radius, dy = -Math.cos(angle) * radius;
    top.push([point[0] + dx, point[1] + dy]);
    bottom.push([point[0] - dx, point[1] - dy]);
  }
  path.moveTo(...top[0]);
  for (let i = 1; i < top.length; i += 1) path.lineTo(...top[i]);
  for (let i = bottom.length - 1; i >= 0; i -= 1) path.lineTo(...bottom[i]);
  path.closePath();
  const endRadius = inkWidth(action, current.span, ink, current.index) / 2;
  path.moveTo(x + initialRadius, y);
  path.arc(x, y, initialRadius, 0, FULL_CIRCLE);
  path.moveTo(current.point[0] + endRadius, current.point[1]);
  path.arc(...current.point, endRadius, 0, FULL_CIRCLE);
  return path;
}

function paintInk(ctx, action, time, ink, paperColor) {
  if (time < action.contact) return;
  const current = strokeAt(action, time);
  const path = inkOutline(action, current, ink);
  const age = Math.max(0, time - action.end);
  const wet = time <= action.end ? 1 : Math.max(0, 1 - age / ink.dry);
  const dry = Number.isFinite(time) ? 1 - wet : 1;
  ctx.save();
  ctx.fillStyle = ctx.strokeStyle = ink.color;
  ctx.lineJoin = "round";
  ctx.globalAlpha = ink.opacity * ink.wicking * .24;
  ctx.lineWidth = .2 + ink.spread * (.7 + dry * .5);
  ctx.stroke(path);
  ctx.globalAlpha = ink.opacity * (.69 + .29 * ink.cover);
  ctx.fill(path);
  ctx.globalAlpha = ink.opacity * (.15 * ink.edge + .23 * ink.wet * wet);
  ctx.lineWidth = .4 + ink.edge * .8;
  ctx.stroke(path);
  ctx.globalAlpha = ink.opacity * ink.blob * .3;
  circle(ctx, ...action.points[0], inkWidth(action, 0, ink, 0) * (.5 + ink.blob * .35));
  if (current.index > 0) {
    const rand = noise(Math.round(action.start) ^ rules.seed);
    const pitch = Math.max(1, Math.floor(5 - ink.grain * 4));
    ctx.clip(path);
    ctx.fillStyle = paperColor;
    ctx.globalAlpha = ink.grain * ink.grainDepth * .8;
    for (let i = 1; i <= current.index; i += pitch) {
      const p = action.points[i];
      const a = action.points[i - 1];
      const t = rand();
      circle(ctx, mix(a[0], p[0], t) + (rand() - .5) * ink.width, mix(a[1], p[1], t) + (rand() - .5) * ink.width,
        .17 + rand() * (.4 + ink.grainSoftness * .7));
    }
  }
  ctx.restore();
}

function paintAction(ctx, scene, action, time, ink, paperColor) {
  if (action.kind === "ink") {
    paintInk(ctx, action, time, ink, paperColor);
  } else if (action.kind === "literal" || action.kind === "mark") {
    ctx.save();
    ctx.font = action.font || scene.font;
    ctx.textBaseline = "alphabetic";
    ctx.fillStyle = ink.color;
    ctx.globalAlpha = ink.opacity;
    if (action.kind === "mark") ctx.textAlign = "center";
    ctx.fillText(action.text, action.x, action.y);
    ctx.restore();
  }
}

function paintDrafts(ctx, scene, time, { top, height, color }) {
  const minY = top - scene.ruleGap;
  const maxY = top + height + scene.ruleGap;
  ctx.save();
  ctx.font = scene.draftFont;
  ctx.textBaseline = "alphabetic";
  ctx.fillStyle = color;
  for (const draft of scene.drafts) {
    if (!draft.width || time >= draft.finish || draft.y < minY || draft.y > maxY) continue;
    if (time <= draft.start) {
      ctx.globalAlpha = .43;
      ctx.fillText(draft.text, draft.x, draft.y, draft.width);
      continue;
    }
    const progress = (time - draft.start) / (draft.finish - draft.start);
    const last = draft.letters.length - 1;
    ctx.save();
    ctx.translate(draft.x, draft.y);
    ctx.scale(draft.scale, 1);
    for (const [i, letter] of draft.letters.entries()) {
      const along = last ? i / last : .5;
      const delay = last ? along * .26 : 0;
      const phase = clamp((progress - delay) / (1 - delay), 0, 1);
      const drift = 1 - (1 - phase) ** 3;
      ctx.globalAlpha = .43 * (1 - phase) ** 1.4;
      ctx.fillText(letter.text, letter.x + drift * scene.draftSize * (.12 + (along - .5) * .48),
        -drift * scene.draftSize * (.47 + (i % 3) * .11));
    }
    ctx.restore();
  }
  ctx.restore();
}

export function createInkLayer(canvas) {
  const ctx = canvas.getContext("2d");
  const cached = document.createElement("canvas");
  const dry = cached.getContext("2d");
  let scene, index = 0, limit = -Infinity;

  function reset() {
    dry.clearRect(0, 0, scene.width, scene.height);
    index = 0;
    limit = -Infinity;
  }

  return {
    configure(next) {
      scene = next;
      if (cached.width !== canvas.width || cached.height !== canvas.height) {
        cached.width = canvas.width;
        cached.height = canvas.height;
      }
      dry.setTransform(cached.width / scene.width, 0, 0, cached.height / scene.height, 0, 0);
      ctx.imageSmoothingQuality = "high";
      reset();
    },
    reset,
    draw(time, settings, settled, draft) {
      const ink = { ...brush, ...settings.ink };
      const paperColor = settings.paper.color;
      const cutoff = settled ? Infinity : time - ink.dry;
      if (cutoff < limit) reset();
      while (index < scene.actions.length && scene.actions[index].end <= cutoff) {
        paintAction(dry, scene, scene.actions[index], Infinity, ink, paperColor);
        index += 1;
      }
      limit = cutoff;
      ctx.clearRect(0, 0, scene.width, scene.height);
      if (draft && !settled) paintDrafts(ctx, scene, time, draft);
      ctx.drawImage(cached, 0, 0, scene.width, scene.height);
      for (let i = index; i < scene.actions.length; i += 1) {
        const action = scene.actions[i];
        if (action.start > time) break;
        paintAction(ctx, scene, action, time, ink, paperColor);
      }
    },
  };
}

const pencilRadius = 10.8;
const pencilLength = 300;
const focalDistance = 765;
const restLift = 27;
const pencilSections = [
  { distance: 9, radius: 2.4, colors: null },
  { distance: 42, radius: pencilRadius, colors: ["#d6c6ad", "#e6d7bf", "#f2e7d5"] },
  { distance: pencilLength - 6, radius: pencilRadius, colors: ["#9cb1a0", "#c2d4c5", "#e3ece1"] },
  { distance: pencilLength, radius: 9.4, colors: ["#879d8d", "#aebfb1", "#c9d8cb"] },
];

const pencilScale = (sheetWidth) => clamp(sheetWidth / 560, .58, 1);
const perspectiveScale = (depth) => focalDistance / (focalDistance - depth);

function pencilPlacement(pose, sheetWidth, viewTop, viewHeight) {
  const [x, y] = pose.point;
  const resting = pose.type === "rest";
  const raised = resting ? 1 : (pose.lift ?? 0);
  const tilt = clamp(Math.atan2(viewTop + viewHeight * .86 - y, sheetWidth * 1.14 - x), .15, .38);
  const angle = (resting ? tilt * .76 : tilt) + Math.sin(pose.angle) * .012;
  const pitch = .89 + .16 * raised;
  const lift = resting ? restLift : 24 * raised;
  const depth = lift + pencilLength * Math.sin(pitch);
  const span = pencilLength * Math.cos(pitch) * perspectiveScale(depth);
  return { angle, pitch, lift, span, scale: pencilScale(sheetWidth) };
}

export function parkedPencil(scene, time, viewTop, viewHeight) {
  const scale = pencilScale(scene.width);
  const ink = [];
  let baseline = scene.editor.y;
  let lineEnd = scene.editor.x;
  for (const action of scene.actions) {
    if (action.start > time) break;
    if (!action.bounds) continue;
    const bounds = drawnBounds(action, time);
    lineEnd = ink.length && action.baseline === baseline ? Math.max(lineEnd, bounds[2]) : bounds[2];
    baseline = action.baseline;
    ink.push(bounds);
  }
  if (!ink.length) {
    const first = scene.actions.find((action) => action.bounds);
    if (first) {
      baseline = first.baseline;
      lineEnd = first.bounds[0];
    }
  }

  const right = scene.width - 65 * scale;
  const top = viewTop + 16;
  const bottom = viewTop + viewHeight - 48 * scale;
  const inset = scene.em * .18;
  const beside = lineEnd + Math.round(scene.em * .48);
  const candidates = [
    [beside, baseline + scene.em * .40 + restLift * scale],
    [Math.min(beside, right), baseline + scene.em * .78 + restLift * scale],
  ];
  for (const point of candidates) {
    const [x, y] = point;
    if (x > right || y < top || y > bottom) continue;
    const pose = { point, angle: 0, type: "rest" };
    const { angle, pitch, lift, span } = pencilPlacement(pose, scene.width, viewTop, viewHeight);
    const slope = Math.tan(angle);
    const radius = pencilRadius * perspectiveScale(lift + pencilLength * Math.sin(pitch) + pencilRadius) * scale;
    const end = span * scale * Math.cos(angle) + radius;
    const tipY = y - lift * scale;
    const overlaps = ink.some(([inkLeft, inkTop, inkRight, inkBottom]) => {
      const from = Math.max(0, inkLeft - inset - x);
      const to = Math.min(end, inkRight + inset - x);
      if (to <= from) return false;
      return inkBottom + inset > tipY + from * slope - radius &&
        inkTop - inset < tipY + to * slope + radius;
    });
    if (!overlaps) return pose;
  }
  return null;
}

function projectRing(distance, radius, lift, pitch) {
  return Array.from({ length: 6 }, (_, side) => {
    const angle = side * Math.PI / 3 + .15;
    const heightOnRing = Math.sin(angle) * radius;
    const depth = lift + distance * Math.sin(pitch) + heightOnRing * Math.cos(pitch);
    const scale = perspectiveScale(depth);
    return [(distance * Math.cos(pitch) - heightOnRing * Math.sin(pitch)) * scale,
      Math.cos(angle) * radius * scale];
  });
}

function fillFace(ctx, points, color) {
  ctx.beginPath();
  ctx.moveTo(...points[0]);
  for (let i = 1; i < points.length; i += 1) ctx.lineTo(...points[i]);
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
  ctx.stroke();
}

function paintPencil(ctx, lift, pitch, graphite) {
  ctx.lineJoin = "round";
  ctx.lineWidth = 1.05;
  ctx.strokeStyle = "#43574e";
  let from = projectRing(0, 0, lift, pitch);
  for (const section of pencilSections) {
    const to = projectRing(section.distance, section.radius, lift, pitch);
    for (let i = 0; i < from.length; i += 1) {
      const next = (i + 1) % from.length;
      const face = [from[i], to[i], to[next], from[next]];
      // Screen-space winding separates the visible facets from the back faces.
      const area = face.reduce((sum, [x, y], j) => {
        const [nextX, nextY] = face[(j + 1) % face.length];
        return sum + x * nextY - nextX * y;
      }, 0);
      if (area < 0) fillFace(ctx, face, section.colors?.[Math.min(i, 2)] ?? graphite);
    }
    from = to;
  }
  fillFace(ctx, from, "#9db1a1");
}

function paintPencilShadow(ctx, angle, pitch, lift, span) {
  const tailX = span * .81;
  const tailY = pencilLength * Math.sin(pitch) * .29;
  const softness = 11 + lift * .14;
  ctx.save();
  ctx.rotate(angle);
  ctx.translate(lift * .14, 2 + lift * .32);
  const shade = ctx.createLinearGradient(0, 0, tailX, tailY);
  shade.addColorStop(0, "rgba(64,54,38,.25)");
  shade.addColorStop(.42, "rgba(64,54,38,.16)");
  shade.addColorStop(1, "rgba(64,54,38,.05)");
  ctx.fillStyle = shade;
  ctx.filter = "blur(" + (3 + lift * .10) + "px)";
  ctx.beginPath();
  ctx.moveTo(0, -1);
  ctx.quadraticCurveTo(tailX * .52, tailY * .23, tailX, tailY - softness);
  ctx.quadraticCurveTo(tailX + softness * .6, tailY, tailX * .96, tailY + softness);
  ctx.quadraticCurveTo(tailX * .46, tailY * .68, 0, 3);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

export function createPencil(canvas) {
  const ctx = canvas.getContext("2d");
  const origin = [18, 48];
  const parent = canvas.parentElement;
  const width = 344, height = 248;
  canvas.style.width = width + "px";
  let fittedRatio = 0;

  return function drawPencil(pose, sheetWidth, graphite, viewTop, viewHeight) {
    parent.hidden = !pose;
    if (!pose) return;
    const pixelRatio = window.devicePixelRatio || 1;
    if (pixelRatio !== fittedRatio) {
      fittedRatio = pixelRatio;
      fitCanvas(canvas, width, height);
    }
    const [x, y] = pose.point;
    const { angle, pitch, lift, span, scale } = pencilPlacement(pose, sheetWidth, viewTop, viewHeight);
    parent.style.transform = "translate3d(" + (x - origin[0]) + "px," + (y - origin[1]) + "px,0)";
    ctx.clearRect(0, 0, width, height);
    ctx.save();
    ctx.translate(...origin);
    ctx.scale(scale, scale);

    paintPencilShadow(ctx, angle, pitch, lift, span);
    ctx.translate(0, -lift);
    ctx.rotate(angle);
    paintPencil(ctx, lift, pitch, graphite);
    ctx.restore();
  };
}

function paintTemplateCells(ctx, scene, ink) {
  if (!scene.templateCells?.length) return;
  ctx.save();
  ctx.fillStyle = ink.color;
  ctx.globalAlpha = .88;
  ctx.textBaseline = "alphabetic";
  for (const cell of scene.templateCells) {
    if (cell.border) {
      ctx.save();
      ctx.globalAlpha = .9;
      ctx.strokeStyle = ink.color;
      ctx.lineWidth = cell.borderWidth ?? 1.5;
      const right = cell.left + cell.width, bottom = cell.top + cell.height;
      ctx.beginPath();
      if (cell.border.includes("t")) { ctx.moveTo(cell.left, cell.top); ctx.lineTo(right, cell.top); }
      if (cell.border.includes("l")) { ctx.moveTo(cell.left, cell.top); ctx.lineTo(cell.left, bottom); }
      if (cell.border.includes("r")) { ctx.moveTo(right, cell.top); ctx.lineTo(right, bottom); }
      if (cell.border.includes("b")) { ctx.moveTo(cell.left, bottom); ctx.lineTo(right, bottom); }
      ctx.stroke();
      ctx.restore();
    }
    if (!cell.text) continue;
    const family = cell.fontFamily
      ? '"' + cell.fontFamily + '", "Songti SC", "STSong", SimSun, serif'
      : scene.font.split("px ").slice(1).join("px ");
    ctx.font = (cell.weight ?? 400) + " " + cell.fontSize + "px " + family;
    ctx.textAlign = cell.align ?? "left";
    const pad = cell.pad ?? 4;
    const textX = cell.align === "center" ? cell.left + cell.width / 2
      : cell.align === "right" ? cell.left + cell.width - pad : cell.left + pad;
    const textY = cell.valign === "top" ? cell.top + cell.fontSize * .98
      : cell.valign === "bottom" ? cell.top + cell.height - cell.fontSize * .22
      : cell.top + cell.height / 2 + cell.fontSize * .35;
    // Wrap long printed text (checklists) inside the cell instead of
    // squeezing it onto one line.
    const maxWidth = Math.max(1, cell.width - pad * 2);
    if (ctx.measureText(cell.text).width <= maxWidth) {
      ctx.fillText(cell.text, textX, textY, maxWidth);
    } else {
      ctx.textAlign = "left";
      let line = "", lineY = cell.top + cell.fontSize * .98;
      for (const ch of cell.text) {
        if (line && ctx.measureText(line + ch).width > maxWidth) {
          ctx.fillText(line, cell.left + pad, lineY);
          line = ch === " " ? "" : ch;
          lineY += cell.fontSize * 1.25;
          if (lineY > cell.top + cell.height) break;
        } else line += ch;
      }
      if (line && lineY <= cell.top + cell.height) ctx.fillText(line, cell.left + pad, lineY);
    }
  }
  ctx.textAlign = "left";
  ctx.restore();
}

const TWIPS_PER_MM = 1440 / 25.4;

// Render one printable page at print resolution. With a Word template
// the frame maps onto the template's real page geometry (margins and
// content width in twips), so ink lands where the printed form expects
// it; offsetMm/scalePct are the user's printer calibration. inkOnly
// skips the template itself for overprinting on pre-printed forms.
export function makePrintCanvas(scene, settings, options = {}) {
  const dpi = options.dpi ?? 300;
  const page = scene.templatePage;
  const landscape = page ? page.width > page.height
    : scene.frame ? scene.frame.orientation === "landscape"
    : (scene.exportBounds?.[2] - scene.exportBounds?.[0]) > (scene.exportBounds?.[3] - scene.exportBounds?.[1]);
  const paperMm = options.paperMm ?? (page
    ? [page.width / TWIPS_PER_MM, page.height / TWIPS_PER_MM]
    : landscape ? [297, 210] : [210, 297]);
  const pxPerMm = dpi / 25.4;
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(paperMm[0] * pxPerMm);
  canvas.height = Math.round(paperMm[1] * pxPerMm);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  let scale, originX, originY;
  if (scene.frame && page && scene.templateContentWidth) {
    const contentXMm = (page.marginLeft ?? 567) / TWIPS_PER_MM;
    const contentYMm = (page.marginTop ?? 567) / TWIPS_PER_MM;
    const contentWMm = scene.templateContentWidth / TWIPS_PER_MM;
    scale = contentWMm * pxPerMm / scene.frame.width;
    originX = contentXMm * pxPerMm - scene.frame.left * scale;
    originY = contentYMm * pxPerMm - scene.frame.top * scale;
  } else {
    const [x0, y0, x1, y1] = scene.exportBounds || scene.bounds;
    const marginMm = 10;
    scale = Math.min((paperMm[0] - marginMm * 2) * pxPerMm / Math.max(1, x1 - x0),
      (paperMm[1] - marginMm * 2) * pxPerMm / Math.max(1, y1 - y0));
    originX = (canvas.width - (x1 + x0) * scale) / 2;
    originY = (canvas.height - (y1 + y0) * scale) / 2;
  }
  const userScale = (options.scalePct ?? 100) / 100;
  ctx.translate(canvas.width / 2 + (options.offsetXMm ?? 0) * pxPerMm,
    canvas.height / 2 + (options.offsetYMm ?? 0) * pxPerMm);
  ctx.scale(userScale, userScale);
  ctx.translate(-canvas.width / 2, -canvas.height / 2);
  ctx.translate(originX, originY);
  ctx.scale(scale, scale);

  const ink = { ...brush, ...settings.ink };
  if (!options.inkOnly) paintTemplateCells(ctx, scene, ink);
  for (const action of scene.actions) paintAction(ctx, scene, action, Infinity, ink, "#ffffff");
  return { canvas, paperMm };
}

export function makePng(scene, settings) {
  const [x0, y0, x1, y1] = scene.exportBounds || scene.bounds;
  const spanX = Math.max(x1 - x0, scene.em * .62);
  const spanY = Math.max(y1 - y0, scene.em);
  // The export follows the content's own orientation: a landscape
  // form exports landscape, not letterboxed into a fixed frame.
  const padding = 72;
  const fit = Math.min(1600 / (spanX + padding * 2), 1600 / (spanY + padding * 2), 2);
  const width = Math.round((spanX + padding * 2) * fit);
  const height = Math.round((spanY + padding * 2) * fit);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  const scale = fit;
  const x = (width - (x1 + x0) * scale) * .5;
  const y = (height - (y1 + y0) * scale) * .5;
  ctx.translate(x, y);
  ctx.scale(scale, scale);
  paintPaper(ctx, scene, settings.paper, { x: -x / scale, y: -y / scale, width: width / scale, height: height / scale }, scale);
  const ink = { ...brush, ...settings.ink };
  paintTemplateCells(ctx, scene, ink);
  for (const action of scene.actions) paintAction(ctx, scene, action, Infinity, ink, settings.paper.color);
  return canvas;
}
