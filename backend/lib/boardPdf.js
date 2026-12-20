const PDFDocument = require("pdfkit");

/**
 * The month list from lib/boardSchedule.js buildMonth() as an A4 PDF to
 * print for the whiteboard: one block per day with a check-in or
 * check-out, the units in whiteboard order, OUT before IN, and the
 * number of cleans that day.
 *
 * Built-in Helvetica only covers Latin text (WinAnsi), so separators
 * are plain characters (· — -) and never arrows.
 */

const PAGE = { left: 40, right: 555, top: 40, bottom: 842 - 40 };
const INK = "#1F1F1F";
const MUTED = "#6B6B6B";
const SHADE = "#EFEBE3";
const WARN = "#9A4B12";
const LABEL = { airbnb: "Airbnb", "booking.com": "Booking.com", lekkeslaap: "Lekkeslaap", direct: "Direct" };

const COL_UNIT = PAGE.left + 8;
const COL_TAG = PAGE.left + 62;
const COL_TEXT = PAGE.left + 96;
const TEXT_W = PAGE.right - COL_TEXT;

const dayLong = ymd => new Date(ymd + "T12:00:00Z").toLocaleDateString("en-ZA", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
const monthLong = ym => new Date(ym + "-01T12:00:00Z").toLocaleDateString("en-ZA", { month: "long", year: "numeric", timeZone: "UTC" });

// Helvetica can't draw characters outside Latin-1; swap them rather than
// print garbage.
const safe = s => String(s || "").replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[^\x20-\x7E\xA0-\xFF—–·]/g, "?");

function guestsText(s) {
  if (!s.adults && !s.children) return "";
  const a = s.adults ? `${s.adults} adult${s.adults === 1 ? "" : "s"}` : "";
  const c = s.children ? `${s.children} child${s.children === 1 ? "" : "ren"}` : "";
  return [a, c].filter(Boolean).join(", ");
}

function petsText(s) {
  if (s.pets === true) return `Pets: YES${s.petDetails ? " - " + s.petDetails : ""}`;
  if (s.pets === false) return "No pets";
  return "Pets: ?";
}

const nameOf = s => s.guestName ? s.guestName : "name not added";

// Full line for an arrival.
function inLine(s) {
  const parts = [`${LABEL[s.source] || s.source} · ${nameOf(s)}`];
  const g = guestsText(s);
  if (g) parts.push(g);
  parts.push(petsText(s));
  if (s.phone) parts.push(s.phone);
  if (s.arrivalTime) parts.push(`arriving ${s.arrivalTime}`);
  const n = Math.round((Date.parse(s.checkOut) - Date.parse(s.checkIn)) / 86400000);
  parts.push(`${n} night${n === 1 ? "" : "s"}, out ${dayLong(s.checkOut)}`);
  if (s.reference) parts.push(`Ref ${s.reference}`);
  if (s.status === "awaiting_payment") parts.push("deposit not paid yet");
  return safe(parts.join(" · "));
}

const outLine = s => safe(`${LABEL[s.source] || s.source} · ${nameOf(s)}`);

// Rows to print for one unit on one day.
function unitRows(u) {
  const rows = [];
  u.out.forEach(s => rows.push({ tag: "OUT", text: outLine(s) }));
  u.in.forEach(s => {
    rows.push({ tag: "IN", text: inLine(s) });
    if (s.notes) rows.push({ tag: "", text: safe(`Note: ${s.notes}`), muted: true });
    if (s.maybeSeveral) rows.push({ tag: "", text: "Booking.com joins back-to-back stays - this may be more than one guest. Check the extranet.", warn: true });
  });
  if (!rows.length && u.staying) rows.push({ tag: "—", text: safe(`Staying: ${LABEL[u.staying.source] || u.staying.source} · ${nameOf(u.staying)}, out ${dayLong(u.staying.checkOut)}`), muted: true });
  if (!rows.length) rows.push({ tag: "—", text: "Empty", muted: true });
  return rows;
}

function rowHeight(doc, r) {
  doc.font(r.tag === "IN" ? "Helvetica-Bold" : "Helvetica").fontSize(9.5);
  return doc.heightOfString(r.text, { width: TEXT_W, lineGap: 1 }) + 3;
}


// ---- Grid: one A4 landscape page laid out like the whiteboard.
// Mon-Sun columns; each day shows the clean count (x1 / x2, red), then
// per unit "uit" and "in" with the platform and guest's first name, a
// dash while a guest is staying. The list layout has the full details.
const SHORT = { airbnb: "Airbnb", "booking.com": "Booking", lekkeslaap: "Lekke", direct: "Direk" };
const RED = "#C0392B";
const firstName = s => s.guestName ? String(s.guestName).trim().split(/\s+/)[0] : "";

