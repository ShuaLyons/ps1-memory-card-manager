"use strict";
// PS1 Memory Card Manager: https://github.com/shualyons/ps1-memory-card-manager
// Everything runs in the browser. Card files are read and written here and never leave the computer.
// ---- core start ----
// Everything that reads or changes card data. No page code in here, so it can be tested on its own.
const Core = (() => {
  const CARD_SIZE = 131072, BLOCK = 8192, FRAME = 128, GME_HEADER = 3904, MAX_BLOCKS = 15;
  // directory frames 1-15 describe blocks 1-15. First byte is the block's state:
  const FIRST = 0x51, MIDDLE = 0x52, LAST = 0x53, FREE = 0xA0;
  const DELETED = { [FIRST]: 0xA1, [MIDDLE]: 0xA2, [LAST]: 0xA3 };  // what the PS1 itself writes on delete
  const LIVE = { 0xA1: FIRST, 0xA2: MIDDLE, 0xA3: LAST };
  const isFree = s => s >= 0xA0 && s <= 0xA3;
  const view = b => new DataView(b.buffer, b.byteOffset, b.byteLength);

  // --- card files (detection from the FM and THPS2 editors) ---
  // find the 128 KB image. gme files have a 3904 byte header, vmp a 128 byte one, and some files are cut short.
  // keep whatever is before/after it so the file can be written back the same way
  function parseCardFile(buf) {
    const all = new Uint8Array(buf);
    const isMC = o => o >= 0 && o + 1 < all.length && all[o] === 0x4D && all[o + 1] === 0x43;
    const sig = String.fromCharCode(...all.slice(0, 11));
    let start = -1;
    if (sig === "123-456-STD" && isMC(GME_HEADER)) start = GME_HEADER;
    else for (const o of [0, GME_HEADER, all.length - CARD_SIZE, 0x40, 0x80, 0x200]) if (isMC(o)) { start = o; break; }
    if (start < 0 || all.length - start < 16 * FRAME) return null;
    const prefix = all.slice(0, start);
    const body = all.slice(start, start + CARD_SIZE);
    const suffix = all.slice(Math.min(all.length, start + CARD_SIZE));
    const bytes = new Uint8Array(CARD_SIZE); bytes.set(body);
    const vmp = start === 0x80 && all[0] === 0x00 && all[1] === 0x50 && all[2] === 0x4D && all[3] === 0x56;
    // a DexDrive .gme header copies each directory frame's state byte (0x20) and link byte (0x30), then has a
    // 256 byte comment per block (0x40). Only keep those in step if they matched the card when it was opened.
    const mirror = sig === "123-456-STD" && prefix.length === GME_HEADER &&
      [...Array(16).keys()].every(i => prefix[0x20 + i] === bytes[i * FRAME] && prefix[0x30 + i] === bytes[i * FRAME + 8]);
    return { bytes, prefix, suffix, format: sig === "123-456-STD" ? "gme" : vmp ? "vmp" : "card", mirror, opened: bytes.slice() };
  }
  const sameFrame = (a, b, i) => { for (let k = i * FRAME; k < (i + 1) * FRAME; k++) if (a[k] !== b[k]) return false; return true; };
  function cardFile(card) {
    // a PSP checks a signature in the .vmp header that isn't recreated here, so those are written as plain cards
    if (card.format === "vmp") return card.bytes.slice();
    const prefix = card.prefix.slice();
    if (card.mirror) for (let i = 0; i < 16; i++) {
      prefix[0x20 + i] = card.bytes[i * FRAME]; prefix[0x30 + i] = card.bytes[i * FRAME + 8];
      // a block whose directory entry changed no longer holds the save its comment was about
      if (i && !sameFrame(card.bytes, card.opened, i)) prefix.fill(0, 0x40 + (i - 1) * 256, 0x40 + i * 256);
    }
    const out = new Uint8Array(prefix.length + CARD_SIZE + card.suffix.length);
    out.set(prefix, 0); out.set(card.bytes, prefix.length); out.set(card.suffix, prefix.length + CARD_SIZE);
    return out;
  }
  function checksum(b, o) {
    let x = 0;
    for (let k = 0; k < FRAME - 1; k++) x ^= b[o + k];
    b[o + FRAME - 1] = x;
  }
  // a freshly formatted card, laid out the way the PS1 formats one
  function blankCard() {
    const b = new Uint8Array(CARD_SIZE), dv = view(b);
    b[0] = 0x4D; b[1] = 0x43; checksum(b, 0);
    for (let i = 1; i <= 15; i++) { const o = i * FRAME; b[o] = FREE; dv.setUint16(o + 8, 0xFFFF, true); checksum(b, o); }
    for (let i = 16; i <= 35; i++) { const o = i * FRAME; dv.setUint32(o, 0xFFFFFFFF, true); dv.setUint16(o + 8, 0xFFFF, true); checksum(b, o); }
    b.copyWithin(63 * FRAME, 0, FRAME);  // write-test frame is a copy of the header
    return b;
  }

  // --- directory ---
  function ascii(d, o, len) {
    let s = "";
    for (let k = 0; k < len; k++) { const ch = d[o + k]; if (!ch) break; s += ch >= 0x20 && ch < 0x7F ? String.fromCharCode(ch) : "?"; }
    return s;
  }
  function readSave(bytes, blocks) {
    const out = new Uint8Array(blocks.length * BLOCK);
    blocks.forEach((b, k) => out.set(bytes.subarray(b * BLOCK, (b + 1) * BLOCK), k * BLOCK));
    return out;
  }
  // slots[1..15]: { kind: "first" | "linked" | "free" | "orphan", save: index into saves or -1 }
  function readDirectory(bytes) {
    const dv = view(bytes), slots = [null];
    for (let i = 1; i <= 15; i++) {
      const o = i * FRAME;
      slots.push({ i, state: bytes[o], next: dv.getUint16(o + 8, true), name: ascii(bytes, o + 10, 20), save: -1, del: -1, kind: "" });
    }
    const saves = [];
    for (let i = 1; i <= 15; i++) {
      const s = slots[i];
      if (s.state !== FIRST) continue;
      const blocks = [i];
      let next = s.next, damaged = false;
      while (next !== 0xFFFF) {
        const b = next + 1;
        if (b < 1 || b > 15 || blocks.includes(b) || slots[b].save >= 0 || (slots[b].state !== MIDDLE && slots[b].state !== LAST)) { damaged = true; break; }
        blocks.push(b);
        next = slots[b].next;
      }
      blocks.forEach(b => { slots[b].save = saves.length; });
      const head = bytes.subarray(i * BLOCK, (i + 1) * BLOCK);
      saves.push({ name: s.name, blocks, damaged, title: title(head), icon: icon(head), info: gameInfo(s.name) });
    }
    // Deleting on a PS1 only flips each block's state to A1/A2/A3, so the save is still there until its
    // blocks are reused. A chain counts as deleted-but-whole when its states, links and size all still fit
    // and no other chain claims any of its blocks.
    const found = [], claims = new Array(16).fill(0);
    for (let i = 1; i <= 15; i++) {
      const s = slots[i];
      if (s.state !== 0xA1) continue;
      const blocks = [i];
      let next = s.next, whole = true;
      while (next !== 0xFFFF) {
        const b = next + 1;
        if (b < 1 || b > 15 || blocks.includes(b) || slots[b].save >= 0) { whole = false; break; }
        blocks.push(b);
        next = slots[b].next;
      }
      const n = blocks.length;
      whole = whole && blocks.every((b, k) => slots[b].state === (k === 0 ? 0xA1 : k === n - 1 ? 0xA3 : 0xA2)) &&
        dv.getUint32(i * FRAME + 4, true) === n * BLOCK && bytes[i * BLOCK] === 0x53 && bytes[i * BLOCK + 1] === 0x43;
      if (!whole) continue;
      blocks.forEach(b => claims[b]++);
      found.push(blocks);
    }
    const deleted = [];
    for (const blocks of found) {
      if (blocks.some(b => claims[b] > 1)) continue;
      blocks.forEach(b => { slots[b].del = deleted.length; });
      const s = slots[blocks[0]], head = bytes.subarray(blocks[0] * BLOCK, (blocks[0] + 1) * BLOCK);
      deleted.push({ name: s.name, blocks, damaged: false, title: title(head), icon: icon(head), info: gameInfo(s.name) });
    }
    for (let i = 1; i <= 15; i++) {
      const s = slots[i];
      s.kind = s.save >= 0 ? (saves[s.save].blocks[0] === i ? "first" : "linked") : s.del >= 0 ? "deleted" : isFree(s.state) ? "free" : "orphan";
    }
    return { slots, saves, deleted };
  }
  function freeBlocks(bytes) {
    const out = [];
    for (let i = 1; i <= 15; i++) if (isFree(bytes[i * FRAME])) out.push(i);
    return out;
  }
  // marks blocks deleted like the PS1 does (data stays, the blocks become free)
  function deleteBlocks(bytes, blocks) {
    const dv = view(bytes);
    for (const b of blocks) {
      const o = b * FRAME, s = bytes[o];
      if (DELETED[s] && !bytes[o + 1] && !bytes[o + 2] && !bytes[o + 3]) bytes[o] = DELETED[s];
      else { bytes.fill(0, o, o + FRAME); bytes[o] = FREE; dv.setUint16(o + 8, 0xFFFF, true); }
      checksum(bytes, o);
    }
  }
  // brings a deleted save back: its blocks get their state back, nothing else changes
  function undeleteBlocks(bytes, blocks) {
    for (const b of blocks) {
      const o = b * FRAME;
      if (LIVE[bytes[o]]) bytes[o] = LIVE[bytes[o]];
      checksum(bytes, o);
    }
  }
  // writes a save into the first free blocks and links them up. Returns the blocks used.
  function importSave(bytes, name, data) {
    const n = data.length / BLOCK;
    if (!Number.isInteger(n) || n < 1 || n > MAX_BLOCKS) throw new Error("A save must be 1 to 15 blocks of 8 KB.");
    // blocks of deleted saves go last, so those can still be brought back for as long as there's room
    const keep = new Set(readDirectory(bytes).deleted.flatMap(d => d.blocks));
    const free = freeBlocks(bytes), use = [...free.filter(b => !keep.has(b)), ...free.filter(b => keep.has(b))].slice(0, n);
    if (use.length < n) throw new Error("Not enough free blocks.");
    const dv = view(bytes);
    use.forEach((b, k) => {
      bytes.set(data.subarray(k * BLOCK, (k + 1) * BLOCK), b * BLOCK);
      const o = b * FRAME;
      bytes.fill(0, o, o + FRAME);
      bytes[o] = k === 0 ? FIRST : k === n - 1 ? LAST : MIDDLE;
      dv.setUint32(o + 4, k === 0 ? n * BLOCK : 0, true);
      dv.setUint16(o + 8, k < n - 1 ? use[k + 1] - 1 : 0xFFFF, true);
      if (k === 0) for (let c = 0; c < Math.min(20, name.length); c++) bytes[o + 10 + c] = name.charCodeAt(c) & 0x7F;
      checksum(bytes, o);
    });
    return use;
  }
  // .mcs: the save's 128 byte directory frame, then its blocks
  function exportMcs(bytes, save) {
    const n = save.blocks.length, out = new Uint8Array(FRAME + n * BLOCK), o = save.blocks[0] * FRAME;
    out.set(bytes.subarray(o, o + FRAME), 0);
    out[0] = FIRST; out[1] = out[2] = out[3] = 0;
    const dv = view(out);
    dv.setUint32(4, n * BLOCK, true);
    dv.setUint16(8, 0xFFFF, true);
    checksum(out, 0);
    out.set(readSave(bytes, save.blocks), FRAME);
    return out;
  }

  // --- single save files ---
  // every PS1 save starts with "SC", so each format is recognised by where that sits and how long the file is
  const SAVE_EXT = /\.(mcs|psv|mcb|mcx|pda|psx|bin|sav|raw)$/i;
  function parseSaveFile(fileName, buf) {
    const d = new Uint8Array(buf), len = d.length;
    const fits = o => len > o && (len - o) % BLOCK === 0 && (len - o) / BLOCK <= MAX_BLOCKS && d[o] === 0x53 && d[o + 1] === 0x43;
    let format = null, head = 0, nameAt = -1;
    if (fits(0)) format = "raw";                                                     // raw save, named by its file name
    else if (d[0] === FIRST && fits(FRAME)) { format = "mcs"; head = FRAME; nameAt = 0x0A; }
    else if (d[0] === 0 && d[1] === 0x56 && d[2] === 0x53 && d[3] === 0x50 && fits(0x84)) { format = "psv"; head = 0x84; nameAt = 0x64; }
    else if (fits(0x36)) { format = "ar"; head = 0x36; nameAt = 0; }               // .mcb .mcx .pda .psx
    if (!format) return null;
    let name = "";
    if (nameAt >= 0) for (let k = 0; k < 20; k++) {
      const ch = d[nameAt + k];
      if (!ch) break;
      if (ch < 0x20 || ch > 0x7E) { name = ""; break; }
      name += String.fromCharCode(ch);
    }
    if (!name) name = fileName.replace(/^.*[\\/]/, "").replace(SAVE_EXT, "").replace(/[^\x20-\x7E]/g, "").slice(0, 20);
    return { name, data: d.slice(head), format };
  }

  // --- the save's own header: title and icon ---
  let SJIS = null;
  try { SJIS = new TextDecoder("shift_jis"); } catch { SJIS = null; }
  // fallback for browsers without a Shift-JIS decoder (from the THPS2 editor)
  function sjisText(d, o, len) {
    const punct = { 0x8143: ",", 0x8144: ".", 0x8146: ":", 0x8147: ";", 0x8148: "?", 0x8149: "!", 0x815B: "-", 0x815C: "-", 0x815D: "-", 0x815E: "/", 0x8166: "'", 0x8168: "\"", 0x8169: "(", 0x816A: ")", 0x817B: "+", 0x817C: "-", 0x8181: "=", 0x8193: "%", 0x8194: "#", 0x8195: "&", 0x8196: "*", 0x8197: "@" };
    let s = "";
    for (let i = o; i < o + len;) {
      const a = d[i];
      if (!a) break;
      if (a < 0x80) { s += a >= 0x20 && a < 0x7F ? String.fromCharCode(a) : "?"; i++; continue; }
      const c = a << 8 | (d[i + 1] || 0); i += 2;
      if (c === 0x8140) s += " ";
      else if (c >= 0x824F && c <= 0x8258) s += String.fromCharCode(0x30 + c - 0x824F);
      else if (c >= 0x8260 && c <= 0x8279) s += String.fromCharCode(0x41 + c - 0x8260);
      else if (c >= 0x8281 && c <= 0x829A) s += String.fromCharCode(0x61 + c - 0x8281);
      else s += punct[c] || "?";
    }
    return s;
  }
  // 64 bytes of Shift-JIS at 0x04, mostly full-width. NFKC turns full-width letters into normal ones.
  function title(d) {
    if (d.length < 0x44 || d[0] !== 0x53 || d[1] !== 0x43) return "";
    let s;
    if (SJIS) { let end = 4; while (end < 0x44 && d[end]) end++; s = SJIS.decode(d.subarray(4, end)); }
    else s = sjisText(d, 4, 64);
    return s.normalize("NFKC").replace(/\uFFFD/g, "?").replace(/[\u0000-\u001F\u007F]/g, " ").replace(/\s+/g, " ").trim();
  }
  // 16x16 4-bit icon: palette at 0x60, frames at 0x80/0x100/0x180. 0x02 says how many frames.
  // The PS1 shows 2 frames for 16 PAL frames each and 3 frames for 11 each. Colour 0000 is see-through.
  function icon(d) {
    if (d.length < 0x200 || d[0] !== 0x53 || d[1] !== 0x43) return null;
    const count = d[2] === 0x12 ? 2 : d[2] === 0x13 ? 3 : 1, pal = [];
    for (let c = 0; c < 16; c++) {
      const v = d[0x60 + 2 * c] | d[0x61 + 2 * c] << 8, r = v & 31, g = v >> 5 & 31, b = v >> 10 & 31;
      pal.push([r << 3 | r >> 2, g << 3 | g >> 2, b << 3 | b >> 2, v === 0 ? 0 : 255]);
    }
    const frames = [];
    for (let f = 0; f < count; f++) {
      const px = new Uint8ClampedArray(1024), base = 0x80 + f * 0x80;
      for (let p = 0; p < 256; p++) { const byte = d[base + (p >> 1)]; px.set(pal[p & 1 ? byte >> 4 : byte & 15], p * 4); }
      frames.push(px);
    }
    return { frames, period: count === 2 ? 16 : 11 };
  }
  // save names look like BASLUS-01066xxxx: B, region letter, game code, then the game's own id
  const REGIONS = { A: "North America", E: "Europe", I: "Japan" };
  function gameInfo(name) {
    const m = /^B([AEI])([A-Z]{4}[-_]?\d{3}\.?\d{2})(.*)$/.exec(name);
    return m ? { region: REGIONS[m[1]], code: m[2], id: m[3] } : { region: "", code: "", id: name };
  }

  return { CARD_SIZE, BLOCK, FRAME, parseCardFile, cardFile, blankCard, readDirectory, readSave, freeBlocks, deleteBlocks, undeleteBlocks, importSave, exportMcs, parseSaveFile, title, icon, gameInfo };
})();
// ---- core end ----

