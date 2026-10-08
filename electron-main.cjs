const {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  shell,
  clipboard,
  session,
  desktopCapturer,
  screen,
  Notification,
  globalShortcut,
  safeStorage,
  powerMonitor,
  net: electronNet,
} = require('electron');
const { execFile, spawn } = require('child_process');
const path = require('path');
const http = require('http');
const fs = require('fs');
const os = require('os');

const PORT = 32145;
const { createScreenShareController } = require('./desktop-screen-share.cjs');
const { createDesktopFileService } = require('./mj-desktop-files.cjs');
const screenShare = createScreenShareController({ desktopCapturer, screen });
function isLocalPage(url) {
  try { return new URL(url).origin === `http://127.0.0.1:${PORT}`; } catch { return false; }
}
function requireMainFrame(event) {
  if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== event.sender.mainFrame || !isLocalPage(event.senderFrame.url)) {
    throw new Error('Only the MJ desktop window can request screen sharing.');
  }
}
ipcMain.handle('mj:screen-list', event => { requireMainFrame(event); return screenShare.list(); });
ipcMain.handle('mj:screen-start', (event, id) => { requireMainFrame(event); return screenShare.start(String(id)); });
ipcMain.handle('mj:screen-frame', (event, token) => { requireMainFrame(event); return screenShare.frame(token); });
ipcMain.handle('mj:screen-stop', (event, token) => { requireMainFrame(event); screenShare.stop(token); });
ipcMain.handle('mj:screen-pause', (event, token, paused) => { requireMainFrame(event); screenShare.pause(token, paused); });

let mainWindow = null;
let serviceStarted = false;
let computerControlEnabled = false;
let desktopFiles = null;
let assistantDisplayName = 'MJ';
const reversibleActions = [];

function normalizeAssistantName(value) {
  const clean = String(value ?? '')
    .normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 32);
  return clean && /[\p{L}\p{N}]/u.test(clean) ? clean : 'MJ';
}

const CLIPBOARD_CHARACTER_LIMIT = 12000;
const PROTECTED_SECRETS_FILE = 'protected-secrets.json';
const allowedSecretNames = new Set([
  'geminiApiKey',
  'grokApiKey',
  'groqApiKey',
  'openaiApiKey',
  'telegramBotToken',
]);
const quickControlMessages = new Map([
  ['volume_up', 'Raised the system volume.'],
  ['volume_down', 'Lowered the system volume.'],
  ['volume_mute', 'Toggled system mute.'],
  ['media_play_pause', 'Toggled media playback.'],
  ['media_next', 'Skipped to the next media item.'],
  ['media_previous', 'Returned to the previous media item.'],
  ['show_desktop', 'Showed the desktop.'],
  ['task_view', 'Opened Task View.'],
]);

function pushUndo(action) {
  reversibleActions.push(action);
  if (reversibleActions.length > 20) reversibleActions.shift();
}

function recordAudit(action, details = {}) {
  try {
    const safeDetails = Object.fromEntries(Object.entries(details).map(([key, value]) => {
      if (/text|content|password|secret|token|key/i.test(key)) return [key, '[redacted]'];
      return [key, value];
    }));
    const entry = JSON.stringify({ timestamp: new Date().toISOString(), action, details: safeDetails });
    fs.appendFileSync(path.join(app.getPath('userData'), 'desktop-action-audit.jsonl'), `${entry}\n`, 'utf8');
  } catch {}
}

async function confirmUserAction({ title, detail, action }) {
  const result = await dialog.showMessageBox(mainWindow || undefined, {
    type: 'warning',
    title: `${assistantDisplayName} confirmation required`,
    message: title,
    detail,
    buttons: ['Cancel', action || 'Allow once'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  });
  return result.response === 1;
}

function getDesktopFiles() {
  if (desktopFiles) return desktopFiles;
  const roots = {
    desktop: app.getPath('desktop'),
    documents: app.getPath('documents'),
    downloads: app.getPath('downloads'),
    pictures: app.getPath('pictures'),
    music: app.getPath('music'),
    videos: app.getPath('videos'),
  };
  desktopFiles = createDesktopFileService({
    roots,
    defaultRoot: roots.documents,
    shell,
    confirm: confirmUserAction,
    recordAudit,
    pushUndo,
  });
  return desktopFiles;
}

function takeCpuSample() {
  return os.cpus().reduce((sample, cpu) => {
    const total = Object.values(cpu.times).reduce((sum, value) => sum + value, 0);
    sample.idle += cpu.times.idle;
    sample.total += total;
    return sample;
  }, { idle: 0, total: 0 });
}

let previousCpuSample = takeCpuSample();
let secretWriteQueue = Promise.resolve();

// Optional troubleshooting mode for older, remote-session, or unstable-GPU PCs.
if (process.env.MJ_SOFTWARE_RENDERING === '1') app.disableHardwareAcceleration();

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) app.quit();

// Keep upgrades attached to the data created by earlier "MJ AI Voice Assistant"
// releases even though the visible product name is now simply "MJ AI".
if (process.env.MJ_DESKTOP_TEST !== '1') {
  app.setPath('userData', path.join(app.getPath('appData'), 'MJ AI Voice Assistant'));
}