function gridLines(u) {
  const lines = [];
  u.out.forEach(s => lines.push({ text: safe(`${SHORT[s.source] || s.source} uit${firstName(s) ? " · " + firstName(s) : ""}`) }));
  u.in.forEach(s => lines.push({
    text: safe(`${SHORT[s.source] || s.source} in${firstName(s) ? " · " + firstName(s) : ""}`),
    bold: true,
    pets: s.pets === true,
    several: s.maybeSeveral
  }));
  if (!lines.length && u.staying) lines.push({ text: "—", muted: true });
  return lines;
}

function drawGrid(doc, board) {
  const L = 22, R = 842 - 22, T = 20, B = 595 - 18;
  const first = board.month + "-01";
  const lead = (new Date(first + "T12:00:00Z").getUTCDay() + 6) % 7; // Monday first
  const total = board.allDays.length;
  const weeks = Math.ceil((lead + total) / 7);
  const colW = (R - L) / 7;

  doc.fillColor(INK).font("Helvetica-Bold").fontSize(16).text(`Welverdiend — ${monthLong(board.month)}`, L, T, { lineBreak: false });
  const printed = new Date().toLocaleDateString("en-ZA", { day: "numeric", month: "short", year: "numeric", timeZone: "Africa/Johannesburg" });
  doc.font("Helvetica").fontSize(8).fillColor(MUTED).text(`uit = check-out · in = check-in · x2 = units to clean · PETS = bringing pets · — = guest staying · (2?) = Booking.com block, may be 2 guests · printed ${printed}`, L, T + 21, { width: R - L, lineBreak: false });

  const headTop = T + 34, headH = 14;
  ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].forEach((n, i) => {
    doc.rect(L + i * colW, headTop, colW, headH).fill(SHADE);
    doc.fillColor(INK).font("Helvetica-Bold").fontSize(9).text(n, L + i * colW, headTop + 3, { width: colW, align: "center", lineBreak: false });
  });

  const top = headTop + headH;
  const rowH = (B - top) / weeks;
  const pad = 3.5;
  // A busy day is the date + 2 units x (name, uit, in) = 7 lines: size
  // the text so that always fits, capped at a readable 9pt.
  const fs = Math.min(9, Math.max(6.5, (rowH - 2 * pad - 14) / 7 / 1.25));
  const lh = fs * 1.25;

  for (let cell = 0; cell < weeks * 7; cell++) {
    const x = L + (cell % 7) * colW, y = top + Math.floor(cell / 7) * rowH;
    const idx = cell - lead;
    const day = idx >= 0 && idx < total ? board.allDays[idx] : null;
    if (!day) doc.rect(x, y, colW, rowH).fill("#F7F5F0");
    doc.rect(x, y, colW, rowH).lineWidth(0.8).stroke("#1F1F1F");
    if (!day) continue;

    doc.fillColor(INK).font("Helvetica-Bold").fontSize(10).text(String(Number(day.date.slice(8))), x + pad, y + pad, { lineBreak: false });
    if (day.cleans) doc.fillColor(RED).font("Helvetica-Bold").fontSize(9).text(`x${day.cleans}`, x, y + pad, { width: colW - pad, align: "right", lineBreak: false });

    let ty = y + pad + 14;
    const maxY = y + rowH - pad;
    for (const u of day.units) {
      const lines = gridLines(u);
      if (!lines.length) continue;
      if (ty + lh > maxY) break;
      doc.fillColor(INK).font("Helvetica-Bold").fontSize(fs).text(safe(u.unitName), x + pad, ty, { width: colW - 2 * pad, lineBreak: false });
      ty += lh;
      for (const ln of lines) {
        if (ty + lh > maxY) break;
        const w = colW - 2 * pad - 4;
        doc.fillColor(ln.muted ? MUTED : INK).font(ln.bold ? "Helvetica-Bold" : "Helvetica").fontSize(fs);
        const petTag = ln.pets ? " PETS" : ln.several ? " (2?)" : "";
        const tagW = petTag ? doc.font("Helvetica-Bold").widthOfString(petTag) : 0;
        doc.font(ln.bold ? "Helvetica-Bold" : "Helvetica").text(ln.text, x + pad + 4, ty, { width: w - tagW, height: lh, ellipsis: true, lineBreak: false });
        if (petTag) {
          const tx = Math.min(x + pad + 4 + doc.widthOfString(ln.text), x + pad + 4 + w - tagW);
          doc.fillColor(ln.pets ? RED : WARN).font("Helvetica-Bold").text(petTag, tx, ty, { lineBreak: false });
        }
        ty += lh;
      }
      ty += 1.5;
    }
  }
}

