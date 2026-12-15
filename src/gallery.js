// The customer gallery: customers send a photo of their finished bottles (or share a design made
// in the label builder), nothing is shown until the owner approves it on /gallery/review, and the
// approved list is written to the store so the homepage section can draw it without calling here.
import express from "express";
import crypto from "node:crypto";
import path from "node:path";
import { promises as fs } from "node:fs";
import sharp from "sharp";
import { loadDesign } from "./store.js";
import { previewDesign } from "./render.js";
import { shopifyReady, uploadImage, deleteFile, setShopJson, searchProducts } from "./shopify.js";

const DIR = path.join(process.env.DATA_DIR || path.resolve("data"), "gallery");
const INDEX = path.join(DIR, "index.json");
const imgFile = id => path.join(DIR, String(id).replace(/[^a-zA-Z0-9_-]/g, "") + ".jpg");
const MAX_PENDING = 300, PER_IP_PER_HOUR = 6, PUBLISH_MAX = 150;

// Every change to the list goes through this one-at-a-time chain, so two requests can never
// read the same list and write over each other.
let chain = Promise.resolve();
const locked = fn => { const job = chain.then(fn); chain = job.catch(() => {}); return job; };
async function readIndex() { try { return JSON.parse(await fs.readFile(INDEX, "utf8")); } catch { return []; } }
async function writeIndex(list) {
  await fs.mkdir(DIR, { recursive: true });
  await fs.writeFile(INDEX + ".tmp", JSON.stringify(list));
  await fs.rename(INDEX + ".tmp", INDEX);
}
const mutate = fn => locked(async () => { const list = await readIndex(); const out = await fn(list); await writeIndex(list); return out; });

const clean = (v, max) => String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const escH = t => String(t).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const newId = () => "g_" + crypto.randomBytes(8).toString("base64url");

// Whatever arrives is decoded and re-encoded here: that proves it is a real picture, turns it the
// right way up, caps its size, and drops the camera's hidden data (location included).
async function normalise(buf) {
  const out = await sharp(buf, { limitInputPixels: 60e6 }).rotate()
    .resize({ width: 1600, height: 1600, fit: "inside", withoutEnlargement: true })
    .flatten({ background: "#ffffff" }).jpeg({ quality: 84, mozjpeg: true }).toBuffer({ resolveWithObject: true });
  return { jpg: out.data, w: out.info.width, h: out.info.height };
}

const hits = new Map();
function tooMany(ip) {
  const now = Date.now(), list = (hits.get(ip) || []).filter(t => now - t < 3600e3);
  if (list.length >= PER_IP_PER_HOUR) { hits.set(ip, list); return true; }
  list.push(now); hits.set(ip, list);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.some(t => now - t < 3600e3)) hits.delete(k);
  return false;
}

async function addEntry(entry, jpg) {
  await fs.mkdir(DIR, { recursive: true });
  await fs.writeFile(imgFile(entry.id), jpg);
  await mutate(list => { list.push(entry); });
  console.log(`gallery: new ${entry.kind} from "${entry.name}" waiting for review (${entry.id})`);
}

// The approved list, newest first, as the homepage reads it.
const publicItems = list => list.filter(e => e.status === "approved" && e.url)
  .sort((a, b) => (b.approvedAt || "").localeCompare(a.approvedAt || ""))
  .map(e => ({ id: e.id, url: e.url, w: e.w, h: e.h, name: e.name, caption: e.caption || "", kind: e.kind, ...(prods(e).length ? { products: prods(e), product: prods(e)[0] } : {}) }));

