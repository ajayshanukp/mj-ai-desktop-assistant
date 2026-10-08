# MJ AI 3.2.0

MJ is a Windows desktop voice assistant with a live Gemini voice connection, screen vision, memory, reminders, typed commands, system status, and optional computer controls.

## Install

1. Run `MJ AI Setup.exe`.
2. Open MJ, choose **Settings**, enter a Gemini API key, and select **Save keys**.
3. Allow microphone access, then choose **Start MJ**.
4. Turn on **Windows Computer Control** only when you want MJ to open apps, type, scroll, move the pointer, or control media.

The installer is not digitally signed. Windows Smart App Control may block an unsigned build even when malware scans are clean. A verified-publisher prompt requires a trusted code-signing certificate.

## Main features

- Gemini Live voice conversation with current text-input protocol and model fallback
- Five stable live voices, microphone/speaker selection, device tests and input-device recovery
- Default Windows browser integration; no embedded browser
- One-click screenshots with a local preview and active-session visual analysis
- App launching, accessibility-labelled controls, window management, atomic click-and-type, drag, pointer control, scrolling, media keys, and undo
- Safe file search/read/write/copy/move/rename/open tools restricted to standard user folders, with native confirmation for changes
- Renameable assistant identity in Settings; the dashboard, window title, voice persona, reminders, wake phrase, and confirmations update together
- Clipboard tools, monitor/cursor inspection, supported-display brightness, confirmed power actions, action audit, and Ctrl+Alt+Shift+S emergency stop
- Memory and past-conversation panels
- Reminders with Windows notifications
- CPU, memory, network, power, and app telemetry
- Protected API-key storage through Windows encryption
- Wake-word fallback that prevents MJ becoming silently stuck when browser speech recognition is unavailable

## Development

Requires Node.js 22 or newer.

```powershell
npm install
npm run verify
npm run dev
```

Create the Windows installer with:

```powershell
npm run dist:win
```

## Privacy and safety

MJ's local service listens only on `127.0.0.1`. API keys are protected by Electron `safeStorage` in the installed app and exchanged with the local service through a one-time session bootstrap rather than WebSocket URLs. Voice, typed prompts, explicitly captured screenshots, and explicitly approved clipboard text are sent to the selected AI provider to answer requests. Computer control is disabled unless the user enables it.

The interface and desktop-control implementation remain MJ. Product concepts were reviewed from user-supplied assistant projects, including MYRAA and Mark-LII. MJ does not bundle MYRAA's 3D graphics, videos, Python runtime, or unlicensed visual assets.
