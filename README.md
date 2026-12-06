# Screen Tools

A small Windows app that takes over any of your screens: **blank** it, **freeze** it, or **show an image** on it. Then give it back with one click.

<img src="docs/screenshot.png" width="420" alt="Screen Tools with Screen 2 blanked">

## Using it

1. **Choose a screen** at the top. The map matches how your monitors are arranged, and **Identify** flashes each screen's number on the screen itself. Number keys `1`–`9` also select a screen.
2. Pick an action:
   - **Blank**: the screen goes black.
   - **Freeze**: holds whatever is showing right now, until you restore it.
   - **Image**: shows a picture from your library, using either **Fit** (the whole image, with black bars if the shape differs) or **Fill** (covers the screen, with the edges cropped).
3. To give the screen back, use the button in the same tile (**Unblank screen**, **Unfreeze screen** or **Hide image**) or **Restore screen** in the bar at the bottom. **Restore all** gives back every screen.

Each screen is independent, so screen 2 can be blank while screen 3 shows an image. Screen Tools remembers the image and fit you last used for each screen.

If you take over the screen Screen Tools itself is on, it asks first, because the window will be hidden. Get it back with:

| Shortcut | What it does |
| --- | --- |
| `Esc` | Restore the screen you're looking at |
| `Ctrl+Alt+R` | Restore every screen (works from anywhere) |
| `Ctrl+Alt+B` | Blank the selected screen (press again to restore) |
| `Ctrl+Alt+F` | Freeze the selected screen (press again to restore) |
| `Ctrl+Alt+I` | Show the chosen image on the selected screen (press again to restore) |

**Image library:** images you add are copied to `%APPDATA%\Screen Tools\images`, so they keep working if the originals are moved or deleted. Supported formats are PNG, JPG, WebP, BMP and GIF (animated GIFs play).

To tidy the library, drag images into any order, or use **Sort** to order them by name, newest or oldest. Right-click an image (or press the menu key) to show it, rename it, move it earlier or later, or remove it.

**Settings** (the sliders icon at the top right): start with Windows (off by default), fade transitions, shortcuts, the image folder, help and updates.

**Reporting a problem:** go to **Settings → Help → Copy diagnostics** and paste the result into your message. It includes your version, Windows version, screen layout, settings, image names (not the images themselves) and the recent log. The log lives in `%APPDATA%\Screen Tools\logs` and is kept for 7 days.

Closing the window quits the app and restores every screen.

## Installing

Download `Screen-Tools-Setup-<version>.exe` from the [latest release](https://github.com/bobchomp/screentools/releases/latest). The installer's first page asks whether to install for **anyone who uses this computer** (needs admin) or **only for me**.

The app isn't code-signed, so Windows SmartScreen may show "Windows protected your PC". Click **More info → Run anyway**.

## Updates

Screen Tools checks GitHub Releases as soon as it opens, and every 4 hours after that.

- **Found when it opens:** the update is required. A window that can't be closed shows the download, then Screen Tools installs it and reopens by itself, with any taken-over screens restored first. If GitHub can't be reached (no internet, venue Wi-Fi) the app opens as normal. If the download fails, you can **Try again** or **Continue without updating**; the update will be required again next time.
- **Found while you're using it:** it downloads in the background, and a **Restart to update** button appears in the top bar. It installs when you click that or quit, so a live event is never interrupted.

After an update, a **What's new** window shows once, listing what changed. You can see it again any time from **Settings → Help → What's new**. The notes come from [`CHANGELOG.md`](CHANGELOG.md): every noticeable change gets a plain-English line under `## Unreleased`.

### Making a release

1. Open **Actions → Release → Run workflow** on GitHub. You can add release notes; if you leave them blank, the release lists the changes since the last one.
2. The workflow:
   1. sets the version to today's date (UTC) as `YYYY.MMDD.N`, for example `2026.1201.1`, then `2026.1201.2` for a second release that day (January 5th is `2026.105.1`, because version numbers can't start with a zero);
   2. turns the changelog's `Unreleased` section into that version and builds the Windows installer;
   3. **installs it on a Windows machine and tests it** with `tests/smoke.js`: the window, the Poppins font, What's new, the library, Blank, Image and Freeze covering the whole screen, Freeze showing the right picture within half a second, nothing flashing on screen as Freeze appears (`tests/flash-probe.js`, which watches a screen pixel while it happens), the watchdog, Copy diagnostics and the log. Screenshots from the test are kept with the run;
   4. only if every check passes, creates the GitHub Release `vYYYY.MMDD.N` and commits the updated `CHANGELOG.md` back to `main`.

   If the test fails, nothing is published, and your installed copies are unaffected.

Installed copies update themselves from that release. Nothing runs automatically on push.

## Development

Requires Node.js 22.

```bash
npm install
npm start
```

Running from source disables auto-update. To build an installer locally on Windows, run `npm run dist`; the result goes in `dist/`.

`npm test` runs the end-to-end test against the source, using a throwaway profile so your real settings and library aren't touched. To test an installed copy instead:

```bash
node tests/smoke.js --exe "C:\Users\<you>\AppData\Local\Programs\Screen Tools\Screen Tools.exe"
```

### Layout

```
src/main/       Electron main process
  main.js       windows, IPC, shortcuts, display handling
  overlays.js   full-screen takeover windows (kept ready, hidden, for every screen) + screen capture for Freeze
  library.js    image library (safe copies + thumbnails)
  store.js      settings in %APPDATA%\Screen Tools\settings.json
  updater.js    electron-updater wiring (GitHub Releases)
  logger.js     log files in %APPDATA%\Screen Tools\logs
  changelog.js  reads CHANGELOG.md for "What's new"
src/renderer/   control window UI (HTML/CSS/JS, Poppins bundled)
src/overlay/    what appears on a taken-over screen, and the Identify badge
build/          installer icon
tests/          end-to-end test (smoke.js) and its test images
scripts/        changelog helper used by the release workflow
CHANGELOG.md    plain-English release notes, shown in the app
.github/workflows/release.yml   manual release workflow (build → test on Windows → publish)
```

Poppins is bundled under the SIL Open Font License (`src/renderer/fonts/OFL.txt`).
