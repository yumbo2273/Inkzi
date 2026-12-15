// Word (.docx) template import: read word/document.xml out of the zip,
// turn its tables into template rows, and turn empty cells into input
// regions labelled by the printed cell beside them. No dependencies:
// zip entries are inflated with DecompressionStream, XML is scanned
// directly (tables and paragraphs only, which is all a form needs).

const decoder = new TextDecoder();

async function unzipEntry(buffer, wanted) {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  // End of central directory record sits in the last 64 KB.
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65558); i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("这个文件不是有效的 Word 文档。");
  const count = view.getUint16(eocd + 10, true);
  let offset = view.getUint32(eocd + 16, true);
  for (let n = 0; n < count; n += 1) {
    if (view.getUint32(offset, true) !== 0x02014b50) break;
    const method = view.getUint16(offset + 10, true);
    const size = view.getUint32(offset + 20, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const localOffset = view.getUint32(offset + 42, true);
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
    if (name === wanted) {
      const localName = view.getUint16(localOffset + 26, true);
      const localExtra = view.getUint16(localOffset + 28, true);
      const start = localOffset + 30 + localName + localExtra;
      const data = bytes.subarray(start, start + size);
      if (method === 0) return data;
      if (method !== 8) throw new Error("Word 文档的压缩方式不受支持。");
      const stream = new Blob([data]).stream()
        .pipeThrough(new DecompressionStream("deflate-raw"));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  throw new Error("Word 文档里没有正文内容。");
}

const decodeEntities = (text) => text
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
  .replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
  .replace(/&amp;/g, "&");

const attr = (tag, name) => {
  const match = tag.match(new RegExp(`w:${name}="([^"]*)"`));
  return match ? match[1] : null;
};

// Split a tag's children: every <w:name>...</w:name> block, non-nested.
function blocks(xml, name) {
  const pattern = new RegExp(`<w:${name}(?:\\s[^>]*)?>([\\s\\S]*?)</w:${name}>`, "g");
  return [...xml.matchAll(pattern)].map((match) => match[1]);
}

function cellText(cellXml) {
  return blocks(cellXml, "t").map(decodeEntities).join("").trim();
}

function parseCell(cellXml) {
  const props = blocks(cellXml, "tcPr")[0] ?? "";
  const widthTag = props.match(/<w:tcW[^>]*>/)?.[0] ?? "";
  const spanTag = props.match(/<w:gridSpan[^>]*>/)?.[0] ?? "";
  const bordersXml = blocks(props, "tcBorders")[0] ?? "";
  let border = "";
  let borderWidth = 0;
  for (const [side, letter] of [["top", "t"], ["left", "l"], ["right", "r"], ["bottom", "b"]]) {
    const tag = bordersXml.match(new RegExp(`<w:${side}[^>]*>`))?.[0];
    const val = tag ? attr(tag, "val") : null;
    if (val && val !== "nil" && val !== "none") {
      border += letter;
      // w:sz is in eighths of a point.
      borderWidth = Math.max(borderWidth, (Number(attr(tag, "sz")) || 4) / 8);
    }
  }
  const sizeTag = cellXml.match(/<w:sz[^>]*>/)?.[0] ?? "";
  const alignTag = cellXml.match(/<w:jc[^>]*>/)?.[0] ?? "";
  const align = alignTag ? attr(alignTag, "val") : null;
  const valignTag = props.match(/<w:vAlign[^>]*>/)?.[0] ?? "";
  const valign = attr(valignTag, "val");
  const fontsTag = cellXml.match(/<w:rFonts[^>]*>/)?.[0] ?? "";
  const fontPt = (Number(attr(sizeTag, "val")) || 24) / 2;
  return {
    text: cellText(cellXml),
    width: Number(attr(widthTag, "w")) || 0,
    span: Number(attr(spanTag, "val")) || 1,
    border,
    borderWidth,
    align: align === "center" || align === "right" ? align : "left",
    valign: valign === "center" || valign === "bottom" ? valign : "top",
    fontPt,
    fontFamily: attr(fontsTag, "eastAsia") || attr(fontsTag, "ascii") || "",
    fontScale: Math.max(.5, Math.min(3, fontPt / 12)),
    weight: /<w:b(?:\s[^>]*)?\/>/.test(cellXml) ? 700 : 400,
  };
}

function parsePage(xml) {
  const section = blocks(xml, "sectPr").at(-1) ?? "";
  const sizeTag = section.match(/<w:pgSz[^>]*>/)?.[0] ?? "";
  const marginTag = section.match(/<w:pgMar[^>]*>/)?.[0] ?? "";
  const width = Number(attr(sizeTag, "w")) || 0;
  const height = Number(attr(sizeTag, "h")) || 0;
  if (!width || !height) return null;
  return {
    width,
    height,
    orientation: attr(sizeTag, "orient") === "landscape" || width > height
      ? "landscape" : "portrait",
    marginTop: Number(attr(marginTag, "top")) || 0,
    marginRight: Number(attr(marginTag, "right")) || 0,
    marginBottom: Number(attr(marginTag, "bottom")) || 0,
    marginLeft: Number(attr(marginTag, "left")) || 0,
  };
}

// Body children in order: tables become form rows, stray paragraphs
// become single-cell rows.
function bodyBlocks(xml) {
  const body = blocks(xml, "body")[0] ?? xml;
  const found = [];
  let index = 0;
  while (index < body.length) {
    const tableAt = body.indexOf("<w:tbl>", index);
    const paraMatch = body.slice(index).search(/<w:p(?:\s[^>]*)?>/);
    const nextPara = paraMatch === -1 ? -1 : index + paraMatch;
    if (tableAt === -1 && nextPara === -1) break;
    if (tableAt !== -1 && (nextPara === -1 || tableAt < nextPara)) {
      const end = body.indexOf("</w:tbl>", tableAt);
      if (end === -1) break;
      const tableXml = body.slice(tableAt + 7, end);
      const props = blocks(tableXml, "tblPr")[0] ?? "";
      const widthTag = props.match(/<w:tblW[^>]*>/)?.[0] ?? "";
      const gridWidth = [...tableXml.matchAll(/<w:gridCol[^>]*>/g)]
        .reduce((sum, match) => sum + (Number(attr(match[0], "w")) || 0), 0);
      found.push({
        kind: "table",
        xml: tableXml,
        width: Number(attr(widthTag, "w")) || gridWidth,
      });
      index = end + 8;
    } else {
      const end = body.indexOf("</w:p>", nextPara);
      if (end === -1) break;
      const text = cellText(body.slice(nextPara, end));
      if (text) found.push({ kind: "paragraph", text });
      index = end + 6;
    }
  }
  return found;
}

export async function parseDocx(buffer, filename = "") {
  const xml = decoder.decode(await unzipEntry(buffer, "word/document.xml"));
  const page = parsePage(xml);
  const rawRows = [];
  let contentWidth = 0;
  for (const block of bodyBlocks(xml)) {
    if (block.kind === "paragraph") {
      rawRows.push({ height: 560, cells: [{ text: block.text, width: 1, span: 1, border: "", borderWidth: 0, align: "left", valign: "center", fontPt: 12, fontFamily: "", fontScale: 1, weight: 400 }] });
      continue;
    }
    contentWidth = Math.max(contentWidth, block.width || 0);
    for (const rowXml of blocks(block.xml, "tr")) {
      const heightTag = rowXml.match(/<w:trHeight[^>]*>/)?.[0] ?? "";
      const cells = blocks(rowXml, "tc").map(parseCell);
      contentWidth = Math.max(contentWidth,
        cells.reduce((sum, cell) => sum + cell.width, 0));
      rawRows.push({
        height: Number(attr(heightTag, "val")) || 560,
        cells,
      });
    }
  }
  if (!rawRows.length) throw new Error("Word 文档里没有可用的表格或文字。");

  // One template row per printed row; a tall cell spans several rows
  // so handwriting gets room to wrap.
  const heights = rawRows.map((row) => row.height).filter((h) => h >= 300 && h <= 1200)
    .sort((a, b) => a - b);
  const base = heights[Math.floor(heights.length / 2)] || 560;
  const rows = [];
  const regions = [];
  let previousLabel = "";
  for (const raw of rawRows) {
    const span = Math.max(1, Math.min(20, Math.round(raw.height / base)));
    const total = raw.cells.reduce((sum, cell) => sum + cell.width, 0) || 1;
    let x = 0;
    const placed = raw.cells.map((cell) => {
      const placedCell = { ...cell, x: x / total, width: cell.width / total };
      x += cell.width;
      return placedCell;
    });
    const firstRow = rows.length + 1;
    for (let sub = 0; sub < span; sub += 1) {
      rows.push({
        // Keep the Word row height (twips) on every sub-row, so the
        // page can be laid out at the template's own proportions
        // instead of one fixed line height for every row.
        height: raw.height / span,
        cells: placed.map((cell) => ({
          text: sub === 0 ? cell.text : "",
          x: cell.x,
          width: cell.width,
          border: cell.border
            .replace(sub > 0 && cell.border.includes("t") ? "t" : "", "")
            .replace(sub < span - 1 && cell.border.includes("b") ? "b" : "", ""),
          borderWidth: cell.borderWidth,
          align: cell.align,
          valign: cell.valign,
          fontPt: cell.fontPt,
          fontFamily: cell.fontFamily,
          fontScale: cell.fontScale,
          weight: cell.weight,
        })),
      });
    }
    // Empty cells are fill-in fields. Label from the printed cell on
    // the left, the cell on the right for the title blank, or the
    // label row above a tall box.
    placed.forEach((cell, index) => {
      if (cell.text) {
        if (span > 1) {
          // A tall cell whose text ends with a colon prompt (checklist
          // plus writing area in one cell): the lower part is fill-in.
          if (span >= 6 && cell.text.trim().length > 60 && /[:：]$/.test(cell.text.trim())) {
            const used = Math.max(1, Math.round(span * .45));
            regions.push({
              id: "r" + (regions.length + 1),
              label: cell.text.trim().replace(/[:：]$/, "").split(/[◆。；;]/).pop().trim(),
              x: cell.x,
              row: firstRow + used,
              width: cell.width,
              rows: span - used,
            });
          }
          return;
        }
        // Many printed forms hide fill-ins inside the text itself:
        // "客户名称：      身份证号码：      ". Each run of spaces or
        // underscores after a label becomes a region positioned by
        // its share of the cell's text width.
        const unit = (ch) => /[\u1100-\u9fff\uff00-\uff60]/.test(ch) ? 1 : .52;
        const totalUnits = [...cell.text].reduce((sum, ch) => sum + unit(ch), 0) || 1;
        let cursor = 0, labelStart = 0;
        const chars = [...cell.text];
        for (let i = 0; i < chars.length; i += 1) {
          if (!/[\s_]/.test(chars[i])) { cursor += unit(chars[i]); continue; }
          let j = i;
          while (j < chars.length && /[\s_]/.test(chars[j])) j += 1;
          const blankUnits = chars.slice(i, j).reduce((sum, ch) => sum + unit(ch), 0);
          const rawLabel = chars.slice(labelStart, i).join("").trim();
          const label = rawLabel.replace(/[:：]$/, "");
          if (blankUnits >= 2.2 && /[:：]$/.test(rawLabel) && label.length <= 12) {
            regions.push({
              id: "r" + (regions.length + 1),
              label,
              x: cell.x + cell.width * cursor / totalUnits,
              row: firstRow,
              width: cell.width * blankUnits / totalUnits,
              rows: span,
            });
          }
          cursor += blankUnits;
          if (blankUnits >= 2.2) labelStart = j;
          i = j - 1;
        }
        const tail = chars.slice(labelStart).join("").trim();
        if (/[:：]$/.test(tail) && tail.length <= 13 && chars.slice(0, labelStart).join("").trim()) {
          const x = cell.x + cell.width * Math.min(cursor / totalUnits, .82);
          regions.push({
            id: "r" + (regions.length + 1),
            label: tail.replace(/[:：]$/, ""),
            x,
            row: firstRow,
            width: Math.min(cell.x + cell.width - x, cell.width * .3),
            rows: span,
          });
        }
        return;
      }
      const left = placed[index - 1]?.text;
      const right = placed[index + 1]?.text;
      // Unbordered blanks are layout spacers, except the title blank
      // before the department character and tall writing areas,
      // which are fill-ins.
      if (!cell.border && right !== "科" && span < 3) return;
      let label = "";
      if (right === "科") label = "科室";
      else if (left) label = left.replace(/[:：]$/, "");
      else if (previousLabel.endsWith("：") || previousLabel.endsWith(":")) {
        label = previousLabel.replace(/[:：]$/, "").split(/[◆。；;]/).pop().trim();
      }
      if (!label) return;
      regions.push({
        id: "r" + (regions.length + 1),
        label,
        x: cell.x,
        row: firstRow,
        width: cell.width,
        rows: span,
      });
    });
    const texts = placed.map((cell) => cell.text).filter(Boolean);
    if (texts.length) previousLabel = texts[texts.length - 1];
  }
  return {
    template: {
      rows,
      delimiter: null,
      filename,
      page,
      // Table width in twips: with the row heights this fixes the
      // form's aspect ratio and orientation on screen.
      contentWidth: contentWidth || null,
    },
    regions,
    paper: { type: "blank", color: "#ffffff" },
  };
}
