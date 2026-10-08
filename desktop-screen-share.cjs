const { randomUUID } = require('node:crypto');
const MAX_CONTROL_FRAME_AGE_MS = 5000;

// Injectable capture controller: no files, timers, audio, or AI access here.
function createScreenShareController({ desktopCapturer, screen, now = Date.now }) {
  let active = null;
  let generation = 0;
  const list = async () => {
    const [sources, displays] = await Promise.all([
      desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } }),
      Promise.resolve(screen.getAllDisplays()),
    ]);
    return sources.map((source, index) => {
      const idFromSource = /^screen:([^:]+):/.exec(source.id)?.[1] || '';
      const displayId = source.display_id || idFromSource || String(displays[index]?.id || '');
      return { id: source.id, name: source.name || `Display ${index + 1}`, displayId };
    });
  };
  function stop(token) {
    if (token && token !== active?.token) return;
    generation++;
    active = null;
  }
  async function start(sourceId) {
    stop();
    const request = generation;
    const source = (await list()).find(item => item.id === sourceId);
    if (request !== generation) throw new Error('Screen selection was cancelled.');
    if (!source) throw new Error('That display is no longer available. Choose a screen again.');
    active = { ...source, token: randomUUID(), capturedAt: 0, busy: false };
    return { token: active.token, name: active.name };
  }
  async function frame(token) {
    const capture = active;
    if (!capture || token !== capture.token) throw new Error('Screen sharing has stopped.');
    if (capture.paused) throw new Error('Screen sharing is paused.');
    if (capture.busy) throw new Error('A screen capture is already in progress.');
    capture.busy = true;
    try {
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 640, height: 360 } });
      if (active !== capture || capture.paused) throw new Error('Screen sharing has stopped or paused.');
      const source = sources.find(item => item.id === capture.id);
      if (!source || source.thumbnail.isEmpty()) throw new Error('Windows returned no screen image. Unlock the display and share again.');
      const data = source.thumbnail.resize({ width: 640, height: 360 }).toJPEG(65);
      if (!data.length) throw new Error('Windows returned an empty frame.');
      capture.capturedAt = now();
      return { dataUrl: `data:image/jpeg;base64,${data.toString('base64')}`, capturedAt: capture.capturedAt, width: 640, height: 360 };
    } finally { capture.busy = false; }
  }
  function pause(token, paused) {
    if (active?.token !== token) return;
    active.paused = paused === true;
    active.capturedAt = 0;
  }
  function pointerTarget(x, y) {
    if (active?.paused) throw new Error('Resume screen sharing before moving or clicking the pointer.');
    if (!active?.capturedAt || now() - active.capturedAt > MAX_CONTROL_FRAME_AGE_MS) throw new Error('Share a recent live screen before moving or clicking the pointer.');
    const display = screen.getAllDisplays().find(item => String(item.id) === active.displayId);
    if (!display) throw new Error('The shared display is no longer connected.');
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x >= 640 || y < 0 || y >= 360) throw new Error('Pointer coordinates must be inside the shared 640 × 360 frame.');
    return screen.dipToScreenPoint({
      x: Math.round(display.bounds.x + x / 640 * (display.bounds.width - 1)),
      y: Math.round(display.bounds.y + y / 360 * (display.bounds.height - 1)),
    });
  }
  function frameCoordinates(screenX, screenY) {
    if (active?.paused) throw new Error('Resume screen sharing before inspecting controls.');
    if (!active?.capturedAt || now() - active.capturedAt > MAX_CONTROL_FRAME_AGE_MS) throw new Error('Share a recent live screen before inspecting controls.');
    if (!Number.isFinite(screenX) || !Number.isFinite(screenY)) return null;
    const display = screen.getAllDisplays().find(item => String(item.id) === active.displayId);
    if (!display) throw new Error('The shared display is no longer connected.');
    const point = typeof screen.screenToDipPoint === 'function'
      ? screen.screenToDipPoint({ x: Math.round(screenX), y: Math.round(screenY) })
      : { x: screenX, y: screenY };
    const localX = point.x - display.bounds.x;
    const localY = point.y - display.bounds.y;
    if (localX < 0 || localY < 0 || localX >= display.bounds.width || localY >= display.bounds.height) return null;
    return {
      x: Math.max(0, Math.min(639, Math.round(localX / Math.max(1, display.bounds.width - 1) * 639))),
      y: Math.max(0, Math.min(359, Math.round(localY / Math.max(1, display.bounds.height - 1) * 359))),
    };
  }
  return { list, start, frame, stop, pause, pointerTarget, frameCoordinates };
}
module.exports = { createScreenShareController };
