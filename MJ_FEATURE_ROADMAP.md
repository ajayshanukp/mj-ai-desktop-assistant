# MJ capability roadmap

This roadmap separates verified features from planned work. “Jarvis-like” means fast,
contextual and controllable; it does not mean claiming fictional abilities.

## Shipped in v2.2

- Native Gemini voice conversation; later releases narrowed the picker to five stable Live voices.
- Microphone and speaker selection, one-click microphone level test, and speaker tone test.
- Apply-and-reconnect for voice and microphone changes.
- Short audio packets for lower voice latency and interruption handling.
- Provider session resumption plus context-window compression.
- Explicit multi-display Screen Share, pause/stop, compact preview and no automatic saving.
- Precision coordinate grid on the exact frame sent to the model.
- Atomic move-and-click on the selected display, including negative monitor coordinates and DPI scaling.
- Fresh-frame requirement before pointer actions and a post-action frame before the next decision.
- Default Windows browser opening, app/folder launching, typing, approved shortcuts, scrolling and media keys.
- Computer Control master switch, bounded action inputs, protected IPC, local encrypted API-key storage.
- Persistent memory panel, conversation summaries, reminders, system telemetry and undo for supported actions.
- Reactive voice core, waveform, live colour theming and reduced-motion mode.

## Shipped in v2.3

- Grounded Google Search for current questions, answered inside MJ instead of automatically opening Chrome.
- Strict browser-intent routing: the PC browser opens only for explicit open/show/navigate or web-media requests.
- Stronger evidence rules for news and changing facts, including source freshness and honest uncertainty.
- Curated HTTPS/keyless public-data providers, city geocoding and USGS earthquake data.
- Unknown, unavailable and mismatched API requests now fail clearly instead of returning unrelated data.
- Hidden local administration console for response style, evidence mode, proactive alerts and an editable trigger phrase.
- Manual standby fallback on Windows runtimes without local wake-word support; wake by typed command or the voice core.
- Screen frames and microphone audio stop leaving the app while MJ is in either manual or wake-word standby.

## Shipped in v3.0

- Generated runtime protocol that reports only capabilities available in the current session.
- Recallable local memory: a compact core stays in context while the full store is searched on demand.
- Real two-model session-summary fallback with a deterministic offline summary fallback.
- Explicit states for optional providers, desktop control, screen vision and unavailable power actions.
- Installer and Windows shortcut names simplified to `MJ AI` and `MJ AI Setup.exe`.

## Shipped in v3.0.1

- Voice continues while MJ is minimized or controlling another application.
- Push-to-talk no longer re-mutes during listening/thinking/speaking transitions.
- Automatic fallback when the selected microphone disconnects.
- Ordered PCM playback with visible speaker-error diagnostics.
- Exact-match sleep/exit commands to prevent accidental standby.
- Screen-source display-ID fallback for affected Windows capture configurations.
- Accessibility-assisted control discovery and atomic click-and-type.

## Shipped in v3.0.2

- Standby-only wake-word recognition so active voice sessions keep exclusive microphone capture.
- Audio playback recovery that returns MJ to listening after a Windows speaker failure.
- Paused-share enforcement and a more practical recent-frame window for screen-guided controls.

## Shipped in v3.1.0

- MYRAA-informed, native MJ desktop capability expansion without its graphical/3D assets or Python runtime.
- Approved-folder file search, recent-file discovery, metadata, text reading, confirmed changes, Recycle Bin deletion, and undo for supported operations.
- Accessibility-label activation, visible-window management, mouse drag, clipboard tools, monitor/cursor inspection and supported-display brightness.
- Native human confirmation for file changes, window closing, clipboard clearing, and lock/sleep/restart/shutdown.
- Redacted local action audit and global Ctrl+Alt+Shift+S emergency stop.

## Next reliability layer

- Focus verification before typing; refuse when the intended field is not focused.
- OCR fallback for canvas, games and inaccessible apps.
- Hover, selection and scroll-container targeting.
- After-action assertions with retry limits and a visible cancel button.
- Per-action confirmation cards for send, submit, purchase and security changes.
- A durable undo journal covering file moves, renames, creates, writes and reversible settings.

## Voice and conversation

- AudioWorklet capture in place of the deprecated ScriptProcessor fallback.
- Calibrated noise gate, echo test and input/output latency report.
- Optional push-to-talk and an always-visible mute indicator.
- Wake-word engine that runs locally without browser SpeechRecognition.
- User-controlled affective dialog and proactive-audio modes where the selected model supports them.
- Custom pronunciation vocabulary, speaker recognition and conversation profiles.
- Voice preview clips that do not require reconnecting the live conversation.

## Vision and browser control

- Consent-scoped OCR and accessibility snapshots.
- Browser automation adapter for Chrome, Edge and Firefox with tab selection and DOM targets.
- Page load/wait conditions, downloads, YouTube playback and navigation state.
- Webcam vision as a separate permission, never coupled to screen sharing.
- Region sharing and privacy masks for notifications, passwords and selected applications.
- Visual history limited to the current task, with a clear delete control.

## Files, knowledge and creation

- User-picked folders with per-folder read/write permission.
- File search, preview, summarization and questions over PDF, Office documents, images and code.
- Safe create/copy/move/rename/trash operations with conflict handling and undo.
- Code review and project tasks in an isolated workspace.
- Rich visual source cards for web, news, research, prices and comparisons.
- Weather, calendar, tasks, email and messaging through explicit connectors and confirmation.

## Automation and extensibility

- Signed plugin manifest, declared permissions and sandboxed plugin process.
- Plugin enable/disable, logs, version compatibility and safe uninstall.
- Multi-step task planner with a visible plan, progress, cancel and per-step audit trail.
- Native scheduled reminders and optional background topic monitoring.
- Phone dashboard with encrypted pairing, revocation and local-network-only default.
- Startup health check, crash recovery, automatic diagnostics export and opt-in updates.

## Packaging and security

- Authenticode code signing to prevent “unknown publisher” blocks.
- Reproducible builds, dependency lock verification and software bill of materials.
- Installer rollback and clean upgrade tests.
- No secrets in URLs or logs; migrate live authentication to short-lived tokens.
- Threat-model review for prompt injection, desktop automation and external communication.
- Automated Windows 10/11 tests across multiple display scales and audio-device combinations.

## Design references

- Gemini Live API capabilities and session-management documentation.
- Electron desktop capture and security documentation.
- Microsoft Windows UI Automation documentation.
- Mark-LII was reviewed as a feature reference only. Its CC BY-NC 4.0 license means its
  implementation should not be copied into a generally distributable MJ build.
