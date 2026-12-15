// Turns a saved design into a PDF by running the real designer page in a headless browser.
// The page's own code draws every label, so the PDF matches what the customer approved.
import puppeteer from "puppeteer-core";
import sharp from "sharp";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { fontCss } from "./fonts.js";

const FONTS = fontCss();
if (FONTS.missing.length) console.warn("Fonts not bundled, will fall back:", FONTS.missing.join(", "));

const DESIGNER = pathToFileURL(path.resolve("public/designer.html")).href;
const CHROME = process.env.PUPPETEER_EXECUTABLE_PATH || "/usr/bin/chromium";
let browserPromise = null;

function getBrowser() {
  if (!browserPromise) {
    browserPromise = puppeteer.launch({
      executablePath: CHROME,
      headless: true,
      protocolTimeout: 300000,   // a photo-heavy render on a busy day can pass the 180s default (#70046 did)
      args: ["--no-sandbox", "--disable-dev-shm-usage", "--font-render-hinting=none", "--allow-file-access-from-files"]
    }).then(b => { b.on("disconnected", () => { browserPromise = null; }); return b; })   // if Chrome ever exits, start a new one next time
      .catch(err => { browserPromise = null; throw err; });
  }
  return browserPromise;
}

// Opens the designer with web requests to Google Fonts switched off and the bundled fonts switched in.
async function openDesigner(page) {
  await page.setRequestInterception(true);
  page.on("request", r => /fonts\.(googleapis|gstatic)\.com/.test(r.url()) ? r.abort() : r.continue());
  await page.goto(DESIGNER, { waitUntil: "load", timeout: 45000 });
  await page.addStyleTag({ content: FONTS.css });
}

