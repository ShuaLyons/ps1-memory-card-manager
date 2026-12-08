// Automated tests for the PS1 Memory Card Manager.
// Run them with:  npm test
//
// Every card the manager saves is checked by validateCard() in tests/memcard.js,
// which is written independently of the manager's own code.

const { test, expect } = require("@playwright/test");
const fs = require("fs");
const m = require("./memcard");

const file = (name, buffer) => ({ name, mimeType: "application/octet-stream", buffer });

const FM = { name: "BASLUS-01411-YUGIOH", data: m.makeSaveData("YUGIOH FM TEST", 1, 1) };
const THPS = { name: "BASLUS-01066TH2CAR01", data: m.makeSaveData("THPS2 CAREER-TEST", 2, 2) };

// Show a card, like tapping its CARD 1 / CARD 2 label (on phones only one card shows at a time).
async function showSide(page, side) {
  await page.click(`#label-${side}`);
}

// Open a card file into a slot the way a person does: click its Open button, pick the file.
async function openCard(page, name, buffer, side = 0) {
  await showSide(page, side);
  const button = page.locator(`#insert-${side}:visible button, #info-${side} button`, { hasText: /^Open( card)?$/ }).first();
  const chooser = page.waitForEvent("filechooser");
  await button.click();
  await (await chooser).setFiles(file(name, buffer));
  await expect(page.locator(`#info-${side}`)).toContainText(name);
}

async function startEmpty(page, side) {
  await showSide(page, side);
  await page.locator(`#insert-${side} button`, { hasText: "Start empty card" }).click();
  await expect(page.locator(`#info-${side}`)).toContainText("15 of 15 blocks free");
}

async function selectBlock(page, side, block) {
  await showSide(page, side);
  await page.click(`#s${side}-${block}`);
}

async function saveCard(page, side) {
  await showSide(page, side);
  const downloadPromise = page.waitForEvent("download");
  await page.locator(`#info-${side} button`, { hasText: /^Save$/ }).click();
  const download = await downloadPromise;
  return { name: download.suggestedFilename(), bytes: fs.readFileSync(await download.path()) };
}

async function expectValid(bytes) {
  const v = m.validateCard(bytes);
  expect(v.problems, "card problems found by the independent validator").toEqual([]);
  return v;
}

test.beforeEach(async ({ page }, testInfo) => {
  testInfo.pageErrors = [];
  testInfo.externalRequests = [];
  page.on("pageerror", e => testInfo.pageErrors.push(e.message));
  page.on("request", r => {
    const u = r.url();
    if (!u.startsWith("http://localhost") && !u.startsWith("data:") && !u.startsWith("blob:")) testInfo.externalRequests.push(u);
  });
  page.on("dialog", d => { testInfo.pageErrors.push(`unexpected dialog: ${d.message()}`); d.dismiss(); });
  await page.goto("/");
});

test.afterEach(async ({}, testInfo) => {
  expect(testInfo.pageErrors, "page errors").toEqual([]);
  expect(testInfo.externalRequests, "requests to other websites").toEqual([]);
});

// ---------- opening ----------

test.describe("opening cards", () => {
  test("opens a card and lists its saves", async ({ page }) => {
    await openCard(page, "card.mcd", m.makeCard([FM, THPS]));
    await expect(page.locator("#toast-msg")).toContainText("Opened card.mcd");
    await expect(page.locator("#toast-msg")).toContainText("2 saves");
    await expect(page.locator("#info-0")).toContainText("12 of 15 blocks free");
    await expect(page.locator("#s0-1")).toHaveAttribute("aria-label", /YUGIOH FM TEST/);
  });

  test("follows a save stored in blocks that aren't next to each other", async ({ page }) => {
    await openCard(page, "card.mcd", m.makeCard([{ ...THPS, at: [6, 2] }]));
    await expect(page.locator("#s0-6")).toHaveAttribute("aria-label", /part 1 of 2/);
    await expect(page.locator("#s0-2")).toHaveAttribute("aria-label", /part 2 of 2/);
  });

  test("starts an empty card", async ({ page }) => {
    await startEmpty(page, 0);
    const { bytes } = await saveCard(page, 0);
    const v = await expectValid(bytes);
    expect(v.saves).toEqual([]);
  });
});

// ---------- copying ----------

test.describe("copying saves", () => {
  test("copies a save to another card unchanged", async ({ page }) => {
    await openCard(page, "a.mcd", m.makeCard([FM, THPS]));
    await startEmpty(page, 1);
    await selectBlock(page, 0, 2);                         // the 2-block THPS2 save
    await page.click("#b-copy");
    const { bytes } = await saveCard(page, 1);
    const v = await expectValid(bytes);
    expect(v.saves.map(s => s.name)).toEqual([THPS.name]);
    expect(v.saves[0].data.equals(THPS.data)).toBe(true);
  });

  test("copy all copies every save", async ({ page }) => {
    await openCard(page, "a.mcd", m.makeCard([FM, THPS]));
    await startEmpty(page, 1);
    await selectBlock(page, 0, 1);
    await page.click("#b-all");
    const { bytes } = await saveCard(page, 1);
    const v = await expectValid(bytes);
    expect(v.saves.map(s => s.name).sort()).toEqual([FM.name, THPS.name].sort());
  });

  test("refuses to copy onto a full card", async ({ page }) => {
    const full = m.makeCard(Array.from({ length: 15 }, (_, i) => ({ name: `BASLUS-00000FILL${String(i).padStart(2, "0")}`, data: m.makeSaveData(`FILL ${i}`, 1, i + 3) })));
    await openCard(page, "a.mcd", m.makeCard([FM]), 0);
    await openCard(page, "full.mcd", full, 1);
    await expect(page.locator("#info-1")).toContainText("0 of 15 blocks free");
    await selectBlock(page, 0, 1);
    await page.click("#b-copy");
    await expect(page.locator("#toast-msg")).toContainText("full");
  });
});