/**
 * @param board   result of buildMonth()
 * @param layout  "grid" (one A4 landscape page, like the whiteboard) or
 *                "list" (day by day, every detail)
 * @returns Promise<Buffer>
 */
function generateBoardPdf(board, layout = "grid") {
  if (layout === "grid") {
    return new Promise((resolve, reject) => {
      const doc = new PDFDocument({ size: "A4", layout: "landscape", margin: 0 });
      const chunks = [];
      doc.on("data", c => chunks.push(c));
      doc.on("end", () => resolve(Buffer.concat(chunks)));
      doc.on("error", reject);
      drawGrid(doc, board);
      doc.end();
    });
  }
  return generateListPdf(board);
}

function generateListPdf(board) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margins: { top: PAGE.top, left: PAGE.left, right: 40, bottom: 20 } });
    const chunks = [];
    doc.on("data", c => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    let y = PAGE.top;
    doc.fillColor(INK).font("Helvetica-Bold").fontSize(18).text(`Welverdiend — ${monthLong(board.month)}`, PAGE.left, y);
    y = doc.y + 2;
    const printed = new Date().toLocaleDateString("en-ZA", { day: "numeric", month: "short", year: "numeric", timeZone: "Africa/Johannesburg" });
    doc.font("Helvetica").fontSize(9.5).fillColor(MUTED).text(`Check-outs, check-ins and cleans · printed ${printed}`, PAGE.left, y);
    y = doc.y + 12;

    if (!board.days.length) {
      doc.fillColor(INK).fontSize(11).text("No check-ins or check-outs this month.", PAGE.left, y);
    }

    for (const day of board.days) {
      const blocks = day.units.map(u => ({ u, rows: unitRows(u) }));
      const height = 20 + blocks.reduce((h, b) => h + b.rows.reduce((s, r) => s + rowHeight(doc, r), 0) + 4, 0) + 6;
      if (y + height > PAGE.bottom) { doc.addPage(); y = PAGE.top; }

      // Day header band.
      doc.rect(PAGE.left, y, PAGE.right - PAGE.left, 18).fill(SHADE);
      doc.fillColor(INK).font("Helvetica-Bold").fontSize(11).text(safe(dayLong(day.date)), PAGE.left + 6, y + 4);
      const cleans = day.cleans ? `Clean x${day.cleans}` : "No clean";
      doc.font("Helvetica-Bold").fontSize(10).text(cleans, PAGE.left, y + 4.5, { width: PAGE.right - PAGE.left - 6, align: "right" });
      y += 22;

      for (const { u, rows } of blocks) {
        doc.fillColor(INK).font("Helvetica-Bold").fontSize(9.5).text(safe(u.unitName), COL_UNIT, y, { width: COL_TAG - COL_UNIT - 4 });
        for (const r of rows) {
          const color = r.warn ? WARN : r.muted ? MUTED : INK;
          doc.fillColor(color).font("Helvetica-Bold").fontSize(9.5).text(r.tag, COL_TAG, y, { width: COL_TEXT - COL_TAG - 4 });
          doc.fillColor(color).font(r.tag === "IN" ? "Helvetica-Bold" : "Helvetica").fontSize(9.5).text(r.text, COL_TEXT, y, { width: TEXT_W, lineGap: 1 });
          y = doc.y + 3;
        }
        y += 4;
      }
      y += 6;
    }

    if (board.unmatched && board.unmatched.length) {
      const rows = board.unmatched.map(s => safe(`${s.unitName} · ${LABEL[s.source] || s.source} · ${nameOf(s)} · ${dayLong(s.checkIn)} - ${dayLong(s.checkOut)}`));
      if (y + 40 > PAGE.bottom) { doc.addPage(); y = PAGE.top; }
      doc.fillColor(WARN).font("Helvetica-Bold").fontSize(10.5).text("Saved guest details that don't match the calendar (cancelled or moved?)", PAGE.left, y);
      y = doc.y + 4;
      doc.font("Helvetica").fontSize(9.5);
      for (const t of rows) {
        if (y + 14 > PAGE.bottom) { doc.addPage(); y = PAGE.top; }
        doc.text(t, PAGE.left + 8, y, { width: PAGE.right - PAGE.left - 8 });
        y = doc.y + 2;
      }
    }

    doc.end();
  });
}

module.exports = { generateBoardPdf };
