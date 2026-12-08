// Test helpers for the PS1 Memory Card Manager: build memory cards, and check them.
//
// validateCard() is written separately from app.js on purpose: every card the manager
// saves is checked by code that doesn't share any of the manager's own logic.

const CARD = 128 * 1024, BLOCK = 8192, FRAME = 128;
const FIRST = 0x51, MIDDLE = 0x52, LAST = 0x53, FREE = 0xa0;

// Save data with a recognisable title and contents. Each block is filled with a
// different pattern so a mixed-up block order shows up in the checks.
function makeSaveData(title, blocks = 1, seed = 1) {
  const d = Buffer.alloc(blocks * BLOCK);
  for (let i = 0; i < d.length; i++) d[i] = (i * 7 + seed * 31 + Math.floor(i / BLOCK) * 13) & 0xff;
  d.write("SC", 0, "ascii");
  d[2] = 0x11;                       // one icon frame
  d[3] = blocks;
  d.fill(0, 4, 68);
  d.write(title, 4, "latin1");       // ASCII is valid single-byte Shift-JIS
  return d;
}

// saves: [{ name, data, at: [block numbers] }]. Blocks default to the next free ones.
function makeCard(saves) {
  const card = Buffer.alloc(CARD);
  card.write("MC", 0, "ascii");
  for (let i = 1; i < 16; i++) { card[i * FRAME] = FREE; card.writeUInt16LE(0xffff, i * FRAME + 8); }
  let next = 1;
  for (const s of saves) {
    const n = s.data.length / BLOCK;
    const at = s.at || Array.from({ length: n }, () => next++);
    at.forEach((b, k) => {
      const o = b * FRAME;
      card[o] = k === 0 ? FIRST : k === n - 1 ? LAST : MIDDLE;
      if (k === 0) { card.writeUInt32LE(n * BLOCK, o + 4); Buffer.from(s.name, "latin1").copy(card, o + 10, 0, 20); }
      card.writeUInt16LE(k < n - 1 ? at[k + 1] - 1 : 0xffff, o + 8);
      s.data.copy(card, b * BLOCK, k * BLOCK, (k + 1) * BLOCK);
    });
  }
  fixChecksums(card);
  return card;
}

function fixChecksums(card) {
  for (let i = 0; i < 16; i++) {
    let x = 0; for (let b = 0; b < 127; b++) x ^= card[i * FRAME + b];
    card[i * FRAME + 127] = x;
  }
}

// Checks a card the way a PS1 would read it. Returns { problems, saves: [{ name, data }] }.
function validateCard(card) {
  const problems = [];
  if (card.length !== CARD) problems.push(`card is ${card.length} bytes, not ${CARD}`);
  if (card.toString("ascii", 0, 2) !== "MC") problems.push("missing MC header");
  for (let i = 0; i < 16; i++) {
    let x = 0; for (let b = 0; b < 127; b++) x ^= card[i * FRAME + b];
    if (x !== card[i * FRAME + 127]) problems.push(`directory frame ${i} checksum wrong`);
  }
  const used = new Set(), saves = [];
  for (let i = 1; i < 16; i++) {
    if (card[i * FRAME] !== FIRST) continue;
    const size = card.readUInt32LE(i * FRAME + 4), n = size / BLOCK;
    const name = card.toString("latin1", i * FRAME + 10, i * FRAME + 30).replace(/\0.*$/, "");
    const chain = [i];
    let b = i;
    while (card.readUInt16LE(b * FRAME + 8) !== 0xffff) {
      b = card.readUInt16LE(b * FRAME + 8) + 1;
      if (b < 1 || b > 15 || chain.includes(b)) { problems.push(`${name}: broken chain`); break; }
      chain.push(b);
    }
    if (chain.length !== n) problems.push(`${name}: size says ${n} blocks, chain has ${chain.length}`);
    chain.forEach((blk, k) => {
      const want = k === 0 ? FIRST : k === chain.length - 1 ? LAST : MIDDLE;
      if (k > 0 && card[blk * FRAME] !== want) problems.push(`${name}: block ${blk} has state ${card[blk * FRAME].toString(16)}`);
      if (used.has(blk)) problems.push(`block ${blk} used twice`);
      used.add(blk);
    });
    saves.push({ name, blocks: chain, data: Buffer.concat(chain.map(blk => card.subarray(blk * BLOCK, (blk + 1) * BLOCK))) });
  }
  return { problems, saves };
}

module.exports = { CARD, BLOCK, FRAME, makeSaveData, makeCard, fixChecksums, validateCard };
