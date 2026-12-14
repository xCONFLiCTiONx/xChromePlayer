# xChromePlayer

A dark, YouTube-inspired local video library packaged as a Chrome extension. Videos remain on your computer; the extension reads them directly from a folder you choose.

## Current features

- Standalone Chrome popup window (no tabs or address bar).
- Choose a local media folder and recursively scan subfolders.
- Local video library with generated thumbnail previews.
- Home page, recently played, continue watching, search, and library filters.
- Playback progress and resume support.
- Local silent-intro skipping that decodes opening audio directly from the file and seeks past digital silence (with Undo).
- Local muted mid-video segment skipping (15+ seconds of pure digital silence, confirmed against raw audio before skipping so quiet movie scenes stay untouched).
- Local rolling-credits and end-credit-card detection with an on-screen skip action and a cancelable auto-skip countdown.
- Autoplay on launch and shuffle playback are independent settings.
- Sequential playback follows natural alphabetical path order when shuffle is off.
- No server, account, telemetry, analytics, or media uploads.

## Install in Chrome

1. Download or clone this repository.
2. Open \`chrome://extensions\`.
3. Enable **Developer mode**.
4. Select **Load unpacked**.
5. Choose the folder containing \`manifest.json\`.
6. Click the xChromePlayer extension icon to open its own application window.
7. Select **Add media folder** and choose the folder containing your videos.

The folder handle and library metadata are stored locally in IndexedDB. Chrome may require you to reselect the folder or grant access again after a browser restart or permission change.

## Playback notes

Chrome's built-in media engine supports common browser codecs. Some containers/codecs (for example certain MKV, AVI, or HEVC files) may not play even though they are indexed. Actual support depends on the codecs available in the installed Chrome/Windows build.

Chrome may block audible autoplay until the user has interacted with the player. If that happens, press Play once; subsequent playback and automatic next-video behavior can work normally.

## Settings

- **Autoplay on launch**: begin playing a library item when the app opens.
- **Shuffle playback**: randomize subsequent playback (and pick a random starting item when nothing is in progress).
- **Continue where I left off**: resume your most recently unfinished video from its saved position before continuing through the queue (including shuffled playback).

## Standalone App Shortcut (Windows)

Run `.build.ps1` after loading the unpacked extension from `%LOCALAPPDATA%\xExtensions\xChromePlayer` in `chrome://extensions`. The script deploys the extension and creates **xChromePlayer** Desktop and Start Menu shortcuts that launch the player maximized in its own standalone Chrome app window.

## Privacy

The extension has no network permissions. Audio-packet and video-frame analysis runs locally in the browser. It does not upload, copy, or modify source media files. The selected folder is accessed through Chrome's File System Access API after user permission.

## Development

Plain JavaScript, HTML, and CSS. No package manager, build step, external dependencies, or remote assets are required.

Load the repository root as an unpacked extension for development.