function runPowerShell(action, values = {}) {
  const automationScript = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class MJWin32 {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out MJPoint point);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr handle, int command);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr handle);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr handle, uint message, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, int data, UIntPtr extraInfo);
  [DllImport("user32.dll")] public static extern void keybd_event(byte virtualKey, byte scanCode, uint flags, UIntPtr extraInfo);
}
[StructLayout(LayoutKind.Sequential)] public struct MJPoint { public int X; public int Y; }
'@
function Send-MJVirtualKey([byte]$virtualKey) {
  [MJWin32]::keybd_event($virtualKey, 0, 0, [UIntPtr]::Zero)
  [MJWin32]::keybd_event($virtualKey, 0, 2, [UIntPtr]::Zero)
}
function Send-MJWindowsChord([byte]$virtualKey) {
  [MJWin32]::keybd_event(0x5B, 0, 0, [UIntPtr]::Zero)
  [MJWin32]::keybd_event($virtualKey, 0, 0, [UIntPtr]::Zero)
  [MJWin32]::keybd_event($virtualKey, 0, 2, [UIntPtr]::Zero)
  [MJWin32]::keybd_event(0x5B, 0, 2, [UIntPtr]::Zero)
}
$action = $env:MJ_ACTION
if ($action -eq 'move') { [MJWin32]::SetCursorPos([int]$env:MJ_X, [int]$env:MJ_Y) | Out-Null }
elseif ($action -eq 'click') { [MJWin32]::mouse_event(2,0,0,0,[UIntPtr]::Zero); [MJWin32]::mouse_event(4,0,0,0,[UIntPtr]::Zero) }
elseif ($action -eq 'double_click') { 1..2 | ForEach-Object { [MJWin32]::mouse_event(2,0,0,0,[UIntPtr]::Zero); [MJWin32]::mouse_event(4,0,0,0,[UIntPtr]::Zero); Start-Sleep -Milliseconds 80 } }
elseif ($action -eq 'right_click') { [MJWin32]::mouse_event(8,0,0,0,[UIntPtr]::Zero); [MJWin32]::mouse_event(16,0,0,0,[UIntPtr]::Zero) }
elseif ($action -eq 'scroll') { [MJWin32]::mouse_event(2048,0,0,[int]$env:MJ_DELTA,[UIntPtr]::Zero) }
elseif ($action -eq 'drag') {
  [MJWin32]::SetCursorPos([int]$env:MJ_X, [int]$env:MJ_Y) | Out-Null
  Start-Sleep -Milliseconds 80
  [MJWin32]::mouse_event(2,0,0,0,[UIntPtr]::Zero)
  $steps = 16
  1..$steps | ForEach-Object {
    $x = [int]$env:MJ_X + (([int]$env:MJ_X2 - [int]$env:MJ_X) * $_ / $steps)
    $y = [int]$env:MJ_Y + (([int]$env:MJ_Y2 - [int]$env:MJ_Y) * $_ / $steps)
    [MJWin32]::SetCursorPos($x, $y) | Out-Null
    Start-Sleep -Milliseconds 12
  }
  [MJWin32]::mouse_event(4,0,0,0,[UIntPtr]::Zero)
}
elseif ($action -eq 'keys') { [System.Windows.Forms.SendKeys]::SendWait($env:MJ_KEYS) }
elseif ($action -eq 'volume_up') { Send-MJVirtualKey 0xAF }
elseif ($action -eq 'volume_down') { Send-MJVirtualKey 0xAE }
elseif ($action -eq 'volume_mute') { Send-MJVirtualKey 0xAD }
elseif ($action -eq 'media_play_pause') { Send-MJVirtualKey 0xB3 }
elseif ($action -eq 'media_next') { Send-MJVirtualKey 0xB0 }
elseif ($action -eq 'media_previous') { Send-MJVirtualKey 0xB1 }
elseif ($action -eq 'show_desktop') { Send-MJWindowsChord 0x44 }
elseif ($action -eq 'task_view') { Send-MJWindowsChord 0x09 }
elseif ($action -eq 'activate_app') {
  $shell = New-Object -ComObject WScript.Shell
  $deadline = [DateTime]::UtcNow.AddSeconds(5)
  $activated = $false
  while (-not $activated -and [DateTime]::UtcNow -lt $deadline) {
    $activated = $shell.AppActivate($env:MJ_APP)
    if (-not $activated) { Start-Sleep -Milliseconds 150 }
  }
  if (-not $activated) { throw "Opened the app but could not verify that its window is in front: $($env:MJ_APP)" }
  Write-Output 'foreground'
}
elseif ($action -eq 'inspect_ui') {
  Add-Type -AssemblyName UIAutomationClient
  $handle = [MJWin32]::GetForegroundWindow()
  if ($handle -eq [IntPtr]::Zero) { throw 'Windows has no foreground application.' }
  $root = [System.Windows.Automation.AutomationElement]::FromHandle($handle)
  if (-not $root) { throw 'The active application does not expose accessibility controls.' }
  $found = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  $items = New-Object System.Collections.Generic.List[object]
  foreach ($element in $found) {
    if ($items.Count -ge 100) { break }
    try {
      if ($element.Current.IsPassword) { continue }
      $name = [string]$element.Current.Name
      $rect = $element.Current.BoundingRectangle
      if ([string]::IsNullOrWhiteSpace($name) -or $rect.IsEmpty -or $rect.Width -lt 2 -or $rect.Height -lt 2) { continue }
      $items.Add([PSCustomObject]@{
        name = $name.Substring(0, [Math]::Min(120, $name.Length))
        type = ([string]$element.Current.ControlType.ProgrammaticName).Replace('ControlType.', '')
        x = [Math]::Round($rect.X)
        y = [Math]::Round($rect.Y)
        width = [Math]::Round($rect.Width)
        height = [Math]::Round($rect.Height)
        enabled = [bool]$element.Current.IsEnabled
      })
    } catch {}
  }
  [PSCustomObject]@{ window = [string]$root.Current.Name; controls = $items } | ConvertTo-Json -Compress -Depth 4
}
elseif ($action -eq 'uia_action') {
  Add-Type -AssemblyName UIAutomationClient
  $handle = [MJWin32]::GetForegroundWindow()
  $root = [System.Windows.Automation.AutomationElement]::FromHandle($handle)
  if (-not $root) { throw 'The active application does not expose accessibility controls.' }
  $wanted = [string]$env:MJ_LABEL
  $all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  $element = $all | Where-Object { -not $_.Current.IsPassword -and $_.Current.IsEnabled -and $_.Current.Name -ieq $wanted } | Select-Object -First 1
  if (-not $element) { $element = $all | Where-Object { -not $_.Current.IsPassword -and $_.Current.IsEnabled -and $_.Current.Name -like "*$wanted*" } | Select-Object -First 1 }
  if (-not $element) { throw "No accessible control matched: $wanted" }
  $requestedAction = [string]$env:MJ_UI_ACTION
  if ($requestedAction -eq 'focus') { $element.SetFocus() }
  elseif ($requestedAction -eq 'toggle') {
    $pattern = $null
    if (-not $element.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$pattern)) { throw 'The matched control cannot be toggled.' }
    $pattern.Toggle()
  }
  elseif ($requestedAction -eq 'expand') {
    $pattern = $null
    if (-not $element.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pattern)) { throw 'The matched control cannot be expanded.' }
    $pattern.Expand()
  }
  else {
    $pattern = $null
    if ($element.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) { $pattern.Invoke() }
    else {
      $rect = $element.Current.BoundingRectangle
      if ($rect.IsEmpty) { throw 'The matched control has no clickable bounds.' }
      [MJWin32]::SetCursorPos([int]($rect.X + $rect.Width / 2), [int]($rect.Y + $rect.Height / 2)) | Out-Null
      [MJWin32]::mouse_event(2,0,0,0,[UIntPtr]::Zero); [MJWin32]::mouse_event(4,0,0,0,[UIntPtr]::Zero)
    }
  }
  Write-Output $element.Current.Name
}
elseif ($action -eq 'cursor_position') {
  $point = New-Object MJPoint
  [MJWin32]::GetCursorPos([ref]$point) | Out-Null
  [PSCustomObject]@{ x = $point.X; y = $point.Y } | ConvertTo-Json -Compress
}
elseif ($action -eq 'list_windows') {
  @(Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle } | ForEach-Object {
    [PSCustomObject]@{ title = $_.MainWindowTitle; process = $_.ProcessName; pid = $_.Id }
  }) | ConvertTo-Json -Compress
}
elseif ($action -eq 'window_control') {
  $wanted = [string]$env:MJ_WINDOW
  if ($wanted) { $process = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and ($_.MainWindowTitle -like "*$wanted*" -or $_.ProcessName -like "*$wanted*") } | Select-Object -First 1 }
  else { $foreground = [MJWin32]::GetForegroundWindow(); $process = Get-Process | Where-Object { $_.MainWindowHandle -eq $foreground } | Select-Object -First 1 }
  if (-not $process) { throw 'The requested window was not found.' }
  $windowAction = [string]$env:MJ_WINDOW_ACTION
  if ($windowAction -eq 'minimize') { [MJWin32]::ShowWindowAsync($process.MainWindowHandle, 6) | Out-Null }
  elseif ($windowAction -eq 'maximize') { [MJWin32]::ShowWindowAsync($process.MainWindowHandle, 3) | Out-Null }
  elseif ($windowAction -eq 'restore') { [MJWin32]::ShowWindowAsync($process.MainWindowHandle, 9) | Out-Null }
  elseif ($windowAction -eq 'switch') { [MJWin32]::ShowWindowAsync($process.MainWindowHandle, 9) | Out-Null; [MJWin32]::SetForegroundWindow($process.MainWindowHandle) | Out-Null }
  elseif ($windowAction -eq 'close') { [MJWin32]::PostMessage($process.MainWindowHandle, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null }
  else { throw "Unsupported window action: $windowAction" }
  Write-Output $process.MainWindowTitle
}
elseif ($action -eq 'brightness') {
  $level = [Math]::Max(0, [Math]::Min(100, [int]$env:MJ_LEVEL))
  $methods = Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightnessMethods -ErrorAction Stop
  if (-not $methods) { throw 'This display does not expose Windows brightness control.' }
  $methods | Invoke-CimMethod -MethodName WmiSetBrightness -Arguments @{ Timeout = 1; Brightness = [byte]$level } | Out-Null
  Write-Output $level
}
elseif ($action -eq 'open_app') {
  $wanted = $env:MJ_APP
  $folder = (New-Object -ComObject Shell.Application).NameSpace('shell:AppsFolder')
  $item = $folder.Items() | Where-Object { $_.Name -ieq $wanted } | Select-Object -First 1
  if (-not $item) { $item = $folder.Items() | Where-Object { $_.Name -like "*$wanted*" } | Select-Object -First 1 }
  if ($item) { $item.InvokeVerb('open'); Write-Output $item.Name } else { throw "Application not found: $wanted" }
}
elseif ($action -eq 'play_music') {
  $musicFolder = [Environment]::GetFolderPath('MyMusic')
  if (-not $musicFolder -or -not (Test-Path -LiteralPath $musicFolder)) { throw 'Windows Music folder was not found.' }
  $extensions = '.mp3','.wav','.m4a','.aac','.flac','.ogg','.wma'
  $tracks = Get-ChildItem -LiteralPath $musicFolder -File -Recurse -ErrorAction SilentlyContinue | Where-Object { $extensions -contains $_.Extension.ToLowerInvariant() }
  $query = $env:MJ_QUERY
  if ($query) { $tracks = $tracks | Where-Object { $_.BaseName -like "*$query*" -or $_.Name -like "*$query*" } }
  $track = $tracks | Get-Random
  if (-not $track) { throw 'No matching music file was found in the Windows Music folder.' }
  Start-Process -FilePath $track.FullName
  Write-Output $track.Name
}
`;
  return new Promise((resolve, reject) => {
    const child = execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', automationScript], {
      windowsHide: true,
      timeout: 15000,
      env: {
        ...process.env,
        MJ_ACTION: action,
        MJ_X: String(values.x ?? ''),
        MJ_Y: String(values.y ?? ''),
        MJ_X2: String(values.x2 ?? ''),
        MJ_Y2: String(values.y2 ?? ''),
        MJ_DELTA: String(values.delta ?? ''),
        MJ_KEYS: String(values.keys ?? ''),
        MJ_APP: String(values.app ?? ''),
        MJ_QUERY: String(values.query ?? ''),
        MJ_LABEL: String(values.label ?? ''),
        MJ_UI_ACTION: String(values.uiAction ?? ''),
        MJ_WINDOW: String(values.window ?? ''),
        MJ_WINDOW_ACTION: String(values.windowAction ?? ''),
        MJ_LEVEL: String(values.level ?? ''),
      },
    }, (error, stdout, stderr) => {
      if (error) reject(new Error((stderr || error.message).trim()));
      else resolve((stdout || '').trim());
    });
    child.stdin?.end();
  });
}

const keyMap = new Map([
  ['enter', '{ENTER}'], ['escape', '{ESC}'], ['tab', '{TAB}'], ['shift+tab', '+{TAB}'],
  ['space', ' '], ['backspace', '{BACKSPACE}'], ['delete', '{DELETE}'],
  ['up', '{UP}'], ['down', '{DOWN}'], ['left', '{LEFT}'], ['right', '{RIGHT}'],
  ['pageup', '{PGUP}'], ['pagedown', '{PGDN}'], ['home', '{HOME}'], ['end', '{END}'],
  ['ctrl+l', '^l'], ['ctrl+f', '^f'], ['ctrl+t', '^t'], ['ctrl+w', '^w'],
  ['ctrl+r', '^r'], ['ctrl+a', '^a'], ['ctrl+c', '^c'], ['ctrl+v', '^v'],
  ['ctrl+z', '^z'], ['ctrl+y', '^y'], ['alt+left', '%{LEFT}'], ['alt+right', '%{RIGHT}'],
  ['ctrl+tab', '^{TAB}'], ['ctrl+shift+tab', '^+{TAB}'], ['f5', '{F5}'],
]);

function assertControlEnabled() {
  if (!computerControlEnabled) throw new Error('Computer Control is disabled. Enable it in MJ Settings first.');
}

function getSecretName(rawName) {
  const name = typeof rawName === 'string' ? rawName : '';
  if (!allowedSecretNames.has(name)) throw new Error('Unsupported protected secret name.');
  return name;
}

function getProtectedSecretsPath() {
  return path.join(app.getPath('userData'), PROTECTED_SECRETS_FILE);
}

async function readProtectedSecrets() {
  try {
    const raw = await fs.promises.readFile(getProtectedSecretsPath(), 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.version !== 1 || !parsed.secrets || typeof parsed.secrets !== 'object' || Array.isArray(parsed.secrets)) {
      throw new Error('Invalid protected secrets format.');
    }
    return parsed;
  } catch (error) {
    if (error?.code === 'ENOENT') return { version: 1, secrets: {} };
    throw new Error('The protected secrets store could not be read.');
  }
}

async function writeProtectedSecrets(store) {
  const destination = getProtectedSecretsPath();
  const temporary = destination + '.' + process.pid + '.' + Date.now() + '.tmp';
  await fs.promises.mkdir(path.dirname(destination), { recursive: true });
  try {
    await fs.promises.writeFile(temporary, JSON.stringify(store, null, 2) + '\n', {
      encoding: 'utf8',
      mode: 0o600,
    });
    await fs.promises.rename(temporary, destination);
  } finally {
    await fs.promises.rm(temporary, { force: true }).catch(() => {});
  }
}

function queueSecretUpdate(update) {
  const pending = secretWriteQueue.then(update, update);
  secretWriteQueue = pending.catch(() => {});
  return pending;
}

function encryptionAvailable() {
  try {
    return safeStorage.isEncryptionAvailable();
  } catch {
    return false;
  }
}

function getCpuPercent() {
  const current = takeCpuSample();
  const totalDelta = current.total - previousCpuSample.total;
  const idleDelta = current.idle - previousCpuSample.idle;
  previousCpuSample = current;
  if (totalDelta <= 0) return 0;
  return Math.round(Math.max(0, Math.min(100, (1 - idleDelta / totalDelta) * 100)) * 10) / 10;
}

function getSystemTelemetry() {
  const totalMemoryBytes = os.totalmem();
  const freeMemoryBytes = os.freemem();
  let online = null;
  let onBatteryPower = null;
  try {
    if (typeof electronNet?.isOnline === 'function') online = electronNet.isOnline();
  } catch {}
  try {
    if (typeof powerMonitor?.isOnBatteryPower === 'function') onBatteryPower = powerMonitor.isOnBatteryPower();
  } catch {}
  return {
    timestamp: new Date().toISOString(),
    cpuPercent: getCpuPercent(),
    ramPercent: totalMemoryBytes > 0
      ? Math.round(((totalMemoryBytes - freeMemoryBytes) / totalMemoryBytes) * 1000) / 10
      : 0,
    totalMemoryBytes,
    freeMemoryBytes,
    uptimeSeconds: Math.round(os.uptime()),
    os: {
      name: os.type(),
      platform: os.platform(),
      release: os.release(),
      arch: os.arch(),
    },
    hostname: os.hostname(),
    appVersion: app.getVersion(),
    online,
    onBatteryPower,
  };
}

function getAutoStartState() {
  const supported = process.platform === 'win32' || process.platform === 'darwin';
  if (!supported) return { ok: true, supported: false, enabled: false };
  const settings = app.getLoginItemSettings();
  return { ok: true, supported: true, enabled: settings.openAtLogin === true };
}

ipcMain.handle('mj:set-control-enabled', (event, enabled) => {
  requireMainFrame(event);
  computerControlEnabled = enabled === true;
  return { ok: true, enabled: computerControlEnabled };
});

ipcMain.handle('mj:set-assistant-name', (event, rawName) => {
  requireMainFrame(event);
  assistantDisplayName = normalizeAssistantName(rawName);
  app.setName(assistantDisplayName);
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setTitle(`${assistantDisplayName} AI Voice Assistant`);
  return { ok: true, name: assistantDisplayName };
});

ipcMain.handle('mj:system-telemetry', event => { requireMainFrame(event); return getSystemTelemetry(); });

ipcMain.handle('mj:read-clipboard', event => {
  requireMainFrame(event);
  const original = clipboard.readText();
  let text = original.slice(0, CLIPBOARD_CHARACTER_LIMIT);
  if (/[\uD800-\uDBFF]/.test(text.at(-1) || '') && /[\uDC00-\uDFFF]/.test(original.at(text.length) || '')) {
    text = text.slice(0, -1);
  }
  return {
    ok: true,
    text,
    truncated: text.length < original.length,
    returnedCharacters: text.length,
    totalCharacters: original.length,
  };
});

ipcMain.handle('mj:show-notification', (event, options = {}) => {
  requireMainFrame(event);
  if (!Notification.isSupported()) {
    return { ok: false, shown: false, message: 'Native notifications are not supported on this system.' };
  }
  const title = String(options.title || assistantDisplayName).trim().slice(0, 120) || assistantDisplayName;
  const body = String(options.body || '').trim().slice(0, 1000);
  if (!body) throw new Error('A notification message is required.');
  new Notification({ title, body, silent: options.silent === true }).show();
  return { ok: true, shown: true, message: 'Notification shown.' };
});

ipcMain.handle('mj:get-auto-start', event => { requireMainFrame(event); return getAutoStartState(); });

ipcMain.handle('mj:set-auto-start', (event, enabled) => {
  requireMainFrame(event);
  if (typeof enabled !== 'boolean') throw new Error('Auto-start must be enabled or disabled explicitly.');
  if (!['win32', 'darwin'].includes(process.platform)) {
    return { ok: false, supported: false, enabled: false };
  }
  app.setLoginItemSettings({ openAtLogin: enabled });
  return getAutoStartState();
});

ipcMain.handle('mj:get-secret', async (event, rawName) => {
  requireMainFrame(event);
  const name = getSecretName(rawName);
  if (!encryptionAvailable()) return { ok: false, available: false, value: null };
  const store = await readProtectedSecrets();
  const encoded = store.secrets[name];
  if (typeof encoded !== 'string' || !encoded) return { ok: true, available: true, value: null };
  try {
    const value = safeStorage.decryptString(Buffer.from(encoded, 'base64'));
    return { ok: true, available: true, value };
  } catch {
    throw new Error('A protected secret could not be decrypted on this computer.');
  }
});

ipcMain.handle('mj:set-secret', (event, rawName, rawValue) => {
  requireMainFrame(event);
  const name = getSecretName(rawName);
  if (!encryptionAvailable()) return { ok: false, available: false, stored: false };
  const shouldDelete = rawValue === null;
  if (!shouldDelete && typeof rawValue !== 'string') throw new Error('A protected secret must be text or null.');
  if (!shouldDelete && (!rawValue || rawValue.length > 65536)) {
    throw new Error('A protected secret must contain 1 to 65,536 characters.');
  }
  return queueSecretUpdate(async () => {
    const store = await readProtectedSecrets();
    if (shouldDelete) delete store.secrets[name];
    else store.secrets[name] = safeStorage.encryptString(rawValue).toString('base64');
    await writeProtectedSecrets(store);
    return { ok: true, available: true, stored: !shouldDelete };
  });
});

ipcMain.handle('mj:open-external', async (event, rawUrl) => {
  requireMainFrame(event);
  const url = new URL(String(rawUrl));
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Only HTTP and HTTPS links are allowed.');
  await shell.openExternal(url.toString());
  return { ok: true, message: `Opened ${url.toString()} in the default browser.` };
});

async function capturePrimaryScreen() {
  const display = screen.getPrimaryDisplay();
  const width = Math.max(1, Math.round(display.size.width * display.scaleFactor));
  const height = Math.max(1, Math.round(display.size.height * display.scaleFactor));
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width, height } });
  const source = sources.find(item => item.display_id === String(display.id)) || sources[0];
  if (!source || source.thumbnail.isEmpty()) throw new Error('Windows screen capture returned no image.');

  const screenshotDirectory = path.join(app.getPath('pictures'), `${assistantDisplayName} Screenshots`);
  fs.mkdirSync(screenshotDirectory, { recursive: true });
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const screenshotPath = path.join(screenshotDirectory, `${assistantDisplayName}-Screenshot-${timestamp}.png`);
  fs.writeFileSync(screenshotPath, source.thumbnail.toPNG());

  const previewWidth = Math.min(1280, width);
  const preview = source.thumbnail.resize({ width: previewWidth, quality: 'good' });
  const jpeg = preview.toJPEG(72);
  return {
    ok: true,
    message: `Screenshot saved to ${screenshotPath}.`,
    path: screenshotPath,
    dataUrl: `data:image/jpeg;base64,${jpeg.toString('base64')}`,
    width: preview.getSize().width,
    height: preview.getSize().height,
  };
}

// Screen capture is exposed separately because the user's Screenshot button is
// itself the explicit authorization. It does not enable general PC control.
ipcMain.handle('mj:capture-screen', event => { requireMainFrame(event); return capturePrimaryScreen(); });

ipcMain.handle('mj:computer-action', async (event, action, args = {}) => {
  requireMainFrame(event);
  assertControlEnabled();
  if (action === 'inspect_ui') {
    // Accessibility inspection is consent-scoped to the currently shared screen.
    screenShare.pointerTarget(0, 0);
    const raw = await runPowerShell('inspect_ui');
    const parsed = JSON.parse(raw || '{"window":"","controls":[]}');
    const controls = (Array.isArray(parsed.controls) ? parsed.controls : parsed.controls ? [parsed.controls] : [])
      .map(item => {
        const point = screenShare.frameCoordinates(Number(item.x) + Number(item.width) / 2, Number(item.y) + Number(item.height) / 2);
        return point ? { name: item.name, type: item.type, enabled: item.enabled, frameX: point.x, frameY: point.y } : null;
      })
      .filter(Boolean)
      .slice(0, 80);
    return { ok: true, message: JSON.stringify({ window: parsed.window || 'Active application', controls }) };
  }
  if (action === 'ui_action') {
    screenShare.pointerTarget(0, 0);
    const label = String(args.label || '').trim();
    const uiAction = String(args.uiAction || 'invoke').trim().toLowerCase();
    if (!label || label.length > 160) throw new Error('A visible control label is required.');
    if (!['invoke', 'focus', 'toggle', 'expand'].includes(uiAction)) throw new Error('Unsupported accessibility action.');
    const matched = await runPowerShell('uia_action', { label, uiAction });
    recordAudit('ui_action', { label, uiAction });
    return { ok: true, message: `${uiAction} completed on ${matched || label}.` };
  }
  if (action === 'list_windows') {
    const raw = await runPowerShell('list_windows');
    const parsed = raw ? JSON.parse(raw) : [];
    const windows = (Array.isArray(parsed) ? parsed : [parsed]).slice(0, 50);
    recordAudit('list_windows', { count: windows.length });
    return { ok: true, message: JSON.stringify(windows) };
  }
  if (action === 'window_control') {
    const windowAction = String(args.windowAction || '').trim().toLowerCase();
    const windowName = String(args.windowName || '').trim();
    if (!['minimize', 'maximize', 'restore', 'switch', 'close'].includes(windowAction)) throw new Error('Unsupported window action.');
    if (windowName.length > 160) throw new Error('Window name is too long.');
    if (windowAction === 'close') {
      const allowed = await confirmUserAction({
        title: `Allow ${assistantDisplayName} to close this window?`,
        detail: windowName || 'Currently active window',
        action: 'Close window',
      });
      if (!allowed) throw new Error('The user cancelled closing the window.');
    }
    const controlled = await runPowerShell('window_control', { window: windowName, windowAction });
    recordAudit('window_control', { windowAction, window: controlled || windowName || 'active' });
    return { ok: true, message: `${windowAction} completed for ${controlled || windowName || 'the active window'}.` };
  }
  if (action === 'cursor_position') {
    const raw = await runPowerShell('cursor_position');
    return { ok: true, message: raw || '{"x":0,"y":0}' };
  }
  if (action === 'monitors') {
    const monitors = screen.getAllDisplays().map(display => ({
      id: String(display.id),
      label: display.label || `Display ${display.id}`,
      primary: display.id === screen.getPrimaryDisplay().id,
      bounds: display.bounds,
      workArea: display.workArea,
      scaleFactor: display.scaleFactor,
      rotation: display.rotation,
    }));
    return { ok: true, message: JSON.stringify(monitors) };
  }
  if (action === 'brightness_set') {
    const level = Math.max(0, Math.min(100, Math.round(Number(args.level))));
    if (!Number.isFinite(level)) throw new Error('Brightness must be a number from 0 to 100.');
    await runPowerShell('brightness', { level });
    recordAudit('brightness_set', { level });
    return { ok: true, message: `Set display brightness to ${level}%.` };
  }
  if (action === 'power_action') {
    const powerAction = String(args.powerAction || '').trim().toLowerCase();
    if (!['lock', 'sleep', 'restart', 'shutdown'].includes(powerAction)) throw new Error('Supported power actions: lock, sleep, restart, shutdown.');
    const allowed = await confirmUserAction({
      title: `Allow ${assistantDisplayName} to ${powerAction} this PC?`,
      detail: 'This action only runs after you press the confirmation button.',
      action: powerAction[0].toUpperCase() + powerAction.slice(1),
    });
    if (!allowed) throw new Error(`The user cancelled ${powerAction}.`);
    recordAudit('power_action', { powerAction });
    if (powerAction === 'lock') spawn('rundll32.exe', ['user32.dll,LockWorkStation'], { detached: true, windowsHide: true, stdio: 'ignore' }).unref();
    else if (powerAction === 'sleep') spawn('rundll32.exe', ['powrprof.dll,SetSuspendState', '0,1,0'], { detached: true, windowsHide: true, stdio: 'ignore' }).unref();
    else spawn('shutdown.exe', [powerAction === 'restart' ? '/r' : '/s', '/t', '0'], { detached: true, windowsHide: true, stdio: 'ignore' }).unref();
    return { ok: true, message: `${powerAction} was confirmed and requested.` };
  }
  if (action === 'clipboard_set') {
    const text = String(args.text ?? '');
    if (!text || text.length > CLIPBOARD_CHARACTER_LIMIT) throw new Error(`Clipboard text must contain 1 to ${CLIPBOARD_CHARACTER_LIMIT} characters.`);
    clipboard.writeText(text);
    recordAudit('clipboard_set', { characters: text.length });
    return { ok: true, message: `Placed ${text.length} characters on the clipboard.` };
  }
  if (action === 'clipboard_clear') {
    const allowed = await confirmUserAction({ title: 'Clear the Windows clipboard?', detail: 'The current clipboard content will be removed.', action: 'Clear clipboard' });
    if (!allowed) throw new Error('The user cancelled clearing the clipboard.');
    clipboard.clear();
    recordAudit('clipboard_clear');
    return { ok: true, message: 'Cleared the Windows clipboard.' };
  }
  if (action === 'copy_selected') {
    if (mainWindow?.isFocused()) throw new Error('Focus the application containing the selected text first.');
    await runPowerShell('keys', { keys: '^c' });
    await new Promise(resolve => setTimeout(resolve, 120));
    const text = clipboard.readText().slice(0, CLIPBOARD_CHARACTER_LIMIT);
    recordAudit('copy_selected', { characters: text.length });
    return { ok: true, message: text ? `Copied text:\n${text}` : 'No text was copied.' };
  }
  if (action === 'paste_clipboard') {
    if (mainWindow?.isFocused()) throw new Error('Focus the destination application first.');
    await runPowerShell('keys', { keys: '^v' });
    pushUndo(async () => runPowerShell('keys', { keys: '^z' }));
    recordAudit('paste_clipboard');
    return { ok: true, message: 'Pasted the current clipboard into the active application.' };
  }
  if (action === 'list_files') return getDesktopFiles().list(args.path);
  if (action === 'search_files') return getDesktopFiles().search(args.path, args.query, args.extension);
  if (action === 'recent_files') return getDesktopFiles().recent(args.path, args.limit);
  if (action === 'stat_path') return getDesktopFiles().stat(args.path);
  if (action === 'read_file') return getDesktopFiles().read(args.path);
  if (action === 'write_file') return getDesktopFiles().write(args.path, args.content, args.overwrite === true);
  if (action === 'copy_file') return getDesktopFiles().copy(args.source, args.destination, args.overwrite === true);
  if (action === 'move_file') return getDesktopFiles().move(args.source, args.destination, args.overwrite === true);
  if (action === 'rename_file') return getDesktopFiles().rename(args.source, args.destination, args.overwrite === true);
  if (action === 'delete_file') return getDesktopFiles().remove(args.path);
  if (action === 'open_path') return getDesktopFiles().open(args.path);
  if (quickControlMessages.has(action)) {
    const steps = ['volume_up', 'volume_down'].includes(action)
      ? Math.max(1, Math.min(10, Math.round(Number(args.amount) || 1)))
      : 1;
    for (let index = 0; index < steps; index += 1) await runPowerShell(action);
    return { ok: true, message: quickControlMessages.get(action) };
  }
  if (action === 'open_app') {
    const requested = String(args.appName || '').trim();
    if (!requested || requested.length > 80 || !/^[\p{L}\p{N} .+&_-]+$/u.test(requested)) throw new Error('Invalid application name.');
    const aliases = {
      calculator: 'calc.exe', calc: 'calc.exe', paint: 'mspaint.exe',
      explorer: 'explorer.exe', 'file explorer': 'explorer.exe', terminal: 'wt.exe',
    };
    const executable = aliases[requested.toLowerCase()];
    if (executable) {
      spawn(executable, [], { detached: true, windowsHide: false, stdio: 'ignore' }).unref();
      const activationName = executable === 'explorer.exe' ? 'File Explorer'
        : executable === 'wt.exe' ? 'Windows Terminal' : requested;
      await runPowerShell('activate_app', { app: activationName });
      return { ok: true, message: `Opened ${requested}.` };
    }
    const openedName = await runPowerShell('open_app', { app: requested });
    await runPowerShell('activate_app', { app: openedName || requested });
    return { ok: true, message: `Opened ${openedName || requested}.` };
  }
  if (action === 'open_folder') {
    const folderName = String(args.folderName || '').trim().toLowerCase();
    const allowedFolders = new Map([
      ['desktop', 'desktop'], ['documents', 'documents'], ['downloads', 'downloads'],
      ['music', 'music'], ['pictures', 'pictures'], ['videos', 'videos'],
    ]);
    const appPathName = allowedFolders.get(folderName);
    if (!appPathName) throw new Error('Supported folders: Desktop, Documents, Downloads, Music, Pictures, and Videos.');
    const folderPath = app.getPath(appPathName);
    const openError = await shell.openPath(folderPath);
    if (openError) throw new Error(openError);
    await runPowerShell('activate_app', { app: 'File Explorer' });
    return { ok: true, message: `Opened the ${folderName} folder.` };
  }
  if (action === 'play_music') {
    const query = String(args.query || '').trim();
    if (query.length > 100 || /[\u0000-\u001f]/.test(query)) throw new Error('Invalid music search text.');
    const trackName = await runPowerShell('play_music', { query });
    return { ok: true, message: `Playing ${trackName}.` };
  }
  if (action === 'take_screenshot') {
    const result = await capturePrimaryScreen();
    return { ok: result.ok, message: result.message };
  }
  if (action === 'type_text') {
    if (mainWindow?.isFocused()) throw new Error('MJ is still the active window. Click the intended text field, then ask me to type again.');
    const text = String(args.text ?? '');
    if (!text || text.length > 10000) throw new Error('Text must contain 1 to 10,000 characters.');
    const previousClipboard = clipboard.readText();
    clipboard.writeText(text);
    await runPowerShell('keys', { keys: '^v' });
    pushUndo(async () => runPowerShell('keys', { keys: '^z' }));
    setTimeout(() => {
      if (clipboard.readText() === text) clipboard.writeText(previousClipboard);
    }, 750);
    return { ok: true, message: `Typed ${text.length} characters into the active application.` };
  }
  if (action === 'click_and_type') {
    const text = String(args.text ?? '');
    if (!text || text.length > 10000) throw new Error('Text must contain 1 to 10,000 characters.');
    const { x, y } = screenShare.pointerTarget(Number(args.x), Number(args.y));
    const previousClipboard = clipboard.readText();
    clipboard.writeText(text);
    await runPowerShell('move', { x, y });
    await new Promise(resolve => setTimeout(resolve, 80));
    await runPowerShell('click');
    await new Promise(resolve => setTimeout(resolve, 120));
    if (args.replace === true) await runPowerShell('keys', { keys: '^a' });
    await runPowerShell('keys', { keys: '^v' });
    pushUndo(async () => runPowerShell('keys', { keys: '^z' }));
    setTimeout(() => {
      if (clipboard.readText() === text) clipboard.writeText(previousClipboard);
    }, 750);
    return { ok: true, message: `Focused the field at ${x}, ${y} and typed ${text.length} characters.` };
  }
  if (action === 'press_key') {
    if (mainWindow?.isFocused()) throw new Error('MJ is still the active window. Focus the intended application before sending a shortcut.');
    const key = String(args.key || '').toLowerCase().replace(/\s+/g, '');
    const mapped = keyMap.get(key);
    if (!mapped) throw new Error(`Unsupported key or shortcut: ${key}`);
    await runPowerShell('keys', { keys: mapped });
    return { ok: true, message: `Pressed ${key}.` };
  }
  if (action === 'move_mouse') {
    const { x, y } = screenShare.pointerTarget(Number(args.x), Number(args.y));
    await runPowerShell('move', { x, y });
    return { ok: true, message: `Moved the pointer to ${x}, ${y}.` };
  }
  if (['click', 'double_click', 'right_click'].includes(action)) {
    screenShare.pointerTarget(0, 0); // Reject clicks without a fresh shared display.
    await runPowerShell(action);
    return { ok: true, message: `Completed ${action.replace('_', ' ')}.` };
  }
  if (action === 'click_at') {
    const { x, y } = screenShare.pointerTarget(Number(args.x), Number(args.y));
    const button = args.button === 'right' ? 'right_click' : args.clickType === 'double' ? 'double_click' : 'click';
    await runPowerShell('move', { x, y });
    await new Promise(resolve => setTimeout(resolve, 80));
    await runPowerShell(button);
    return { ok: true, message: `Moved and ${button.replace('_', ' ')}ed at ${x}, ${y} on the shared display.` };
  }
  if (action === 'drag_at') {
    const start = screenShare.pointerTarget(Number(args.startX), Number(args.startY));
    const end = screenShare.pointerTarget(Number(args.endX), Number(args.endY));
    await runPowerShell('drag', { x: start.x, y: start.y, x2: end.x, y2: end.y });
    recordAudit('drag_at', { start, end });
    return { ok: true, message: `Dragged from ${start.x}, ${start.y} to ${end.x}, ${end.y}.` };
  }
  if (action === 'scroll') {
    const direction = String(args.direction || 'down').toLowerCase();
    const amount = Math.max(1, Math.min(20, Math.round(Number(args.amount) || 3)));
    const delta = (direction === 'up' ? 1 : -1) * amount * 120;
    await runPowerShell('scroll', { delta });
    return { ok: true, message: `Scrolled ${direction} ${amount} steps.` };
  }
  if (action === 'undo_last_action') {
    const undo = reversibleActions.pop();
    if (!undo) return { ok: false, message: 'There is no reversible MJ desktop action to undo.' };
    await undo();
    recordAudit('undo_last_action');
    return { ok: true, message: 'Undid MJ’s most recent reversible desktop action.' };
  }
  throw new Error(`Unsupported computer action: ${action}`);
});

function waitForServer(attempts = 80) {
  return new Promise((resolve, reject) => {
    const tryConnect = (remaining) => {
      const request = http.get(`http://127.0.0.1:${PORT}/`, (response) => {
        response.resume();
        if (response.statusCode === 200) resolve();
        else if (remaining <= 0) reject(new Error(`The local MJ service returned HTTP ${response.statusCode}.`));
        else setTimeout(() => tryConnect(remaining - 1), 250);
      });
      request.setTimeout(1000, () => request.destroy());
      request.once('error', () => {
        if (remaining <= 0) reject(new Error('The local MJ service did not start.'));
        else setTimeout(() => tryConnect(remaining - 1), 250);
      });
    };
    tryConnect(attempts);
  });
}