// One render at a time. A small Render instance does not have the memory for several browsers pages at once.
// A render that dies on a browser-level fault (protocol timeout, closed target) is given one more
// go on a freshly started Chrome: the fault is almost always the browser's state, not the design's.
let queue = Promise.resolve();
// A healthy page of label art is well under 1 MB; a page with photos can reach a few MB. A degraded
// renderer can instead rasterize everything and hand back a gigabyte-size PDF (one batch download
// hit 998 MB for 6 pages) — treat that like any other browser fault: restart Chrome, render again.
function assertSane(out) {
  const perPage = out.pdf.length / Math.max(1, out.sheets);
  if (perPage > 20e6) {
    const err = new Error(`PDF came out at ${(out.pdf.length / 1e6).toFixed(0)} MB for ${out.sheets} page(s) — renderer fault`);
    err.rerender = true; throw err;
  }
  return out;
}
// A dense customer photo passes the designer's 3000px client cap at ~4 MB and then OOMs this
// 512 MB instance: a mini sheet repeats the image 16 times and Chromium rasterizes tens of
// megapixels into the PDF (#71892 took the whole service down). Print needs far less — the
// largest photo window is about 5 in, ~1500 px at 300 dpi — so the copy that goes into the
// render is shrunk here. The stored design keeps the customer's original untouched.
const IMG_CAP = 1800, IMG_HEAVY = 1_000_000;
async function renderCopy(design) {
  if (!design || typeof design !== "object") return design;
  let out = design;
  for (const key of ["photo", "logo"]) {
    const img = design[key], data = img && img.data;
    if (!data || typeof data !== "string" || data.length < IMG_HEAVY) continue;
    const m = /^data:image\/(jpeg|png|webp);base64,(.+)$/s.exec(data);
    if (!m) continue;
    try {
      const buf = Buffer.from(m[2], "base64");
      const sh = sharp(buf, { limitInputPixels: 400e6 });
      const meta = await sh.metadata();
      const long = Math.max(meta.width || 0, meta.height || 0);
      const alpha = !!meta.hasAlpha;              // a logo's transparency must survive; photos re-encode as JPEG
      const pipe = long > IMG_CAP ? sh.resize(meta.width >= meta.height ? { width: IMG_CAP } : { height: IMG_CAP }) : sh;
      const outBuf = await (alpha ? pipe.png({ compressionLevel: 9 }) : pipe.jpeg({ quality: 82 })).toBuffer();
      if (outBuf.length >= buf.length) continue;  // no win — render the original
      const scale = long > IMG_CAP ? IMG_CAP / long : 1;
      if (out === design) out = { ...design };
      out[key] = {
        ...img,
        data: `data:image/${alpha ? "png" : "jpeg"};base64,` + outBuf.toString("base64"),
        ...(img.w && img.h ? { w: Math.round(img.w * scale), h: Math.round(img.h * scale) } : {})
      };
      console.log(`render ${key} shrunk: ${(buf.length / 1e6).toFixed(1)} MB -> ${(outBuf.length / 1e6).toFixed(1)} MB${scale < 1 ? ` (${long}px -> ${IMG_CAP}px)` : ""}`);
    } catch (err) { console.warn(`render ${key} shrink failed (${err.message}) — rendering the original`); }
  }
  return out;
}
// Gang items repeat the same design object (one per set), so each distinct design is shrunk once.
async function shrinkArg(arg, gang) {
  if (!gang) return renderCopy(arg);
  const memo = new Map(), items = [];
  for (const it of arg) {
    let d = memo.get(it.design);
    if (!d) { d = await renderCopy(it.design); memo.set(it.design, d); }
    items.push(d === it.design ? it : { ...it, design: d });
  }
  return items;
}
async function renderOnce(arg, gang, opts) {
  arg = await shrinkArg(arg, gang);
  try { return assertSane(await renderNow(arg, gang, opts)); }
  catch (err) {
    if (!err.rerender && !/timed out|protocol error|target closed|session closed|detached/i.test(String(err && err.message || err))) throw err;
    console.warn(`render hit a browser fault (${err.message}) — restarting Chrome and trying once more`);
    const p = browserPromise; browserPromise = null;
    if (p) await p.then(b => b.close()).catch(() => {});
    return assertSane(await renderNow(arg, gang, opts));
  }
}
export function renderDesign(design, opts = {}) {
  const job = queue.then(() => renderOnce(design, false, opts));
  queue = job.catch(() => {});
  return job;
}
// Several orders' single labels on shared sheets, with a pick list as the last page. items: [{design, tag}], one bottle size.
export function renderGang(items, opts = {}) {
  const job = queue.then(() => renderOnce(items, true, opts));
  queue = job.catch(() => {});
  return job;
}
// A picture of one finished label, for the customer gallery (see gallery.js). It waits its turn in
// the same queue as the PDFs, so it can never run beside a print render on the small instance.
export function previewDesign(design) {
  const job = queue.then(async () => previewNow(await renderCopy(design)));
  queue = job.catch(() => {});
  return job;
}
async function previewNow(design) {
  const browser = await getBrowser();
  const page = await browser.newPage();
  try {
    await page.setViewport({ width: 900, height: 1100, deviceScaleFactor: 2 });
    await openDesigner(page);
    await page.evaluate(async () => { await Promise.race([document.fonts.ready, new Promise(r => setTimeout(r, 12000))]); });
    // The flat label, with the first set of wording and no "your name here" placeholder.
    await page.evaluate(d => { applyDesign(d); state.view = "label"; state.sel = 0; state.nameSkip = true; render(); }, design);
    await page.evaluate(async () => {
      const svg = document.getElementById("preview"), store = document.querySelector("body > svg"), targets = new Set(svg.querySelectorAll("image"));
      for (const id of new Set((svg.innerHTML.match(/#(?:art|xm)-[\w-]+/g) || []).map(s => s.slice(1)))) {
        const el = store && store.querySelector(`[id="${CSS.escape(id)}"]`);
        if (!el) continue;
        if (el.matches("image")) targets.add(el);
        el.querySelectorAll("image").forEach(i => targets.add(i));
      }
      await Promise.all([...targets].map(el => {
        if (el.dataset && el.dataset.href && !el.getAttribute("href")) el.setAttribute("href", el.dataset.href);
        const href = el.getAttribute("href");
        if (!href || href.startsWith("data:")) return null;
        const i = new Image(); i.src = href;
        return i.decode().catch(() => null);
      }));
      await document.fonts.ready;
      // Only the label itself: everything else on the page is hidden, and the label sits on white.
      const css = document.createElement("style");
      css.textContent = "body>*{visibility:hidden!important}#preview{visibility:visible!important;position:fixed!important;left:0;top:0;width:800px!important;height:auto!important;max-width:none!important;max-height:none!important;background:#fff;z-index:99999;border-radius:0!important;box-shadow:none!important}";
      document.head.appendChild(css);
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    });
    const el = await page.$("#preview");
    const png = await el.screenshot({ type: "png" });
    return Buffer.from(png);
  } finally {
    await page.close().catch(() => {});
  }
}
// The pick list: which positions on which sheet belong to which order. Positions count left to right, top to bottom.
function pickList(out) {
  const W = out.widthIn * 100, H = out.heightIn * 100, runs = [];
  for (const s of out.slots) { const r = runs[runs.length - 1]; if (r && r.tag === s.tag && r.page === s.page) r.to = s.pos; else runs.push({ page: s.page, from: s.pos, to: s.pos, tag: s.tag }); }
  const esc = t => String(t).replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
  const rows = runs.map((r, i) => `<text x="60" y="${150 + i * 26}" font-size="16">Sheet ${r.page} · ${r.from === r.to ? "position " + r.from : "positions " + r.from + " to " + r.to} · ${esc(r.tag)}</text>`).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${out.widthIn}in" height="${out.heightIn}in" viewBox="0 0 ${W} ${H}" font-family="Helvetica, Arial, sans-serif" fill="#111"><rect width="${W}" height="${H}" fill="#fff"/>`
    + `<text x="60" y="80" font-size="26" font-weight="bold">Single labels: pick list</text><text x="60" y="108" font-size="13">Print this page on plain paper. Positions count left to right, top to bottom (${out.cols} across).</text>${rows}</svg>`;
}

// ---------- a designer page kept open between design checks ----------
// Opening designer.html costs several seconds (3 MB page + fonts), and checkDesign runs while the
// customer waits on "Add to cart". So one page is opened once, kept, and reused: applyDesign()
// overwrites the whole state and rebuilds every panel, so designs cannot bleed into each other.
// The page is recycled every CHECK_RECYCLE checks to keep lazily-activated artwork from piling up.
const CHECK_RECYCLE = 50;
let warmPagePromise = null, warmUses = 0;
function designerPage() {
  if (!warmPagePromise) {                       // the promise is stored at once, so overlapping callers
    warmPagePromise = (async () => {            // (Render health checks every few seconds) share ONE open
      const browser = await getBrowser();
      const page = await browser.newPage();
      try {
        await openDesigner(page);
        await page.evaluate(async () => {
          await Promise.race([document.fonts.ready, new Promise(r => setTimeout(r, 12000))]);
        });
      } catch (err) { await page.close().catch(() => {}); throw err; }
      warmUses = 0;
      return page;
    })().catch(err => { warmPagePromise = null; throw err; });
  }
  return warmPagePromise;
}
function dropWarmPage() {
  const p = warmPagePromise; warmPagePromise = null; warmUses = 0;
  if (p) p.then(pg => pg.close()).catch(() => {});
}
// Called from /health: opens the browser and the designer page ahead of the first customer,
// and Render's own health checks then keep them warm. Failures stay out of the health answer
// and are not retried for a minute, so a broken Chromium cannot be relaunched every few seconds.
let lastWarmFail = 0;
export function warmUp() {
  if (Date.now() - lastWarmFail < 60000) return;
  designerPage().catch(err => { lastWarmFail = Date.now(); console.warn("warm-up failed:", err.message); });
}

// SINGLES_OUTPUT=pieces (default): single labels print on plain US Letter pages, four quarter-sheet
// pieces (4.25 x 5.5 in) per page, matching the Cricut cut files that cut the labels and quarter the sheet.
// SINGLES_OUTPUT=sheet: single labels print onto full label sheets, as before.
const SINGLES = process.env.SINGLES_OUTPUT === "sheet" ? "sheet" : "pieces";
async function renderNow(design, gang = false, opts = {}) {
  dropWarmPage();                      // a PDF render (photos especially) needs the whole small instance; the next health check re-warms
  const browser = await getBrowser();
  const page = await browser.newPage();
  try {
    await openDesigner(page);
    // Wait for every font the page declares. If web fonts cannot be reached, the page falls back to system fonts.
    await page.evaluate(async () => {
      await Promise.race([
        (async () => { await document.fonts.ready; await Promise.all([...document.fonts].map(f => f.load().catch(() => null))); })(),
        new Promise(r => setTimeout(r, 12000))
      ]);
    });
    const out = await page.evaluate((d, g, singles, tag) => { if (g) return gangPages(d, singles); applyDesign(d); return printPages({ singles, tag }); }, design, gang, SINGLES, opts.tag || "");
    if (!out.pages.length) throw new Error("The design produced no print pages.");
    out.dx = +opts.dx || 0; out.dy = +opts.dy || 0;
    const sheets = out.pages.length;
    if (gang && !out.pieces) out.pages.push(pickList(out));   // pieces carry their order number on the backing, so they need no pick list

    // Lay the sheets out one per PDF page, at the exact sheet size, with no browser margins.
    await page.evaluate(o => {
      document.head.querySelectorAll("style").forEach(s => { if (s.id !== "uploaded-fonts" && !/@font-face/.test(s.textContent)) s.remove(); });
      const css = document.createElement("style");
      css.textContent = `@page{size:${o.widthIn}in ${o.heightIn}in;margin:0}html,body{margin:0;padding:0;background:#fff}
        .pg{width:${o.widthIn}in;height:${o.heightIn}in;page-break-after:always;break-after:page;overflow:hidden}
        .pg:last-child{page-break-after:auto;break-after:auto}.pg svg{width:100%;height:100%;display:block}`
        + (o.dx || o.dy ? `.pg svg{position:relative;left:${o.dx || 0}mm;top:${o.dy || 0}mm}` : "");   // feed-offset calibration (CSS transform is ignored by the print path)
      document.head.appendChild(css);
      const defs = document.querySelector("body > svg");            // shared artwork and filters stay available
      document.body.innerHTML = (defs ? defs.outerHTML : "") + o.pages.map(p => `<div class="pg">${p}</div>`).join("");
    }, out);
    // Artwork ships as separate lazy files (data-href): set the hrefs this print references and
    // wait for those images to decode, or the PDF would print empty boxes where the art belongs.
    // ONLY referenced artwork is activated: decoding the whole 400-file catalog on every render
    // used to chew hundreds of MB and could wedge the renderer for minutes on the small instance.
    // A #id reference always resolves to the artwork store (the document's FIRST holder of that id);
    // the per-page <defs> duplicates are never painted, so they stay lazy and unloaded.
    await page.evaluate(async () => {
      const used = new Set((document.body.innerHTML.match(/#(?:art|xm)-[\w-]+/g) || []).map(s => s.slice(1)));
      const store = document.querySelector("body > svg"), targets = new Set();
      for (const id of used) {
        const el = store && store.querySelector(`[id="${CSS.escape(id)}"]`);
        if (!el) continue;
        if (el.matches("image")) targets.add(el);          // most art IS a single <image>
        el.querySelectorAll("image").forEach(i => targets.add(i));
      }
      document.querySelectorAll(".pg image").forEach(i => { if (!i.closest("defs")) targets.add(i); });
      await Promise.all([...targets].map(el => {
        if (el.dataset && el.dataset.href && !el.getAttribute("href")) el.setAttribute("href", el.dataset.href);
        const href = el.getAttribute("href");
        if (!href || href.startsWith("data:")) return null;
        const i = new Image(); i.src = href;
        return i.decode().catch(() => null);
      }));
    });
    await page.evaluate(async () => { await document.fonts.ready; });

    const pdf = await page.pdf({
      width: out.widthIn + "in", height: out.heightIn + "in",
      printBackground: true, preferCSSPageSize: true, margin: { top: 0, right: 0, bottom: 0, left: 0 }
    });
    return { pdf: Buffer.from(pdf), sheets, pieces: !!out.pieces, slots: out.slots || null, pages: out.pages.length, copies: out.copies, labelsPerSheet: out.labelsPerSheet,
             widthIn: out.widthIn, heightIn: out.heightIn, problem: out.problem };
  } finally {
    await page.close().catch(() => {});
  }
}

// Used when a design is saved: runs the designer's own checks on the server, so the browser's check is never trusted alone.
// Checks share the warm page, so they run one at a time; a dead page is dropped and tried once more fresh.
let checkQueue = Promise.resolve();
export function checkDesign(design) {
  const job = checkQueue.then(() => checkNow(design));
  checkQueue = job.catch(() => {});
  return job;
}
async function checkNow(design, retried = false) {
  try {
    const page = await designerPage();
    const out = await page.evaluate(d => { applyDesign(d); const e = exportDesign(); return { problem: e.problem, summary: e.summary }; }, design);
    if (++warmUses >= CHECK_RECYCLE) dropWarmPage();
    return out;
  } catch (err) {
    dropWarmPage();
    if (retried) throw err;
    return checkNow(design, true);
  }
}