// The products the owner linked to a picture (a wrap, a label, a bow...). Older entries hold a single `product`.
const MAX_PRODUCTS = 6;
const prods = e => Array.isArray(e.products) ? e.products : e.product ? [e.product] : [];
const many = v => v == null ? [] : Array.isArray(v) ? v : [v];
// ...as they arrive from the review page's form: one product_handle / product_title pair per product.
function productsFrom(body) {
  const handles = many(body.product_handle), titles = many(body.product_title), out = [];
  handles.forEach((h, i) => {
    const handle = String(h || "").trim().slice(0, 255), title = clean(titles[i], 255);
    if (handle && !/[\s"'<>\/?#]/.test(handle) && !out.some(p => p.handle === handle) && out.length < MAX_PRODUCTS) out.push({ handle, title });
  });
  return out;
}
// The type-to-search product box on the review page. `e` is the entry it belongs to.
const chip = p => `<div class="chosen"><span>${escH(p.title || p.handle)}</span><button type="button" data-clear>Remove</button><input type="hidden" name="product_handle" value="${escH(p.handle)}"><input type="hidden" name="product_title" value="${escH(p.title || "")}"></div>`;
const picker = e => `<div class="pick" data-pick><label>Linked products <i>(optional, up to ${MAX_PRODUCTS})</i>
      <input type="search" data-q placeholder="Start typing a product name" autocomplete="off"></label>
      <div class="res" data-res hidden></div>
      <div data-list>${prods(e).map(chip).join("")}</div></div>`;
let publishError = "";
async function publish() {
  const items = publicItems(await readIndex()).slice(0, PUBLISH_MAX);
  if (!shopifyReady()) return;
  try { await setShopJson("bb_gallery", "items", items); publishError = ""; }
  catch (err) { publishError = String(err.message || err); console.error("gallery: could not publish the list to the store", err); }
}

export function mountGallery(app, { admin, safe, cors }) {
  // ---------- public: send something in ----------
  app.options("/gallery/submit", cors);
  app.post("/gallery/submit", cors, express.json({ limit: "14mb" }), safe(async (req, res) => {
    const b = req.body || {};
    if (b.website) return res.json({ ok: true });                       // a field people never see; only robots fill it in
    const name = clean(b.name, 40), caption = clean(b.caption, 140);
    if (!name) return res.status(400).json({ error: "Please add your first name." });
    if (b.agree !== true) return res.status(400).json({ error: "Please tick the box to let us show it." });
    const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
    if (tooMany(ip)) return res.status(429).json({ error: "That's a lot at once. Please try again in a little while." });
    const list = await readIndex();
    if (list.filter(e => e.status === "pending").length >= MAX_PENDING) return res.status(429).json({ error: "The gallery is busy right now. Please try again tomorrow." });
    const base = { id: newId(), name, caption, at: new Date().toISOString(), status: "pending" };

    if (b.design) {                                                    // shared from the label builder: we draw the picture ourselves
      const designId = String(b.design);
      if (!/^d_[\w-]{6,40}$/.test(designId)) return res.status(400).json({ error: "That design could not be found." });
      if (list.some(e => e.designId === designId)) return res.json({ ok: true });
      const design = await loadDesign(designId);
      if (!design) return res.status(404).json({ error: "That design could not be found." });
      res.json({ ok: true });                                          // the picture is drawn after the answer, behind any print job
      try {
        const pic = await normalise(await previewDesign(design));
        await addEntry({ ...base, kind: "design", designId, w: pic.w, h: pic.h }, pic.jpg);
      } catch (err) { console.error(`gallery: could not draw design ${designId}`, err); }
      return;
    }

    const m = /^data:image\/(?:jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(b.image || ""));
    if (!m) return res.status(400).json({ error: "Please choose a photo (JPG or PNG)." });
    let pic;
    try { pic = await normalise(Buffer.from(m[1], "base64")); }
    catch { return res.status(422).json({ error: "We could not read that photo. Please try another one." }); }
    if (Math.min(pic.w, pic.h) < 300) return res.status(422).json({ error: "That photo is too small to show well. Please send a larger one." });
    await addEntry({ ...base, kind: "photo", w: pic.w, h: pic.h }, pic.jpg);
    res.json({ ok: true });
  }));

  // ---------- public: the approved list (the homepage normally reads the store's copy instead) ----------
  app.get("/gallery.json", safe(async (req, res) => {
    res.set({ "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=300" });
    res.json(publicItems(await readIndex()));
  }));
  // An approved picture, served from here only when the store is not connected (local testing).
  app.get("/gallery/p/:id.jpg", safe(async (req, res) => {
    const e = (await readIndex()).find(x => x.id === req.params.id && x.status === "approved");
    if (!e) return res.sendStatus(404);
    res.set("Cache-Control", "public, max-age=86400").type("jpg").send(await fs.readFile(imgFile(e.id)));
  }));

  // ---------- owner: review ----------
  app.get("/gallery/img/:id.jpg", admin, safe(async (req, res) => {
    try { res.set("Cache-Control", "private, max-age=600").type("jpg").send(await fs.readFile(imgFile(req.params.id))); }
    catch { res.sendStatus(404); }
  }));
  app.get("/gallery/review", admin, safe(async (req, res) => {
    const key = encodeURIComponent(req.query.key), list = await readIndex();
    const pending = list.filter(e => e.status === "pending").sort((a, b) => a.at.localeCompare(b.at));
    const approved = list.filter(e => e.status === "approved").sort((a, b) => (b.approvedAt || "").localeCompare(a.approvedAt || ""));
    const kind = e => e.kind === "design" ? "Label builder design" : "Customer photo";
    const card = e => `<section>
      <img src="/gallery/img/${e.id}.jpg?key=${key}" alt="" style="aspect-ratio:${e.w}/${e.h}">
      <form method="post" action="/gallery/${e.id}/approve?key=${key}">
        <small>${kind(e)} · sent ${escH(e.at.slice(0, 10))}</small>
        <label>Name shown<input name="name" maxlength="40" value="${escH(e.name)}"></label>
        <label>Caption shown<input name="caption" maxlength="140" value="${escH(e.caption || "")}" placeholder="(none)"></label>
        ${picker(e)}
        <div class="row"><button class="yes">Approve</button><button class="no" formaction="/gallery/${e.id}/deny?key=${key}" formnovalidate>Deny</button></div>
      </form></section>`;
    const live = e => `<div class="live"><img src="${escH(e.url)}${/cdn\.shopify\.com/.test(e.url) ? (e.url.includes("?") ? "&" : "?") + "width=240" : ""}" alt="" loading="lazy">
      <small>${escH(e.name)}${e.caption ? " · " + escH(e.caption) : ""}</small>
      <form method="post" action="/gallery/${e.id}/link?key=${key}">${picker(e)}<button data-save hidden>Save link</button></form>
      <form method="post" action="/gallery/${e.id}/remove?key=${key}" onsubmit="return confirm('Take this one off the site?')"><button>Take down</button></form></div>`;
    res.send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Gallery review</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:560px;margin:24px auto;padding:0 16px;color:#1b2440;background:#fffdf8}h1{font-size:22px;margin-bottom:4px}h2{font-size:17px;margin-top:36px}
section{border:1px solid #e6e1d6;background:#fff;margin:18px 0;border-radius:10px;overflow:hidden}section img{display:block;width:100%;height:auto;background:#f3f1ea}
form{padding:14px 16px}label{display:block;font-size:13px;color:#555;margin-top:10px}input{display:block;width:100%;box-sizing:border-box;font:inherit;padding:9px 10px;border:1px solid #cfc9bb;border-radius:6px;color:#1b2440}
.row{display:flex;gap:10px;margin-top:14px}button{font:inherit;font-weight:600;padding:13px 16px;border-radius:8px;border:1px solid #1b2440;background:#fff;color:#1b2440;cursor:pointer}
.row button{flex:1}.yes{background:#1a7f37;border-color:#1a7f37;color:#fff}.no{border-color:#b3261e;color:#b3261e}small{color:#555}
.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:12px}.live img{width:100%;aspect-ratio:1;object-fit:cover;border-radius:8px;display:block}.live form{padding:0}.live button{padding:5px 10px;font-size:13px;font-weight:400;margin-top:4px}.live small{display:block;font-size:12px;line-height:1.3;margin-top:4px}
.err{background:#fde8e6;border:1px solid #b3261e;padding:10px 14px;border-radius:8px}
.pick{position:relative}.pick i{font-style:normal;color:#888}.res{margin-top:4px;background:#fff;border:1px solid #cfc9bb;border-radius:6px;box-shadow:0 8px 24px rgba(27,36,64,.18);max-height:300px;overflow:auto}
.res button{display:flex;align-items:center;gap:10px;width:100%;padding:8px 10px;border:0;border-bottom:1px solid #eee;border-radius:0;background:#fff;font-weight:400;font-size:14px;text-align:left;margin:0}.res button:hover,.res button:focus{background:#f3f5fb}.res img{width:38px;height:38px;object-fit:contain;flex:0 0 auto;background:#f3f1ea}.res p{margin:0;padding:10px;font-size:14px;color:#555}
.chosen{display:flex;align-items:center;gap:8px;margin-top:6px;padding:8px 10px;background:#eef3ea;border:1px solid #b9cfae;border-radius:6px;font-size:14px}.chosen[hidden]{display:none}.chosen span{flex:1}.chosen button,.live .chosen button{padding:4px 10px;font-size:13px;font-weight:400;margin:0}
.live .pick label{font-size:12px;margin-top:6px}.live .pick input{padding:6px 8px;font-size:14px}.live .chosen{font-size:12px;padding:5px 6px;flex-wrap:wrap}</style>
<h1>Gallery review</h1><p><small>${pending.length} waiting · ${approved.length} on the site. Nothing shows on the site until you approve it. You can fix the name or caption before approving. The homepage can take a few minutes to show a change.</small></p>
${publishError ? `<p class="err">The last change was saved here but did not reach the store: ${escH(publishError)}</p>` : ""}
${pending.length ? pending.map(card).join("") : "<p>Nothing waiting. You're all caught up.</p>"}
<h2>On the site (${approved.length})</h2>${approved.length ? `<div class="grid">${approved.map(live).join("")}</div>` : "<p><small>Nothing approved yet.</small></p>"}
<script>
(function(){
  var KEY = ${JSON.stringify(String(req.query.key))};
  document.querySelectorAll("[data-pick]").forEach(function(box){
    var q = box.querySelector("[data-q]"), res = box.querySelector("[data-res]"), list = box.querySelector("[data-list]"), save = box.parentNode.querySelector("[data-save]");
    var timer = null, seq = 0;
    function changed(){ if (save) save.hidden = false; }
    function hidden(name, value){ var i = document.createElement("input"); i.type = "hidden"; i.name = name; i.value = value; return i; }
    function pick(p){
      q.value = ""; res.hidden = true;
      var have = [].map.call(list.querySelectorAll("[name=product_handle]"), function(i){ return i.value; });
      if (have.indexOf(p.handle) >= 0 || have.length >= ${MAX_PRODUCTS}) return;
      var c = document.createElement("div"); c.className = "chosen";
      var t = document.createElement("span"); t.textContent = p.title; c.appendChild(t);
      var x = document.createElement("button"); x.type = "button"; x.setAttribute("data-clear", ""); x.textContent = "Remove"; c.appendChild(x);
      c.appendChild(hidden("product_handle", p.handle)); c.appendChild(hidden("product_title", p.title));
      list.appendChild(c); changed(); q.focus();
    }
    list.addEventListener("click", function(e){ var x = e.target.closest("[data-clear]"); if (x){ x.parentNode.remove(); changed(); } });
    q.addEventListener("keydown", function(e){ if (e.key === "Enter") e.preventDefault(); });   // Enter must not approve by accident
    q.addEventListener("input", function(){
      clearTimeout(timer); var text = q.value.trim(), mine = ++seq;
      if (text.length < 2){ res.hidden = true; return; }
      timer = setTimeout(function(){
        fetch("/gallery/products?key=" + encodeURIComponent(KEY) + "&q=" + encodeURIComponent(text)).then(function(r){ return r.json(); }).then(function(list){
          if (mine !== seq) return;
          res.textContent = ""; res.hidden = false;
          if (!Array.isArray(list) || !list.length){ var p = document.createElement("p"); p.textContent = Array.isArray(list) ? "No products match." : (list && list.error) || "Search failed."; res.appendChild(p); return; }
          list.forEach(function(p){
            var b = document.createElement("button"); b.type = "button";
            if (p.image){ var im = document.createElement("img"); im.src = p.image + (p.image.indexOf("?") < 0 ? "?" : "&") + "width=80"; im.alt = ""; b.appendChild(im); }
            b.appendChild(document.createTextNode(p.title)); b.addEventListener("click", function(){ pick(p); }); res.appendChild(b);
          });
        }).catch(function(){ if (mine === seq){ res.textContent = "Search failed."; res.hidden = false; } });
      }, 220);
    });
    document.addEventListener("click", function(e){ if (!box.contains(e.target)) res.hidden = true; });
  });
})();
</script>`);
  }));

  // Type-to-search for the product box above.
  app.get("/gallery/products", admin, safe(async (req, res) => {
    const q = clean(req.query.q, 80);
    if (q.length < 2) return res.json([]);
    if (!shopifyReady()) {                                              // local testing without a store: a list from the environment
      let test = []; try { test = JSON.parse(process.env.GALLERY_TEST_PRODUCTS || "[]"); } catch {}
      return res.json(test.filter(p => q.toLowerCase().split(/\s+/).every(w => p.title.toLowerCase().includes(w))).slice(0, 8));
    }
    res.json(await searchProducts(q));
  }));

  const back = (req, res) => res.redirect(303, `/gallery/review?key=${encodeURIComponent(req.query.key)}`);
  const form = express.urlencoded({ extended: false });
  app.post("/gallery/:id/approve", admin, form, safe(async (req, res) => {
    const id = req.params.id, e = (await readIndex()).find(x => x.id === id);
    if (!e || e.status !== "pending") return back(req, res);
    const name = clean(req.body.name, 40) || e.name, caption = clean(req.body.caption, 140), products = productsFrom(req.body);
    let url = `${process.env.BASE || req.protocol + "://" + req.get("host")}/gallery/p/${id}.jpg`, fileId = null;
    if (shopifyReady()) {                                               // the picture moves to the store's own Files, so the homepage loads it like any product photo
      const up = await uploadImage(`gallery-${id}.jpg`, await fs.readFile(imgFile(id)), `${name}'s Beau Bottles`);
      url = up.url; fileId = up.fileId;
    }
    await mutate(list => { const x = list.find(y => y.id === id); if (x) Object.assign(x, { status: "approved", approvedAt: new Date().toISOString(), name, caption, url, fileId, products }); });
    if (fileId) await fs.unlink(imgFile(id)).catch(() => {});
    console.log(`gallery: approved ${id}`);
    await publish();
    back(req, res);
  }));
  // Add, change or remove the linked products on a picture that is already on the site.
  app.post("/gallery/:id/link", admin, form, safe(async (req, res) => {
    const id = req.params.id, products = productsFrom(req.body);
    const hit = await mutate(list => { const x = list.find(y => y.id === id && y.status === "approved"); if (x) { x.products = products; delete x.product; } return !!x; });
    if (hit) { console.log(`gallery: ${id} linked to ${products.map(p => p.handle).join(", ") || "nothing"}`); await publish(); }
    back(req, res);
  }));
  app.post("/gallery/:id/deny", admin, form, safe(async (req, res) => {
    const id = req.params.id;
    await mutate(list => { const i = list.findIndex(x => x.id === id && x.status === "pending"); if (i >= 0) list.splice(i, 1); });
    await fs.unlink(imgFile(id)).catch(() => {});                       // a denied picture is not kept
    console.log(`gallery: denied ${id}`);
    back(req, res);
  }));
  app.post("/gallery/:id/remove", admin, form, safe(async (req, res) => {
    const id = req.params.id;
    const gone = await mutate(list => { const i = list.findIndex(x => x.id === id && x.status === "approved"); return i >= 0 ? list.splice(i, 1)[0] : null; });
    if (gone) {
      if (gone.fileId && shopifyReady()) await deleteFile(gone.fileId).catch(err => console.warn(`gallery: could not delete the store file for ${id}: ${err.message}`));
      await fs.unlink(imgFile(id)).catch(() => {});
      console.log(`gallery: took down ${id}`);
      await publish();
    }
    back(req, res);
  }));
}