async function startDesktop() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.show();
    mainWindow.focus();
    return;
  }
  const userData = app.getPath('userData');
  const startupLog = path.join(userData, 'startup.log');
  const log = (message) => fs.appendFileSync(startupLog, `${new Date().toISOString()} ${message}\n`);
  log('Starting desktop application');
  process.env.NODE_ENV = 'production';
  process.env.PORT = String(PORT);
  process.env.MJ_DATA_DIR = userData;
  process.env.MJ_FILES_DIR = path.join(userData, 'files');
  process.env.MJ_DIST_DIR = path.join(__dirname, 'dist');
  process.env.DOTENV_CONFIG_PATH = path.join(userData, '.env');

  if (!serviceStarted) {
    log('Loading local service');
    require('./dist-server/server.js');
    serviceStarted = true;
    log('Local service loaded; waiting for HTTP readiness');
  }
  await waitForServer();
  log('Local service ready');

  mainWindow = new BrowserWindow({
    title: `${assistantDisplayName} AI Voice Assistant`,
    show: process.env.MJ_DESKTOP_TEST !== '1',
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    autoHideMenuBar: true,
    backgroundColor: '#080b12',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'electron-preload.cjs'),
    },
  });
  mainWindow.on('closed', () => { screenShare.stop(); mainWindow = null; computerControlEnabled = false; });
  mainWindow.webContents.on('render-process-gone', () => { screenShare.stop(); computerControlEnabled = false; });
  mainWindow.webContents.on('did-start-navigation', () => screenShare.stop());
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (['http:', 'https:'].includes(parsed.protocol)) shell.openExternal(parsed.toString());
    } catch {}
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!isLocalPage(url)) {
      event.preventDefault();
      try {
        const parsed = new URL(url);
        if (['http:', 'https:'].includes(parsed.protocol)) shell.openExternal(parsed.toString());
      } catch {}
    }
  });
  await mainWindow.loadURL(`http://127.0.0.1:${PORT}`);
  log('Window loaded');
}

