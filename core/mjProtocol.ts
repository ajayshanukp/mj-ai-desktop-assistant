export type CapabilityState = 'available' | 'disabled' | 'unavailable';

export interface MjCapability {
  id: string;
  label: string;
  state: CapabilityState;
  reason?: string;
}

export interface MjProtocolOptions {
  baseInstruction: string;
  version: string;
  primaryEngine: string;
  voiceEngine: string;
  voiceName: string;
  assistantName?: string;
  behaviorMode: string;
  evidenceMode: string;
  proactiveMode: string;
  computerControlEnabled: boolean;
  hasGrokKey: boolean;
  hasGroqKey: boolean;
  hasOpenAiKey: boolean;
  memoryCore: string;
  memoryIndex: string;
  recentSessions: string;
}

export function getRuntimeCapabilities(options: Omit<MjProtocolOptions, 'baseInstruction' | 'memoryCore' | 'memoryIndex' | 'recentSessions'>): MjCapability[] {
  const desktopState: CapabilityState = options.computerControlEnabled ? 'available' : 'disabled';
  const desktopReason = options.computerControlEnabled ? undefined : 'The user has not enabled Windows Computer Control.';
  return [
    { id: 'live_voice', label: `Real-time voice (${options.voiceEngine}, ${options.voiceName})`, state: 'available' },
    { id: 'grounded_search', label: 'Current-information search inside MJ', state: 'available' },
    { id: 'memory', label: 'Persistent local memory with on-demand recall', state: 'available' },
    { id: 'conversation_history', label: 'Saved session summaries and resume', state: 'available' },
    { id: 'reminders', label: 'Local reminders and Windows notifications', state: 'available' },
    { id: 'screen_vision', label: 'Opt-in shared-screen vision', state: 'available', reason: 'Frames exist only while the user is actively sharing.' },
    { id: 'desktop_control', label: 'Windows app, keyboard, pointer and media control', state: desktopState, reason: desktopReason },
    { id: 'accessibility_inspection', label: 'Accessibility-based discovery of visible Windows controls', state: desktopState, reason: desktopReason },
    { id: 'files', label: 'Sandboxed MJ file reading and writing', state: 'available' },
    { id: 'public_apis', label: 'Curated public-data APIs', state: 'available' },
    { id: 'grok', label: 'Optional xAI reasoning engine', state: options.hasGrokKey ? 'available' : 'unavailable', reason: options.hasGrokKey ? undefined : 'No xAI API key is configured.' },
    { id: 'openai', label: 'Optional OpenAI reasoning engine', state: options.hasOpenAiKey ? 'available' : 'unavailable', reason: options.hasOpenAiKey ? undefined : 'No OpenAI API key is configured.' },
    { id: 'groq_voice', label: 'Optional Groq transcription', state: options.hasGroqKey ? 'available' : 'unavailable', reason: options.hasGroqKey ? undefined : 'No Groq API key is configured.' },
    { id: 'power_actions', label: 'Shutdown, restart and security-setting changes', state: 'unavailable', reason: 'Not exposed without a dedicated human-confirmation flow.' },
    { id: 'browser_injection', label: 'Silent reading or control of private browser tabs', state: 'unavailable', reason: 'MJ only sees explicitly shared screen frames.' },
  ];
}

export function formatCapabilities(capabilities: MjCapability[]): string {
  return capabilities
    .map(capability => `- ${capability.label}: ${capability.state}${capability.reason ? ` — ${capability.reason}` : ''}`)
    .join('\n');
}

export function buildMjProtocol(options: MjProtocolOptions): string {
  const capabilities = getRuntimeCapabilities(options);
  const capabilityBlock = formatCapabilities(capabilities);
  const assistantName = options.assistantName || 'MJ';
  return `${options.baseInstruction}

# ${assistantName.toUpperCase()} RUNTIME PROTOCOL (generated at connection time)
- Assistant identity: ${assistantName}; installed product: MJ AI ${options.version}; owner name: Ajay.
- Current operating system: ${process.platform} ${process.arch}.
- Active intelligence route: ${options.primaryEngine}; voice pipeline: ${options.voiceEngine}; voice: ${options.voiceName}.
- Response style: ${options.behaviorMode}; evidence mode: ${options.evidenceMode}; proactive mode: ${options.proactiveMode}.
- This capability list is authoritative. Never claim or simulate a capability marked disabled or unavailable.
- Before saying an action succeeded, require a successful tool result. If a tool fails, name the failure plainly and offer one safe recovery step.
- Answer information questions inside ${assistantName}. Open the PC browser only when the user explicitly asks to open, show, or navigate there.
- Do not expose, repeat, or request secret API keys in conversation.

## Runtime capabilities
${capabilityBlock}

## Memory protocol
Keep important identity, preference and project facts in core memory. Use recallMemory when a relevant detail is not present in core memory; do not infer a missing memory.

${options.memoryCore}

${options.memoryIndex}

## Recent session index
${options.recentSessions}`;
}

export function serializeRuntimeCapabilities(options: Omit<MjProtocolOptions, 'baseInstruction' | 'memoryCore' | 'memoryIndex' | 'recentSessions'>): string {
  return JSON.stringify({
    app: { name: options.assistantName || 'MJ', product: 'MJ AI', version: options.version },
    engine: options.primaryEngine,
    voice: { engine: options.voiceEngine, name: options.voiceName },
    capabilities: getRuntimeCapabilities(options),
  });
}
