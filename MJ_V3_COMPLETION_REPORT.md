# MJ AI 3.2.0 completion report

## Upgrade basis

Mark-LV was reviewed as a product and architecture reference. MJ's implementation remains
independent: no Mark-LV source code or assets were copied. This is required because Mark-LV is
published under CC BY-NC 4.0 and MJ may later be distributed beyond strictly personal use.

## Architecture map

1. `electron-main.cjs` — trusted Windows integration, protected secrets, screen capture and bounded desktop actions.
2. `src/App.tsx` — responsive command-center interface, settings, diagnostics, memory and session panels.
3. `src/hooks/useLiveSession.ts` — microphone/audio lifecycle, reconnect, screen-frame flow, typed commands and client-side tools.
4. `server.ts` — loopback-only service, live-model connection, grounded search, server tools and session bootstrap.
5. `core/mjProtocol.ts` — generated identity, capability truth and runtime context.
6. `memoryManager.ts` / `conversationManager.ts` — persistent facts, recall search, session summaries and offline fallback.

## Implemented in 3.0

- Runtime capability awareness with `available`, `disabled` and `unavailable` states.
- Core-memory prompt plus searchable full-memory index and `recallMemory` tool.
- Five stable voice choices with Charon as the safe fallback.
- Context-preserving reconnect and a two-model live-session ladder with cooldowns.
- Correct two-model session-summary fallback instead of retrying one model repeatedly.
- Optional in-window push-to-talk: hold Ctrl+Space; releasing mutes the microphone.
- One-time local bootstrap tokens so provider API keys are not included in WebSocket URLs.
- Safer optional-provider instructions and explicit user-intent routing.
- Installer output is `MJ AI Setup 3.2.0.exe`; the installed product remains `MJ AI`, while the assistant's visible and spoken name can be changed in Settings.
- Existing MJ memories, keys, conversations and settings remain in the same Windows data folder during upgrade.

## Reliability fixes in 3.0.1

- MJ voice playback continues while its window is minimized or another app is active.
- Push-to-talk no longer re-mutes the microphone when MJ changes between listening, thinking and speaking.
- A disconnected microphone automatically falls back to an available Windows input and reconnects.
- PCM playback is ordered through one resilient queue and reports speaker failures visibly.
- Microphone capture now prefers AudioWorklet off the UI thread, with compatibility fallback for older runtimes.
- Sleep and shutdown phrases require an exact command, preventing accidental standby during normal sentences.
- Screen selection tolerates Windows capture sources that omit a display ID.
- Accessibility-assisted control discovery improves button and text-field targeting.
- Atomic click-and-type reduces wrong-window typing failures and remains undoable.

## Reliability fixes in 3.0.2

- Wake-word recognition now runs only while MJ is in standby, preventing the secondary Windows recognizer from competing with the live microphone during conversation.
- Voice playback failures now restore the listening state instead of leaving the interface stuck on speaking.
- Screen control explicitly rejects paused shares and accepts a recent five-second frame to reduce false stale-frame failures during model/tool latency.

## MYRAA-informed desktop expansion in 3.1.0

- Reviewed the user-supplied MYRAA 1.5.2 source and integrated compatible non-graphical capability ideas into MJ's existing Electron security boundary.
- Added bounded file listing, name search, recent files, metadata, text reading, confirmed text writing, copying, moving, renaming, opening, and Recycle Bin deletion.
- File access is restricted to Desktop, Documents, Downloads, Pictures, Music, and Videos; UNC paths, escapes through symbolic links, binaries, and oversized text reads are rejected.
- Added accessibility-label activation, visible-window inventory/control, screen drag, cursor/monitor inspection, clipboard actions, supported-display brightness, and confirmed Windows power actions.
- Added a local redacted desktop-action audit and a global Ctrl+Alt+Shift+S emergency stop that disables control and screen sharing.
- MJ's base product and command-center interface remain intact. MYRAA 3D models, videos, graphical assets, and its Python runtime were deliberately not bundled.

## Assistant identity in 3.2.0

- Settings now includes one assistant-name control with validation and local persistence.
- Changing the name updates the dashboard, monogram, window title, accessibility labels, reminders, confirmations, wake phrase, and voice-session identity.
- The installed product and data directory remain `MJ AI` so updates do not split or lose existing settings.

## Existing features retained

- Live voice, interruption handling and reactive audio visuals.
- Typed commands, memory panel, session summaries, reminders and system telemetry.
- Default-PC-browser opening only for explicit open/show requests.
- Opt-in multi-display screen sharing with pause, preview and coordinate-grounded control.
- App/folder launch, typing, approved shortcuts, media control, scrolling, pointer control and undo for supported actions.
- Encrypted local key storage in the installed Windows app.

## Verification

- TypeScript checks: passed.
- Production web and server build: passed.
- Automated tests: 19 passed, 0 failed.
- Local production service and protected session-bootstrap request: passed.
- Installer package contents and embedded SHA-256 integrity check: verified (`electron-main.cjs`, desktop file service, screen sharing, UI, server and audio input present).
- Microsoft Defender custom scan of the final installer: no threats found.

## Honest limits

- The installer is not Authenticode-signed. Windows Smart App Control can still block it as an unknown publisher.
- Full voice replies require a valid Gemini API key and internet access.
- Push-to-talk is active while the MJ window has keyboard focus; a system-wide native keyboard hook is not included.
- Power actions are available only after a native confirmation button; purchases, security-setting changes and silent access to private browser tabs remain deliberately unavailable.
- Remote phone control, webcam vision and executable third-party plugins are not included because they require a separate permission, threat-model and pairing layer.