app.whenReady().then(async () => {
  session.defaultSession.setPermissionCheckHandler((webContents, permission, requestingOrigin) => {
    const currentUrl = webContents?.getURL() || requestingOrigin || '';
    return isLocalPage(currentUrl) && ['media', 'display-capture'].includes(permission);
  });
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
    const allowedOrigin = isLocalPage(webContents.getURL());
    callback(allowedOrigin && ['media', 'display-capture'].includes(permission));
  });
  // Screen sharing uses the explicit native picker bridge, never an auto-selected display.
  session.defaultSession.setDisplayMediaRequestHandler((_request, callback) => callback({}));
  globalShortcut.register('CommandOrControl+Alt+Shift+S', () => {
    computerControlEnabled = false;
    reversibleActions.length = 0;
    screenShare.stop();
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('mj:emergency-stop');
    if (Notification.isSupported()) {
      new Notification({ title: `${assistantDisplayName} emergency stop`, body: 'Computer Control and Screen Share were stopped.' }).show();
    }
    recordAudit('emergency_stop');
  });
  return startDesktop();
}).catch((error) => {
  try { fs.writeFileSync(path.join(app.getPath('userData'), 'startup-error.log'), error.stack || error.message); } catch {}
  dialog.showErrorBox('MJ failed to start', error.stack || error.message);
  app.quit();
});

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
});

app.on('window-all-closed', () => app.quit());
app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) startDesktop();
});
