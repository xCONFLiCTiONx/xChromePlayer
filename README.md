# xChromePlayer

A dark, YouTube-inspired local video library packaged as a Chrome extension. Videos remain on your computer; the extension reads them directly from a folder you choose.

## Current features

- Standalone Chrome popup window (no tabs or address bar).
- Choose a local media folder and recursively scan subfolders.
- Local video library with generated thumbnail previews.
- Home page, recently played, continue watching, search, and library filters.
- Playback progress and resume support.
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
- **Shuffle playback**: choose a random starting item and randomize subsequent playback.
- **Continue where I left off**: resume saved positions.

## Privacy

The extension has no network permissions. It does not upload, copy, or modify source media files. The selected folder is accessed through Chrome's File System Access API after user permission.

## Development

Plain JavaScript, HTML, and CSS. No package manager, build step, external dependencies, or remote assets are required.

Load the repository root as an unpacked extension for development.
