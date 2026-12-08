# PS1 Memory Card Manager

[![Tests](https://github.com/ShuaLyons/ps1-memory-card-manager/actions/workflows/tests.yml/badge.svg)](https://github.com/ShuaLyons/ps1-memory-card-manager/actions/workflows/tests.yml)

A free, open-source memory card manager for the **PlayStation (PS1)** that runs entirely in your web browser. Open two memory card files side by side, copy saves between them, bring back deleted saves, and move single saves in and out, on a screen styled after the PS1's own memory card manager.

**Use it here:** https://shualyons.github.io/ps1-memory-card-manager/

Nothing to install, it works on any computer or phone with a browser, and your memory cards never leave your device.

![Two memory cards side by side: save icons on the left and right, paint-splat Copy, Copy All, Delete, Export and Undo buttons in the middle, and the selected save's title in the bar below](screenshots/manager.jpg)

## Features

- **Two cards side by side,** like the PS1's memory card screen. Each save shows its animated icon, played at the PS1's own speed.
- **Copy** a save to the other card, or **Copy All** to copy every save at once (saves already on the other card are left alone). If the other slot is empty, it starts an empty card there for you.
- **Undelete:** when a PS1 deletes a save it only marks the blocks as free, so the data is usually still there. Deleted saves show up faded, and you can bring them back exactly as they were.
- **Delete** saves, and free up broken leftover blocks that no save points to.
- **Import and export single saves:** export a save as an `.mcs` file, and import `.mcs`, `.psv`, Action Replay and raw save files.
- **Undo** for every change (Ctrl+Z), plus a warning if you try to leave with unsaved changes.
- **Save details:** title (including Japanese titles), game code, region, size and the blocks it uses.
- **Links to save editors:** Forbidden Memories and Tony Hawk's Pro Skater 2 saves link straight to the [Forbidden Memories Save Editor](https://shualyons.github.io/fm-save-editor/) and the [THPS2 Save Editor](https://shualyons.github.io/thps2-save-editor/).
- **Keyboard support:** arrow keys move between blocks, and across to the other card. Enter selects and Delete deletes.
- **Works on a phone:** tap CARD1 or CARD2 to switch between the cards.

## Screenshots

| Opening a memory card | Bringing back a deleted save | A save with its own editor | On a phone |
| --- | --- | --- | --- |
| ![Two empty card slots, each offering to open a card or start an empty one](screenshots/start.jpg) | ![A faded deleted save selected, with the bar explaining it can be undeleted](screenshots/undelete.jpg) | ![A THPS2 save selected, with a link to the THPS2 Save Editor](screenshots/editor-link.jpg) | ![The manager on a phone-sized screen, showing one card](screenshots/phone.jpg) |

The screenshots use demo cards with made-up saves and original icons.

## How to use

1. **Close your emulator** so it isn't holding the memory card file, and **make a backup copy** of the file.
2. Open the manager and click **Open card** under CARD1, then pick your memory card file. To copy between two cards, open the second one under CARD2.
3. Click a save to select it. Its title and details appear in the bar at the bottom.
4. Use **COPY**, **COPY ALL**, **DELETE** (or **UNDELETE** for a deleted save), **EXPORT** and **UNDO** in the middle.
5. Click **Save** under the card you changed. Your edited memory card file downloads with the same name.
6. Put the new file in your emulator's memory card folder in place of the old one, then start the game and use its **Load** option. Don't load an emulator save state: states hold the old data from before your changes.

To import a single save, click **Import** under a card and pick the save file. If you pick a whole memory card file there instead, it opens as the other card so you can copy saves across. You can also drop files straight onto either card.

### Supported files

#### Memory cards

| Format | Used by |
| --- | --- |
| `.mcd` | DuckStation |
| `.mcr` | ePSXe, Mednafen, PCSX and others |
| `.srm` | RetroArch |
| `.mc`, `.bin` | Other emulators and raw card dumps |
| `.gme` | DexDrive |
| `.vmp` | PSP (opened as normal; saved as a standard `.mcr` card, because the PSP's signature isn't recreated) |

#### Single saves

| Format | Used by |
| --- | --- |
| `.mcs` | MemcardRex, PSXGameEdit and others. This is the format the manager exports. |
| `.psv` | PS3 |
| `.mcb`, `.mcx`, `.pda`, `.psx` | Action Replay, GameShark and Xploder |
| Raw saves | Files named after the save, like `BASLUS-01066…` |

## Use it offline

The manager is three files (`index.html`, `style.css` and `app.js`), so it works without an internet connection:

1. On this repository's main page, click the green **Code** button, then **Download ZIP**.
2. Unzip it somewhere easy to find, such as your desktop. Keep `index.html`, `style.css` and `app.js` together in the same folder.
3. Double-click `index.html` to open it in your browser. Everything works the same as the website.

The fonts are built into `style.css`, so it looks the same offline too. Download the ZIP again whenever there's an update.

## Is it safe?

- **Your files stay on your computer.** Everything happens in your browser. Nothing is uploaded, and the page doesn't load anything from other websites.
- **A strict Content Security Policy** stops the page from running any script but its own, or connecting anywhere.
- **It writes cards the way a PS1 does.** Every directory entry gets its checksum recalculated, and deleting marks blocks free the same way the console does.
- **It doesn't change what you didn't touch.** Opening a card and saving it without changes gives back the exact same file, DexDrive header included (PSP `.vmp` cards are the exception, see Limitations).
- **Every change can be undone,** and nothing is written until you click **Save**.

Even so, always keep a backup of your original memory card file.

## How it was tested

The manager was tested with hand-built memory cards and save files covering every supported format, including a save split across blocks that aren't next to each other, Japanese titles, one-, two- and three-frame icons, a save deleted by a PS1, a broken leftover block and a full card. Every card it saved was checked by a separate validator, written independently of the manager, that follows each save's chain of blocks and checks every checksum. Undelete was checked to give back the card byte for byte.

## Limitations

- **Undelete is cautious on purpose.** It only offers a deleted save when its blocks, links and size still fit together and no other deleted save claims the same blocks. A save whose blocks were partly reused by something newer isn't offered, rather than being brought back with mixed-up data.
- **Space from deleted saves is used last.** Copies and imports go into truly free blocks first, so deleted saves stay recoverable for as long as possible. If a copy has to use that space, the manager tells you which save can't be brought back any more.
- **PSP `.vmp` cards are saved as standard `.mcr` cards,** because the PSP's signature isn't recreated.
- **It doesn't edit what's inside a save.** For that, use a save editor for the game, like the two linked above.

## How it works

A PS1 memory card is 128 KB: 16 blocks of 8 KB. Block 0 is the directory, and blocks 1 to 15 hold saves.

| What | Where |
| --- | --- |
| Directory entries | Block 0, one 128-byte frame per block (frames 1 to 15) |
| In each entry | `+0x00` state, `+0x04` save size in bytes (first block only), `+0x08` next block in the chain (`0xFFFF` for the last), `+0x0A` save name such as `BASLUS-01066…`, `+0x7F` checksum (XOR of the other 127 bytes) |
| States | `0x51` first block, `0x52` middle block, `0x53` last block, `0xA0` free. Deleting a save changes these to `0xA1`, `0xA2` and `0xA3` and leaves the data alone, which is what makes undelete possible. |
| Save header | The first 512 bytes of a save's first block: `SC` marker, icon display flag (one, two or three frames), Shift-JIS title (`+0x04`), 16-colour palette (`+0x60`) and up to three 16x16 icon frames (`+0x80`) |

A save's name tells you its game and region: `BA` North America, `BE` Europe and `BI` Japan, followed by the game code (`SLUS-01066`) and an ID the game picks. Icons with two frames change every 16 frames of the PS1's 50 Hz clock, and icons with three every 11. DexDrive `.gme` files keep a copy of the directory's state and link bytes in their header, plus a comment per block; the manager keeps those in step when it saves.

## Automated tests

Automated end-to-end tests in the `tests` folder open the page in a real browser (desktop and phone sizes), open generated memory cards, make edits, save, and check the downloaded file with a separate checker written independently of the app. They also check that bad files are refused, that code hidden in save names never runs, and that the page never contacts other websites.

They run automatically on GitHub after every push (see the **Actions** tab). To run them yourself, install [Node.js](https://nodejs.org), then in this folder:

```
npm install
npx playwright install chromium
npm test
```

The site itself has no build step; `package.json` is only for the tests.

## Credits

- Memory card format: the [psx-spx](https://psx-spx.consoledev.net/) PlayStation documentation.
- Fonts: DotGothic16 by the DotGothic16 Project Authors and M PLUS Rounded 1c by the Rounded M+ Project Authors, under the SIL Open Font License (see [OFL.txt](OFL.txt)).
- The paint splats and the rest of the screen are original, drawn by code to match the look of the PS1's memory card screen. No Sony artwork is included.

Only facts about the file formats were taken from these sources. No code was copied from other memory card tools.

## Disclaimer

This is an unofficial fan-made tool. It is not affiliated with or endorsed by Sony Interactive Entertainment. PlayStation is a trademark of Sony Interactive Entertainment.

## License

The code is released under the [MIT License](LICENSE). The built-in fonts are under the SIL Open Font License (see [OFL.txt](OFL.txt)).

## AI disclosure

This project was built with AI assistance (Claude, by Anthropic). I decided what to build, researched the existing tools, and chose the design.