// ---- page ----
const $ = id => document.getElementById(id);
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "text") el.textContent = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) el.append(k);
  return el;
}
const fill = (el, ...kids) => el.replaceChildren(...kids.flat().filter(k => k != null && k !== false));
const bx = (text, cls, fn, aria) => { const b = h("button", { class: `bx ${cls}`, type: "button", text, "aria-label": aria, title: aria }); b.addEventListener("click", fn); return b; };

// save editors to link to, by the start of the save's name on the card
// (the versions each editor supports: FM US, European and Japanese; THPS2 US and English European)
const EDITORS = [
  { match: /^B[AEI]SL[A-Z]{2}-(01411|0394[7-9]|0395[01]|86396|86398|86573)/, name: "Forbidden Memories Save Editor", url: "https://shualyons.github.io/fm-save-editor/" },
  { match: /^B[AE]SL[UE]S-(01066|02908)/, name: "THPS2 Save Editor", url: "https://shualyons.github.io/thps2-save-editor/" },
];

// --- paint splats, drawn from a seed so each one is different ---
// Painted pixel by pixel on a small canvas and scaled up, so the edges stay chunky like the PS1's.
// The shape is a ragged rectangle (a squared-off falloff roughened by noise, which also leaves notches,
// holes and loose islands near the edge) plus a spray of 1-2 pixel droplets. The colour blends softly
// between a few big patches of hue.
const SPLAT_PX = 3;   // CSS pixels per splat pixel
function rng(seed) { let s = seed >>> 0; return () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296; }
function valueNoise(r, w, h, cell) {
  const gw = Math.ceil(w / cell) + 2, gh = Math.ceil(h / cell) + 2, g = new Float32Array(gw * gh).map(() => r());
  const ease = t => t * t * (3 - 2 * t);
  return (x, y) => {
    const fx = x / cell, fy = y / cell, ix = Math.floor(fx), iy = Math.floor(fy), tx = ease(fx - ix), ty = ease(fy - iy);
    const at = (i, j) => g[(iy + j) * gw + ix + i];
    return (at(0, 0) * (1 - tx) + at(1, 0) * tx) * (1 - ty) + (at(0, 1) * (1 - tx) + at(1, 1) * tx) * ty;
  };
}
function hueRGB(hue) {   // a fully saturated rainbow colour, hue in degrees
  const f = n => { const k = (n + hue / 30) % 12; return 255 * (0.5 - 0.5 * Math.max(-1, Math.min(k - 3, 9 - k, 1))); };
  return [f(0), f(8), f(4)];
}
function paintSplat(canvas, seed) {
  const W = canvas.width, H = canvas.height, r = rng(seed * 7919 + 17);
  const ctx = canvas.getContext("2d"), img = ctx.createImageData(W, H), px = img.data;
  const big = valueNoise(r, W, H, Math.max(4, W / 14)), fine = valueNoise(r, W, H, 2.2), shade = valueNoise(r, W, H, W / 5);
  // three to five colour patches spread along the splat, each a step further round the rainbow
  const n = 3 + Math.floor(r() * 3), hue0 = r() * 360, spots = [];
  for (let k = 0, hue = hue0; k < n; k++, hue += 45 + r() * 45)
    spots.push({ x: W * (0.12 + 0.76 * (k + r() * 0.7) / n), y: H * (0.2 + r() * 0.6), c: hueRGB(hue % 360) });
  const sigma = (W / n) * 0.8;
  const colour = (x, y) => {
    let R = 0, G = 0, B = 0, sum = 0;
    for (const s of spots) { const w = Math.exp(-((x - s.x) ** 2 + ((y - s.y) * 1.6) ** 2) / (sigma * sigma)) + 1e-6; R += s.c[0] * w; G += s.c[1] * w; B += s.c[2] * w; sum += w; }
    // blending two hues dulls them (red and green average to olive), so push the brightest channel back to full
    const m = Math.max(R, G, B) / sum || 1, lift = (0.84 + 0.16 * shade(x, y)) * 255 / m;
    return [R / sum * lift, G / sum * lift, B / sum * lift];
  };
  const put = (x, y, a) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const [R, G, B] = colour(x, y), o = (y * W + x) * 4;
    px[o] = R; px[o + 1] = G; px[o + 2] = B; px[o + 3] = Math.max(px[o + 3], a);
  };
  // the body: squared-off distance from the middle, pushed in and out by noise
  const rx = W * 0.37, ry = H * 0.31;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const nx = Math.abs(x + 0.5 - W / 2) / rx, ny = Math.abs(y + 0.5 - H / 2) / ry;
    const d = Math.pow(nx ** 4 + ny ** 4, 1 / 4);
    const v = 1 - d + (big(x, y) - 0.5) * 1.05 + (fine(x, y) - 0.5) * 0.58;
    if (v > 0) put(x, y, 238);
  }
  // spray: single pixels and little clumps flung past the edge, thickest just outside it
  const drops = Math.round(W * 0.95);
  for (let k = 0; k < drops; k++) {
    const a = r() * Math.PI * 2, d = 0.95 + Math.pow(r(), 1.8) * 0.55;
    const x = Math.round(W / 2 + Math.cos(a) * rx * d * 1.08), y = Math.round(H / 2 + Math.sin(a) * ry * d * 1.25);
    put(x, y, 238);
    const size = r();
    if (size > 0.62) put(x + 1, y, 238);
    if (size > 0.8) { put(x, y + 1, 238); put(x + 1, y + 1, 238); }
  }
  ctx.putImageData(img, 0, 0);
}
function drawSplats() {
  document.querySelectorAll(".splat[data-seed]").forEach(el => {
    let c = el.querySelector("canvas.paint");
    if (!c) { c = h("canvas", { class: "paint", "aria-hidden": "true" }); el.prepend(c); }
    // the canvas reaches past the button (see .paint in the CSS), so size it to that area
    const w = Math.max(40, Math.round(el.offsetWidth * 1.24 / SPLAT_PX)), hh = Math.max(14, Math.round(el.offsetHeight * 1.36 / SPLAT_PX));
    if (c.width === w && c.height === hh) return;
    c.width = w; c.height = hh;
    paintSplat(c, Number(el.dataset.seed));
  });
}
drawSplats();