// ---------- delete, undelete, undo ----------

test.describe("deleting and undoing", () => {
  test("delete then undelete gives back the card byte for byte", async ({ page }) => {
    const original = m.makeCard([FM, THPS]);
    await openCard(page, "card.mcd", original);
    await selectBlock(page, 0, 2);
    await page.click("#b-del");
    await expect(page.locator("#s0-2")).toHaveAttribute("aria-label", /deleted save/);
    await page.click("#b-del");                        // same button undeletes
    await expect(page.locator("#toast-msg")).toContainText("Brought back");
    const { bytes } = await saveCard(page, 0);
    expect(bytes.equals(original)).toBe(true);
  });

  test("a deleted save is really gone from the saved card", async ({ page }) => {
    await openCard(page, "card.mcd", m.makeCard([FM, THPS]));
    await selectBlock(page, 0, 1);
    await page.click("#b-del");
    const { bytes } = await saveCard(page, 0);
    const v = await expectValid(bytes);
    expect(v.saves.map(s => s.name)).toEqual([THPS.name]);
  });

  test("undo reverses a delete", async ({ page }) => {
    const original = m.makeCard([FM, THPS]);
    await openCard(page, "card.mcd", original);
    await selectBlock(page, 0, 1);
    await page.click("#b-del");
    await page.click("#b-undo");
    const { bytes } = await saveCard(page, 0);
    expect(bytes.equals(original)).toBe(true);
  });
});

// ---------- export and import ----------

test.describe("exporting and importing single saves", () => {
  test("an exported save imports into another card unchanged", async ({ page }) => {
    await openCard(page, "a.mcd", m.makeCard([THPS]));
    await selectBlock(page, 0, 1);
    const downloadPromise = page.waitForEvent("download");
    await page.click("#b-export");
    const exported = fs.readFileSync(await (await downloadPromise).path());

    await startEmpty(page, 1);
    const chooser = page.waitForEvent("filechooser");
    await page.locator("#info-1 button", { hasText: /^Import$/ }).click();
    await (await chooser).setFiles(file(`${THPS.name}.mcs`, exported));
    await expect(page.locator("#info-1")).toContainText("13 of 15 blocks free");
    const { bytes } = await saveCard(page, 1);
    const v = await expectValid(bytes);
    expect(v.saves.map(s => s.name)).toEqual([THPS.name]);
    expect(v.saves[0].data.equals(THPS.data)).toBe(true);
  });
});

// ---------- refusing bad files ----------

test.describe("bad files", () => {
  test("explains a file that isn't a card or save", async ({ page }) => {
    await page.setInputFiles("#open-file", file("notes.txt", Buffer.from("hello")));
    await expect(page.locator("#toast-msg")).toContainText("isn’t a PS1 memory card or save file");
  });

  test("refuses a file that is far too big", async ({ page }) => {
    await page.setInputFiles("#open-file", file("huge.bin", Buffer.alloc(5 * 1024 * 1024)));
    await expect(page.locator("#toast-msg")).toContainText("too big");
  });

  test("survives random junk without crashing", async ({ page }) => {
    let seed = 3;
    const rand = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    for (let n = 0; n < 15; n++) {
      const junk = Buffer.from(Array.from({ length: 131072 }, () => Math.floor(rand() * 256)));
      if (n % 2) junk.write("MC", 0, "ascii");
      await page.goto("/");
      await page.setInputFiles("#open-file", file(`junk${n}.mcr`, junk));
      await page.waitForTimeout(50);
    }
  });
});

// ---------- security ----------

test.describe("security", () => {
  test("code hidden in a save's name or title is shown as text, not run", async ({ page }) => {
    const evil = {
      name: "BA<img src=x onerror=window.pwned=1>",
      data: m.makeSaveData("<img src=x onerror=window.pwned=2>", 1, 9),
    };
    await openCard(page, "card.mcd", m.makeCard([evil]));
    await selectBlock(page, 0, 1);
    await expect(page.locator("#bar")).toContainText("<img");
    expect(await page.evaluate(() => window.pwned)).toBeUndefined();
    expect(await page.locator("#bar img, #toast img").count()).toBe(0);
  });

  test("the page has a strict Content Security Policy", async ({ page }) => {
    const csp = await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute("content");
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("connect-src 'none'");
    expect(csp).not.toContain("unsafe-eval");
  });
});