// two card slots. sel is the selected block on either card; cursor is where each card's keyboard focus sits;
// tab is the card shown when there's only room for one.
const SIDES = [0, 1];
const st = { cards: [null, null], dirs: [null, null], sel: null, cursor: [1, 1], undo: [], tab: 0, pickSide: 0 };
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
const label = s => s.title || s.name || "Untitled save";
const cardNo = side => `card ${side + 1}`;
const CardNo = side => `Card ${side + 1}`;
const sameBytes = (a, b) => { if (!b || a.length !== b.length) return false; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false; return true; };
const isDirty = side => !!st.cards[side] && !sameBytes(st.cards[side].bytes, st.cards[side].saved);
function current() {
  const sel = st.sel;
  if (!sel || !st.cards[sel.side]) return null;
  const dir = st.dirs[sel.side], slot = dir.slots[sel.i];
  return { side: sel.side, i: sel.i, slot, save: slot.save >= 0 ? dir.saves[slot.save] : null, gone: slot.del >= 0 ? dir.deleted[slot.del] : null };
}

// --- animated icons: one clock for all of them, counted in 50 Hz frames like the PS1 ---
const still = matchMedia("(prefers-reduced-motion: reduce)");
let icons = [];
const frameAt = (a, now) => still.matches || a.imgs.length < 2 ? 0 : Math.floor(now / 20 / a.period) % a.imgs.length;
function iconEl(save) {
  if (!save.icon) return h("span", { class: "noicon", "aria-hidden": "true", text: "?" });
  const c = h("canvas", { class: "ico", width: 16, height: 16, "aria-hidden": "true" });
  const a = { ctx: c.getContext("2d"), imgs: save.icon.frames.map(px => new ImageData(px, 16, 16)), period: save.icon.period, shown: -1 };
  a.shown = frameAt(a, performance.now());
  a.ctx.putImageData(a.imgs[a.shown], 0, 0);
  icons.push(a);
  return c;
}
function tick(now) {
  for (const a of icons) { const f = frameAt(a, now); if (f !== a.shown) { a.ctx.putImageData(a.imgs[f], 0, 0); a.shown = f; } }
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);

// --- drawing ---
function render(focus) {
  icons = [];
  SIDES.forEach(s => { st.dirs[s] = st.cards[s] ? Core.readDirectory(st.cards[s].bytes) : null; });
  if (st.sel && !st.cards[st.sel.side]) st.sel = null;
  if (!st.sel) { const s = SIDES.find(x => st.cards[x]); if (s !== undefined) st.sel = { side: s, i: st.cursor[s] }; }
  SIDES.forEach(renderSide);
  renderButtons();
  renderBar();
  if (focus && st.sel) { const el = $(`s${st.sel.side}-${st.sel.i}`); if (el) el.focus(); }
}
function renderSide(side) {
  const card = st.cards[side], dir = st.dirs[side], dirty = isDirty(side), off = st.tab !== side;
  $(`label-${side}`).setAttribute("aria-pressed", off ? "false" : "true");
  $(`info-${side}`).classList.toggle("off", off);
  $(`gw-${side}`).classList.toggle("off", off);
  const info = $(`info-${side}`);
  if (card) {
    const free = dir.slots.slice(1).filter(s => s.kind === "free" || s.kind === "deleted").length;
    fill(info, 
      h("div", { class: "file" },
        h("span", { class: "name", text: card.name, title: card.name }),
        h("span", { class: "free", text: `${free} of 15 blocks free` }),
        dirty ? h("span", { class: "tag", text: "Unsaved changes" }) : null),
      card.format === "vmp" ? h("p", { class: "vmp", text: "Opened from a PSP .VMP file. Saving makes a standard .mcr card." }) : null,
      h("div", { class: "card-acts" },
        bx("Open", "", () => pickCard(side), `Open another card file as ${cardNo(side)}`),
        bx("Import", "", () => pickSaves(side), `Import a save file into ${cardNo(side)}`),
        bx("Save", dirty ? "lit" : "", () => saveCard(side), `Save ${cardNo(side)}`),
        bx("Remove", "", () => removeCard(side), `Remove ${cardNo(side)}`)));
  } else {
    fill(info, h("div", { class: "file" }, h("span", { class: "free", text: "No card inserted" })));
  }
  const ins = $(`insert-${side}`);
  ins.hidden = !!card;
  if (!card) fill(ins, h("div", { class: "insert-box" },
    h("h3", { text: "No memory card" }),
    h("p", { text: side === 1 && st.cards[0] ? "Open a second card to copy saves between the two, or start an empty one to copy saves onto." : "Open a memory card file, or start an empty card." }),
    h("div", { class: "card-acts" }, bx("Open card", "lit", () => pickCard(side)), bx("Start empty card", "", () => newCard(side)))));
  renderCells(side);
}
function renderCells(side) {
  const box = $(`slots-${side}`), card = st.cards[side];
  fill(box, );
  if (!card) {
    box.removeAttribute("role"); box.removeAttribute("aria-label"); box.setAttribute("aria-hidden", "true");
    for (let i = 1; i <= 15; i++) box.append(h("div", { class: "cell" }));
    return;
  }
  box.setAttribute("role", "listbox"); box.setAttribute("aria-label", `Blocks on ${cardNo(side)}`); box.removeAttribute("aria-hidden");
  const dir = st.dirs[side], cur = current();
  const curSave = cur && cur.side === side ? cur.save || cur.gone : null;
  for (let i = 1; i <= 15; i++) {
    const slot = dir.slots[i];
    const save = slot.save >= 0 ? dir.saves[slot.save] : slot.del >= 0 ? dir.deleted[slot.del] : null;
    const n = save ? save.blocks.length : 0, part = save ? save.blocks.indexOf(i) + 1 : 0;
    const of = n > 1 ? `, part ${part} of ${n}` : "";
    // like the PS1, every block of a save shows its icon
    let kid = null, aria, tip;
    if (slot.kind === "first" || slot.kind === "linked") { kid = iconEl(save); aria = `Block ${i}: ${label(save)}${of}`; tip = label(save); }
    else if (slot.kind === "deleted") { kid = iconEl(save); aria = `Block ${i}: deleted save ${label(save)}${of}, can be undeleted`; tip = `Deleted: ${label(save)}`; }
    else if (slot.kind === "free") { aria = `Block ${i}: free`; tip = "Free block"; }
    else { kid = h("span", { class: "noicon", "aria-hidden": "true", text: "?" }); aria = `Block ${i}: unlinked block`; tip = "Unlinked block"; }
    const sel = !!cur && cur.side === side && cur.i === i;
    box.append(h("div", {
      class: `cell ${slot.kind}${save && save === curSave && !sel ? " group" : ""}`, id: `s${side}-${i}`, role: "option",
      "aria-selected": sel ? "true" : "false", tabindex: i === st.cursor[side] ? "0" : "-1",
      "data-i": i, "data-side": side, "aria-label": aria, title: tip,
    }, kid));
  }
}
function setAct(id, text, enabled, aria, arrow) {
  const b = $(id), paint = b.querySelector("canvas.paint");
  fill(b, paint,
    arrow === "l" ? h("i", { class: "arr l", "aria-hidden": "true" }) : null,
    h("span", { class: "lbl", text }),
    arrow === "r" ? h("i", { class: "arr r", "aria-hidden": "true" }) : null);
  b.disabled = !enabled;
  b.setAttribute("aria-label", aria);
  b.title = aria;
}
function renderButtons() {
  const cur = current(), from = cur ? cur.side : 0, to = 1 - from, arrow = from === 0 ? "r" : "l";
  setAct("b-copy", "COPY", !!(cur && cur.save), `Copy to ${cardNo(to)}`, arrow);
  setAct("b-all", "COPY ALL", !!(cur && st.dirs[from].saves.length), `Copy all saves to ${cardNo(to)}`, arrow);
  if (cur && cur.gone) setAct("b-del", "UNDELETE", true, "Undelete save");
  else setAct("b-del", "DELETE", !!(cur && (cur.save || cur.slot.kind === "orphan")), cur && cur.slot.kind === "orphan" ? "Free this block" : "Delete save");
  setAct("b-export", "EXPORT", !!(cur && (cur.save || cur.gone)), "Export save as an .mcs file");
  setAct("b-undo", "UNDO", st.undo.length > 0, "Undo");
}
function renderBar() {
  const body = $("bar-body"), cur = current();
  if (!cur) {
    fill(body, 
      h("p", { class: "bar-title", text: "Open a memory card" }),
      h("p", { class: "bar-meta", text: "Use Open card under CARD1 or CARD2, or drop card files onto them. Open two cards to copy saves between them." }),
      h("p", { class: "more soft", text: "Works with .mcr, .mcd, .mc, .srm, .gme, .bin and .vmp cards, and .mcs, .psv and .mcb single saves. Your files stay on this device; nothing is uploaded." }));
    return;
  }
  const { side, i, slot, save, gone } = cur, s = save || gone;
  if (s) {
    const n = s.blocks.length, info = s.info;
    const ed = !gone && EDITORS.find(e => e.match.test(s.name));
    fill(body, 
      h("p", { class: "bar-title", text: label(s) }),
      h("p", { class: "bar-meta" },
        info.code ? h("span", { text: `${info.code}, ${info.region}` }) : null,
        h("span", { text: plural(n, "block") }),
        h("span", { text: `${CardNo(side)}, ${n > 1 ? "blocks" : "block"} ${s.blocks.join(", ")}` }),
        h("span", { class: "id", text: s.name || "No save ID" })),
      gone ? h("p", { class: "more", text: "Deleted, but its data is still on the card. UNDELETE brings it back as it was." }) : null,
      s.damaged ? h("p", { class: "more warn", text: "This save’s blocks don’t link up the way they should, so it may be damaged. You can still export, copy or delete it." }) : null,
      ed ? h("p", { class: "more" },
        h("a", { href: ed.url, target: "_blank", rel: "noopener", text: `Edit this save in the ${ed.name}` }), " ",
        h("span", { class: "soft", text: isDirty(side) ? "(save this card first, then open it there)" : "(opens in a new tab, where you open this card file)" })) : null);
    return;
  }
  if (slot.kind === "free") {
    fill(body, 
      h("p", { class: "bar-title", text: "Free block" }),
      h("p", { class: "bar-meta" }, h("span", { text: `${CardNo(side)}, block ${i}` })),
      h("p", { class: "more soft", text: "Imported and copied saves go into free blocks. Space from deleted saves is used last, so they can be brought back for as long as possible." }));
    return;
  }
  fill(body, 
    h("p", { class: "bar-title", text: "Unlinked block" }),
    h("p", { class: "bar-meta" }, h("span", { text: `${CardNo(side)}, block ${i}` })),
    h("p", { class: "more soft", text: "This block is marked as part of a save, but no save points to it. The PS1 still counts it as used. DELETE frees it." }));
}

// --- messages and questions ---
let toastTimer = 0;
function toast(msg, kind = "", canUndo = false) {
  $("toast-msg").textContent = msg;
  $("toast-undo").hidden = !canUndo;
  $("toast").className = `toast on ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { if (!$("toast").contains(document.activeElement)) $("toast").classList.remove("on"); }, kind === "err" ? 12000 : 7000);
}
function ask(title, paras, yes, no) {
  return new Promise(res => {
    const d = $("dlg"), y = $("dlg-yes"), n = $("dlg-no");
    $("dlg-title").textContent = title;
    $("dlg-body").replaceChildren(...paras.map(p => h("p", { text: p })));
    y.textContent = yes; n.textContent = no;
    const done = v => { y.removeEventListener("click", onYes); n.removeEventListener("click", onNo); d.removeEventListener("cancel", onCancel); d.close(); res(v); };
    const onYes = () => done(true), onNo = () => done(false), onCancel = e => { e.preventDefault(); done(false); };
    y.addEventListener("click", onYes); n.addEventListener("click", onNo); d.addEventListener("cancel", onCancel);
    d.showModal(); y.focus();
  });
}
const confirmDiscard = (side, doing) => !isDirty(side) || ask(`Discard changes to ${cardNo(side)}?`,
  [`${st.cards[side].name} has changes you haven’t saved. ${doing} discards them.`], "Discard changes", "Keep editing");

// --- putting cards in and out ---
const emptyCard = () => ({ bytes: Core.blankCard(), prefix: new Uint8Array(0), suffix: new Uint8Array(0), format: "card", mirror: false });
function setCard(side, card, name, select = true) {
  const old = st.cards[side];
  if (old) st.undo = st.undo.filter(u => u.card !== old);
  if (card) { card.name = name; card.saved = card.bytes.slice(); }
  st.cards[side] = card;
  if (card) {
    const dir = Core.readDirectory(card.bytes);
    st.cursor[side] = dir.saves.length ? dir.saves[0].blocks[0] : 1;
    if (select) { st.sel = { side, i: st.cursor[side] }; st.tab = side; }
  } else {
    st.cursor[side] = 1;
    if (st.sel && st.sel.side === side) st.sel = null;
  }
  render(false);
}
async function newCard(side) {
  if (!(await confirmDiscard(side, "Starting an empty card"))) return;
  setCard(side, emptyCard(), `memorycard${side + 1}.mcr`);
  toast(`Started an empty ${cardNo(side)}. Copy or import saves into it, then save the card.`);
}
async function removeCard(side) {
  if (!(await confirmDiscard(side, "Removing the card"))) return;
  const name = st.cards[side].name;
  setCard(side, null);
  toast(`Removed ${name} from ${cardNo(side)}.`);
}
// mode: "open" (Open card), "import" (Import save) or "drop". side: the card it's for, or null for a drop outside both cards.
async function openFiles(files, mode, side) {
  let cardSide = side;
  for (const f of files) {
    if (f.size > 4 * 1024 * 1024) { toast(`${f.name} is too big to be a PS1 memory card or save (${(f.size / 1048576).toFixed(1)} MB). Cards are 128 KB.`, "err"); continue; }
    const buf = await f.arrayBuffer();
    const save = Core.parseSaveFile(f.name, buf);
    if (save) {
      const to = side ?? (st.sel ? st.sel.side : SIDES.find(s => st.cards[s]) ?? 0);
      await putSave(to, save, null);
      continue;
    }
    const card = Core.parseCardFile(buf);
    if (card) {
      let to;
      if (mode === "import") {
        // a whole card, so open it next to this one: then its saves can be copied across
        to = 1 - side;
        if (st.cards[to] && !(await ask(`Open ${f.name} as ${cardNo(to)}?`, [
          `${f.name} is a whole memory card, not a single save. To bring saves over from it, open it as ${cardNo(to)} and copy the ones you want.`,
          `It takes the place of ${st.cards[to].name}${isDirty(to) ? ", and that card’s unsaved changes are lost" : ""}.`],
          `Open as ${cardNo(to)}`, "Cancel"))) continue;
      } else {
        to = cardSide ?? SIDES.find(s => !st.cards[s]) ?? (st.sel ? st.sel.side : 0);
        if (!(await confirmDiscard(to, `Opening ${f.name}`))) continue;
      }
      setCard(to, card, f.name);
      cardSide = 1 - to;
      const free = Core.freeBlocks(card.bytes).length, n = st.dirs[to].saves.length, del = st.dirs[to].deleted.length;
      toast(mode === "import"
        ? `${f.name} is a whole card, so it opened as ${cardNo(to)}. Select a save there and choose COPY.`
        : `Opened ${f.name} as ${cardNo(to)}: ${plural(n, "save")}, ${plural(free, "block")} free${del ? `, ${plural(del, "deleted save")} you can bring back` : ""}.`);
      continue;
    }
    toast(`${f.name} isn’t a PS1 memory card or save file. Cards end in .mcr, .mcd, .gme or .vmp; single saves in .mcs, .psv or .mcb.`, "err");
  }
}
function pickCard(side) { st.pickSide = side; $("open-file").value = ""; $("open-file").click(); }
function pickSaves(side) { st.pickSide = side; $("import-file").value = ""; $("import-file").click(); }

// --- changing cards ---
function snapshot(side, msg) {
  st.undo.push({ side, card: st.cards[side], bytes: st.cards[side].bytes.slice(), sel: st.sel && { ...st.sel }, cursor: st.cursor[side], tab: st.tab, msg });
  if (st.undo.length > 50) st.undo.shift();
}
// puts one save on a card, from a save file (from = null) or copied from the other card (from = that card)
async function putSave(side, save, from) {
  const copying = from !== null, fresh = !st.cards[side];
  const t = Core.title(save.data) || save.name;
  if (fresh) setCard(side, emptyCard(), `memorycard${side + 1}.mcr`, !copying);
  const card = st.cards[side], dir = st.dirs[side];
  const need = save.data.length / Core.BLOCK;
  const existing = dir.saves.find(s => s.name === save.name);
  const free = Core.freeBlocks(card.bytes).length + (existing ? existing.blocks.length : 0);
  if (need > free) {
    toast(free ? `“${t}” needs ${plural(need, "block")} and ${cardNo(side)} has ${free} free.` : `${CardNo(side)} is full. “${t}” needs ${plural(need, "block")}.`, "err");
    return false;
  }
  if (existing && !(await ask(`Replace the save on ${cardNo(side)}?`,
    [`${CardNo(side)} already has a save with the ID ${save.name} (“${label(existing)}”). A game only sees one save per ID.`,
     `Replace it with the one you’re ${copying ? "copying" : "importing"}? You can undo this.`],
    "Replace save", "Cancel"))) return false;
  const keep = new Set(dir.deleted.flatMap(d => d.blocks));
  snapshot(side, existing ? `Put back “${label(existing)}” on ${cardNo(side)}.` : `Took “${t}” off ${cardNo(side)} again.`);
  if (existing) Core.deleteBlocks(card.bytes, existing.blocks);
  const used = Core.importSave(card.bytes, save.name, save.data);
  st.cursor[side] = used[0];
  if (!copying) { st.sel = { side, i: used[0] }; st.tab = side; }
  render(true);
  const where = `${used.length > 1 ? "blocks" : "block"} ${used.join(", ")}`;
  const lost = used.some(b => keep.has(b)) ? " That needed space from a deleted save, which can’t be brought back now." : "";
  const start = fresh ? `Started an empty ${cardNo(side)} and ` : "";
  toast(copying
    ? `${start ? start + "copied" : "Copied"} “${t}” to ${cardNo(side)}, ${where}.${lost}`
    : `${start ? start + "imported" : "Imported"} “${t}” into ${cardNo(side)}, ${where}.${lost}`, "", true);
  return true;
}
async function copySel() {
  const cur = current();
  if (!cur || !cur.save) return;
  await putSave(1 - cur.side, { name: cur.save.name, data: Core.readSave(st.cards[cur.side].bytes, cur.save.blocks) }, cur.side);
}
// every save on the selected card goes to the other one. Saves already there are left alone, and it stops
// short of using space from deleted saves only if it has to. One undo takes the whole copy back.
function copyAll() {
  const cur = current();
  if (!cur) return;
  const from = cur.side, to = 1 - from, src = st.dirs[from].saves;
  if (!src.length) return;
  const fresh = !st.cards[to];
  if (fresh) setCard(to, emptyCard(), `memorycard${to + 1}.mcr`, false);
  const card = st.cards[to], delBefore = st.dirs[to].deleted.length;
  snapshot(to, `Took the copied saves off ${cardNo(to)} again.`);
  let copied = 0, there = 0, noRoom = 0;
  for (const s of src) {
    if (Core.readDirectory(card.bytes).saves.some(x => x.name === s.name)) { there++; continue; }
    if (s.blocks.length > Core.freeBlocks(card.bytes).length) { noRoom++; continue; }
    Core.importSave(card.bytes, s.name, Core.readSave(st.cards[from].bytes, s.blocks));
    copied++;
  }
  if (!copied) st.undo.pop();
  render(true);
  const parts = [];
  if (there) parts.push(`${plural(there, "save")} ${there === 1 ? "was" : "were"} already there, so ${there === 1 ? "it was" : "they were"} left alone.`);
  if (noRoom) parts.push(`${plural(noRoom, "save")} didn’t fit.`);
  if (copied && Core.readDirectory(card.bytes).deleted.length < delBefore) parts.push("Some space from deleted saves was used, so those can’t be brought back now.");
  const head = copied ? `${fresh ? `Started an empty ${cardNo(to)} and copied` : "Copied"} ${plural(copied, "save")} to ${cardNo(to)}.` : `Nothing copied to ${cardNo(to)}.`;
  toast([head, ...parts].join(" "), copied ? "" : "err", copied > 0);
}
function deleteSel() {
  const cur = current();
  if (!cur) return;
  const bytes = st.cards[cur.side].bytes;
  if (cur.save) {
    snapshot(cur.side, `Brought back “${label(cur.save)}”.`);
    Core.deleteBlocks(bytes, cur.save.blocks);
    render(true);
    toast(`Deleted “${label(cur.save)}” from ${cardNo(cur.side)}.`, "", true);
  } else if (cur.slot.kind === "orphan") {
    snapshot(cur.side, `Block ${cur.i} is back the way it was.`);
    Core.deleteBlocks(bytes, [cur.i]);
    render(true);
    toast(`Freed block ${cur.i} on ${cardNo(cur.side)}.`, "", true);
  }
}
async function undeleteSel() {
  const cur = current();
  if (!cur || !cur.gone) return;
  const g = cur.gone, bytes = st.cards[cur.side].bytes;
  const existing = st.dirs[cur.side].saves.find(s => s.name === g.name);
  if (existing && !(await ask("Replace the save that’s there now?",
    [`${CardNo(cur.side)} already has a save with the ID ${g.name} (“${label(existing)}”). A game only sees one save per ID, so undeleting this one deletes that one.`, "You can undo this."],
    "Undelete and replace", "Cancel"))) return;
  snapshot(cur.side, `Deleted “${label(g)}” again.`);
  if (existing) Core.deleteBlocks(bytes, existing.blocks);
  Core.undeleteBlocks(bytes, g.blocks);
  st.sel = { side: cur.side, i: g.blocks[0] }; st.cursor[cur.side] = g.blocks[0];
  render(true);
  toast(`Brought back “${label(g)}” on ${cardNo(cur.side)}.`, "", true);
}
function undo() {
  let u;
  while ((u = st.undo.pop()) && st.cards[u.side] !== u.card) { /* that card was replaced since */ }
  if (!u) { render(false); return; }
  u.card.bytes.set(u.bytes);
  st.sel = u.sel; st.cursor[u.side] = u.cursor; st.tab = u.tab;
  render(true);
  toast(u.msg);
}

// --- files out ---
// a normal download, named like the original file
function offerFile(name, data) {
  const a = h("a", { href: URL.createObjectURL(new Blob([data], { type: "application/octet-stream" })), download: name });
  document.body.append(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
}
async function exportSel() {
  const cur = current(), s = cur && (cur.save || cur.gone);
  if (!s) return;
  const file = `${(s.name || "save").replace(/[\\/:*?"<>|]/g, "_")}.mcs`;
  try {
    offerFile(file, Core.exportMcs(st.cards[cur.side].bytes, s));
    toast(`Exported ${file}. You can import it into any card.`);
  } catch (e) {
    toast("The download couldn’t start. Try again.", "err");
  }
}
async function saveCard(side) {
  const card = st.cards[side];
  if (!card) return;
  let file = card.name || `memorycard${side + 1}.mcr`;
  if (card.format === "vmp") file = `${file.replace(/\.[^.]+$/, "")}.mcr`;
  const bytes = card.bytes.slice();
  try {
    offerFile(file, Core.cardFile(card));
    card.saved = bytes;
    render(false);
    toast(`Saved ${file}. Put it in your emulator’s memory card folder in place of the old one. Keep the old one as a backup.`);
  } catch (e) {
    toast("The download couldn’t start. Your changes are still here.", "err");
  }
}

// --- events ---
$("b-copy").addEventListener("click", copySel);
$("b-all").addEventListener("click", copyAll);
$("b-del").addEventListener("click", () => { const cur = current(); if (cur && cur.gone) undeleteSel(); else deleteSel(); });
$("b-export").addEventListener("click", exportSel);
$("b-undo").addEventListener("click", undo);
$("toast-undo").addEventListener("click", undo);
$("open-file").addEventListener("change", e => openFiles([...e.target.files], "open", st.pickSide));
$("import-file").addEventListener("change", e => openFiles([...e.target.files], "import", st.pickSide));

const narrow = matchMedia("(max-width: 939px)");
narrow.addEventListener("change", drawSplats);
function select(side, i, fromPointer) {
  st.sel = { side, i }; st.cursor[side] = i; st.tab = side;
  render(true);
  // on narrow screens the bar sits under the grid, so make sure the title is in view after a tap
  if (fromPointer && narrow.matches) {
    const r = $("bar").getBoundingClientRect();
    if (r.bottom > innerHeight) $("bar").scrollIntoView({ behavior: still.matches ? "auto" : "smooth", block: "nearest" });
  }
}
// CARD1 / CARD2: pick that card (on narrow screens this is the switch between them)
SIDES.forEach(side => $(`label-${side}`).addEventListener("click", () => {
  st.tab = side;
  if (st.cards[side]) select(side, st.cursor[side]);
  else { render(false); const b = $(`insert-${side}`).querySelector("button"); if (b) b.focus(); }
}));
const ps = $("ps");
ps.addEventListener("click", e => {
  const el = e.target.closest(".cell[data-i]");
  if (el) select(Number(el.dataset.side), Number(el.dataset.i), true);
});
ps.addEventListener("keydown", e => {
  const el = e.target.closest(".cell[data-i]");
  if (!el) return;
  const side = Number(el.dataset.side), from = Number(el.dataset.i), col = (from - 1) % 3;
  const sel = st.sel && st.sel.side === side && st.sel.i === from;
  if (e.key === "Enter" || e.key === " ") { e.preventDefault(); if (!sel) select(side, from); return; }
  if ((e.key === "Delete" || e.key === "Backspace") && sel) { e.preventDefault(); deleteSel(); return; }
  // right off the edge of card 1 lands on card 2 and back, like moving between cards on the PS1
  if (!narrow.matches && e.key === "ArrowRight" && col === 2 && side === 0 && st.cards[1]) { e.preventDefault(); select(1, from - 2); return; }
  if (!narrow.matches && e.key === "ArrowLeft" && col === 0 && side === 1 && st.cards[0]) { e.preventDefault(); select(0, from + 2); return; }
  const moves = { ArrowRight: col < 2 ? 1 : 0, ArrowLeft: col > 0 ? -1 : 0, ArrowDown: 3, ArrowUp: -3 };
  let to = null;
  if (e.key in moves) to = from + moves[e.key];
  else if (e.key === "Home") to = 1;
  else if (e.key === "End") to = 15;
  if (to === null) return;
  e.preventDefault();
  if (to >= 1 && to <= 15 && to !== from) select(side, to);
});
document.addEventListener("keydown", e => {
  if ($("dlg").open || e.target.closest("input, textarea, select")) return;
  const mod = e.ctrlKey || e.metaKey, key = e.key.toLowerCase();
  if (mod && !e.shiftKey && key === "z") { e.preventDefault(); undo(); }
  else if (mod && key === "s" && st.sel) { e.preventDefault(); saveCard(st.sel.side); }
});

// drag and drop: whichever card the files land on
let dragDepth = 0;
const hasFiles = e => e.dataTransfer && [...e.dataTransfer.types].includes("Files");
const sideAt = e => { const el = e.target && e.target.closest ? e.target.closest("[data-side]") : null; return el ? Number(el.dataset.side) : null; };
const markDrop = s => SIDES.forEach(x => $(`gw-${x}`).classList.toggle("drop-target", x === s));
function endDrag() { dragDepth = 0; document.body.classList.remove("dragging"); $("drop-hint").hidden = true; markDrop(null); }
window.addEventListener("dragenter", e => { if (!hasFiles(e)) return; e.preventDefault(); dragDepth++; document.body.classList.add("dragging"); $("drop-hint").hidden = false; });
window.addEventListener("dragover", e => { if (!hasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = "copy"; markDrop(sideAt(e)); });
window.addEventListener("dragleave", e => { if (!hasFiles(e)) return; dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) endDrag(); });
window.addEventListener("drop", e => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  const side = sideAt(e);
  endDrag();
  openFiles([...e.dataTransfer.files], "drop", side);
});
window.addEventListener("beforeunload", e => { if (SIDES.some(isDirty)) { e.preventDefault(); e.returnValue = ""; } });

$("more-tools").append("More tools: ", ...EDITORS.flatMap((e, k) => [k ? " and the " : "the ", h("a", { href: e.url, target: "_blank", rel: "noopener", text: e.name })]), ".");
render(false);
