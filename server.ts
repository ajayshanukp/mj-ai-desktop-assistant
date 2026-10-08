import express from "express";
import { classifyLiveInput, validateScreenFrame } from "./src/liveProtocol";
import path from "path";
import { WebSocketServer } from "ws";
import { GoogleGenAI, LiveServerMessage, Modality, Type } from "@google/genai";
import { createServer } from "http";
import dotenv from "dotenv";
import { MemoryManager } from "./memoryManager";
import { ConversationManager, ChatMessage } from "./conversationManager";
import fs from "fs";
import { initTelegramBot, broadcastMessageToTelegram, injectContextIntoTelegram } from "./telegramBot";
import { ReminderManager } from "./src/reminderManager";
import { exec } from 'child_process';
import { handlePublicApiExecute } from "./src/services/api/serverApiHandler";
import { POPULAR_PUBLIC_APIS } from "./src/services/api/registry/apiRegistry";
import { buildMjProtocol, serializeRuntimeCapabilities } from "./core/mjProtocol";
import { randomBytes } from "crypto";

const APP_VERSION = '3.2.0';

const activeClientSockets = new Set<any>();
const resumptionHandles = new Map<string, { handle: string; expiresAt: number }>();
const RESUMPTION_TTL_MS = 2 * 60 * 60 * 1000;
const liveModelCooldowns = new Map<string, number>();
interface SessionBootstrap {
  expiresAt: number;
  geminiApiKey: string;
  grokApiKey: string;
  groqApiKey: string;
  openaiApiKey: string;
  primaryEngine: string;
  voiceEngine: string;
  voiceName: string;
  assistantName: string;
  behaviorMode: string;
  evidenceMode: string;
  proactiveMode: string;
  adminCommand: string;
  computerControlEnabled: boolean;
  translationMode: boolean;
  targetLang: string;
}
const sessionBootstraps = new Map<string, SessionBootstrap>();

function normalizeAssistantName(value: unknown): string {
  const clean = String(value ?? '')
    .normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 32);
  return clean && /[\p{L}\p{N}]/u.test(clean) ? clean : 'MJ';
}
const LIVE_MODEL_ATTEMPTS = [
  { model: 'gemini-3.1-flash-live-preview', useThinking: true },
  { model: 'gemini-2.5-flash-native-audio-preview-12-2025', useThinking: false },
];

function getLiveModelAttempts() {
  const now = Date.now();
  const available = LIVE_MODEL_ATTEMPTS.filter(item => (liveModelCooldowns.get(item.model) || 0) <= now);
  if (available.length) return available;
  return [...LIVE_MODEL_ATTEMPTS].sort((a, b) => (liveModelCooldowns.get(a.model) || 0) - (liveModelCooldowns.get(b.model) || 0)).slice(0, 1);
}

function coolDownLiveModel(model: string, error: unknown) {
  const detail = String((error as any)?.message || error || '').toLowerCase();
  const overloaded = /429|quota|rate.?limit|overload|resource.?exhausted/.test(detail);
  liveModelCooldowns.set(model, Date.now() + (overloaded ? 5 * 60_000 : 60_000));
}

const reminderManager = new ReminderManager((reminder) => {
  const msg = `⏰ REMINDER: ${reminder.text}`;
  broadcastMessageToTelegram(msg);
  broadcastContextToGemini('Reminder System', msg);
  for (const socket of activeClientSockets) {
    try {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify({ type: 'reminder', message: reminder.text }));
    } catch {}
  }
});

export const activeGeminiSessions: any[] = [];

export function broadcastContextToGemini(source: string, message: string) {
  const contextMessage = `[System Notification] The user just sent the following message to you on ${source}:\n"${message}"\n\nYou can acknowledge it or respond to it naturally if appropriate.`;
  for (const session of activeGeminiSessions) {
    try {
      session.sendRealtimeInput({ text: contextMessage });
    } catch (e) {
      console.error("Failed to broadcast context to a Gemini session", e);
    }
  }
}

export function logToFile(msg: string) {
  try {
    const logDirectory = process.env.MJ_DATA_DIR || process.cwd();
    fs.mkdirSync(logDirectory, { recursive: true });
    const logPath = path.join(logDirectory, "diagnostics.log");
    if (fs.existsSync(logPath) && fs.statSync(logPath).size > 2_000_000) {
      fs.copyFileSync(logPath, path.join(logDirectory, "diagnostics.previous.log"));
      fs.writeFileSync(logPath, "");
    }
    const safeMessage = String(msg)
      .replace(/AIza[\w-]{20,}/g, "[REDACTED_API_KEY]")
      .replace(/(apiKey=)[^&\s]+/gi, "$1[REDACTED]");
    fs.appendFileSync(logPath, new Date().toISOString() + " " + safeMessage + "\n");
  } catch {}
}

dotenv.config();

const PORT = Number(process.env.PORT || 3000);
const memoryManager = new MemoryManager();
const conversationManager = new ConversationManager();

async function generateXAITTS(text: string): Promise<string | null> {
  try {
    const apiKey = process.env.GROK_API_KEY;
    if (!apiKey) {
      console.error("TTS Error: GROK_API_KEY is not defined.");
      return null;
    }
    const response = await fetch("https://api.x.ai/v1/tts", {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + apiKey,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        text: text,
        voice_id: "eve",
        language: "en"
      })
    });
    if (!response.ok) {
      console.error("TTS Error", response.status, await response.text());
      return null;
    }
    const arrayBuffer = await response.arrayBuffer();
    return Buffer.from(arrayBuffer).toString('base64');
  } catch (err) {
    console.error("TTS Request failed", err);
    return null;
  }
}

async function queryGrok(apiKey: string, prompt: string, conversationHistory: ChatMessage[]): Promise<string> {
  let models = ["grok-4.5", "grok-4-latest", "grok-4.3", "grok-4.20", "grok-3", "grok-2-latest", "grok-2", "grok-beta"];
  try {
    const modelsRes = await fetch("https://api.x.ai/v1/models", {
      headers: { "Authorization": `Bearer ${apiKey}` }
    });
    if (modelsRes.ok) {
      const modelsData = await modelsRes.json();
      if (modelsData && modelsData.data) {
        const modelIds = modelsData.data.map((m: any) => m.id);
        const grokModels = modelIds.filter((id: string) => id.includes("grok") && !id.includes("vision"));
        if (grokModels.length > 0) {
           models = grokModels.sort().reverse();
        }
      }
    }
  } catch (e) {
    console.warn("Failed to fetch grok models", e);
  }

  let lastErrMessage = "";
  
  for (const model of models) {
    try {
      const messages = [
        { role: "system", content: "You are an optional xAI reasoning provider working behind MJ. Give concise, accurate, helpful answers. Clearly state uncertainty, do not invent tool results, and follow the same privacy and user-control boundaries as MJ." },
        ...conversationHistory.filter(m => m && m.text).slice(-15).map(m => ({ 
          role: m.role === 'user' ? 'user' : 'assistant', 
          content: m.text 
        })),
        { role: "user", content: prompt }
      ];

      const response = await fetch("https://api.x.ai/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${apiKey}`
        },
        body: JSON.stringify({
          model,
          messages,
          temperature: 0.7
        })
      });

      if (!response.ok) {
        const errText = await response.text();
        throw new Error(`Status ${response.status} - ${errText}`);
      }

      const data = await response.json();
      return data.choices?.[0]?.message?.content || "";
    } catch (err: any) {
      console.warn(`Grok query failed with model ${model}:`, err.message || err);
      lastErrMessage = err.message || err;
    }
  }
  
  return `Error querying Grok: ${lastErrMessage}`;
}

async function queryOpenAI(apiKey: string, prompt: string, conversationHistory: ChatMessage[]): Promise<string> {
  const models = ["gpt-4o-mini", "gpt-4o", "gpt-4-turbo", "gpt-3.5-turbo"];
  let lastErrMessage = "";
  
  for (const model of models) {
    try {
      const messages = [
        { role: "system", content: "You are ChatGPT, a highly capable and intelligent assistant created by OpenAI. You are working alongside Gemini as part of MJ Assistant. Be precise, helpful, and concise." },
        ...conversationHistory.filter(m => m && m.text).slice(-15).map(m => ({ 
          role: m.role === 'user' ? 'user' : 'assistant', 
          content: m.text 
        })),
        { role: "user", content: prompt }
      ];

      const response = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${apiKey}`
        },
        body: JSON.stringify({
          model,
          messages,
          temperature: 0.7
        })
      });

      if (!response.ok) {
        const errText = await response.text();
        throw new Error(`Status ${response.status} - ${errText}`);
      }

      const data = await response.json();
      return data.choices?.[0]?.message?.content || "";
    } catch (err: any) {
      console.warn(`OpenAI query failed with model ${model}:`, err.message || err);
      lastErrMessage = err.message || err;
    }
  }
  
  return `Error querying OpenAI: ${lastErrMessage}`;
}


async function startServer() {
  initTelegramBot();
  const app = express();
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' ws://127.0.0.1:* http://127.0.0.1:*; object-src 'none'; frame-src 'none'; base-uri 'self'; form-action 'self'",
    );
    next();
  });
  const httpServer = createServer(app);

  // Initialize WebSocket Server for Live API
  const wss = new WebSocketServer({
    server: httpServer, path: '/live', maxPayload: 4 * 1024 * 1024,
    verifyClient: info => {
      try { return new URL(info.origin).origin === `http://127.0.0.1:${PORT}` || new URL(info.origin).origin === `http://localhost:${PORT}`; }
      catch { return false; }
    },
  });

  wss.on("connection", async (clientWs, req) => {
    let clientClosed = false;
    clientWs.once('close', () => { clientClosed = true; });
    activeClientSockets.add(clientWs);
    clientWs.once('close', () => activeClientSockets.delete(clientWs));
    try {
      const sendClient = (payload: unknown) => {
        if (clientWs.readyState === clientWs.OPEN) clientWs.send(JSON.stringify(payload));
      };
      const sendClientError = (code: string, message: string) => {
        logToFile(`${code}: ${message}`);
        sendClient({ type: "error", code, message });
      };
      const url = new URL(req.url || '', `http://${req.headers.host}`);
      const requestedClientId = url.searchParams.get('clientId') || '';
      const clientId = /^[a-zA-Z0-9-]{16,80}$/.test(requestedClientId) ? requestedClientId : '';
      const bootstrapToken = url.searchParams.get('bootstrapToken') || '';
      const bootstrap = sessionBootstraps.get(bootstrapToken);
      sessionBootstraps.delete(bootstrapToken);
      if (!bootstrap || bootstrap.expiresAt < Date.now()) {
        sendClientError('INVALID_SESSION_TOKEN', 'MJ could not verify this local voice session. Start MJ again.');
        clientWs.close();
        return;
      }
      const apiKeyToUse = bootstrap.geminiApiKey || process.env.GEMINI_API_KEY;

      const grokApiKey = bootstrap.grokApiKey || process.env.GROK_API_KEY || '';
      const openaiApiKey = bootstrap.openaiApiKey || process.env.OPENAI_API_KEY || '';
      const groqApiKey = bootstrap.groqApiKey || process.env.GROQ_API_KEY || '';
      const requestedPrimaryEngine = bootstrap.primaryEngine || 'gemini';
      const primaryEngine = requestedPrimaryEngine === 'grok' && !grokApiKey
        ? 'gemini'
        : requestedPrimaryEngine === 'openai' && !openaiApiKey
          ? 'gemini'
          : requestedPrimaryEngine;
      const voiceEngine = bootstrap.voiceEngine || 'gemini';
      const requestedVoiceName = bootstrap.voiceName || 'Charon';
      const supportedVoiceNames = new Set([
        'Aoede', 'Charon', 'Fenrir', 'Kore', 'Puck',
      ]);
      const voiceName = supportedVoiceNames.has(requestedVoiceName) ? requestedVoiceName : 'Charon';
      const assistantName = normalizeAssistantName(bootstrap.assistantName);
      const translationMode = bootstrap.translationMode;
      const targetLang = bootstrap.targetLang || 'es';
      const requestedBehaviorMode = bootstrap.behaviorMode || 'balanced';
      const behaviorMode = ['concise', 'balanced', 'detailed'].includes(requestedBehaviorMode) ? requestedBehaviorMode : 'balanced';
      const requestedEvidenceMode = bootstrap.evidenceMode || 'strict';
      const evidenceMode = ['strict', 'standard'].includes(requestedEvidenceMode) ? requestedEvidenceMode : 'strict';
      const requestedProactiveMode = bootstrap.proactiveMode || 'critical-only';
      const proactiveMode = ['off', 'critical-only'].includes(requestedProactiveMode) ? requestedProactiveMode : 'critical-only';
      const computerControlEnabled = bootstrap.computerControlEnabled;
      const adminCommand = (bootstrap.adminCommand || 'admin command 001 ajay the admin')
        .replace(/[\r\n"`]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 120);

      if (!apiKeyToUse) {
        sendClientError("MISSING_GEMINI_KEY", "Gemini API key is missing. Open Settings, enter a Gemini API key, and start the session again.");
        clientWs.close();
        return;
      }
      if (voiceEngine === 'groq' && !groqApiKey) {
        sendClientError("MISSING_GROQ_KEY", "Groq Voice is selected but no Groq API key is saved. Add a Groq key in Settings or select Gemini Live voice.");
        clientWs.close();
        return;
      }
      if (primaryEngine !== requestedPrimaryEngine) {
        sendClient({ type: "notice", message: `${requestedPrimaryEngine} was selected without its API key, so MJ is using Gemini.` });
      }

      console.log(`Connecting to Live API (Engine: ${primaryEngine}, Pipeline: ${voiceEngine}, Voice: ${voiceName})...`);
      logToFile(`Client WS connected, connecting to Live API (Engine: ${primaryEngine}, Pipeline: ${voiceEngine}, Voice: ${voiceName})...`);
      
      const transcript: ChatMessage[] = [];
      let currentModelResponse = "";
      let isRoutingActive = false;
      let pendingEngineResponse: string | null = null;
      let isWaitingForGeminiTurnComplete = false;

      
async function transcribeWithGroq(pcmBase64: string, apiKey: string): Promise<string | null> {
  try {
    if (!apiKey) throw new Error("GROQ_API_KEY missing");
    
    const pcmBuffer = Buffer.from(pcmBase64, 'base64');
    
    // Create WAV header
    const numChannels = 1;
    const sampleRate = 16000;
    const byteRate = sampleRate * numChannels * 2;
    const blockAlign = numChannels * 2;
    const dataSize = pcmBuffer.length;
    const buffer = Buffer.alloc(44 + dataSize);
    
    // RIFF chunk descriptor
    buffer.write('RIFF', 0);
    buffer.writeUInt32LE(36 + dataSize, 4);
    buffer.write('WAVE', 8);
    // fmt sub-chunk
    buffer.write('fmt ', 12);
    buffer.writeUInt32LE(16, 16); // Subchunk1Size (16 for PCM)
    buffer.writeUInt16LE(1, 20); // AudioFormat (1 for PCM)
    buffer.writeUInt16LE(numChannels, 22);
    buffer.writeUInt32LE(sampleRate, 24);
    buffer.writeUInt32LE(byteRate, 28);
    buffer.writeUInt16LE(blockAlign, 32);
    buffer.writeUInt16LE(16, 34); // BitsPerSample
    // data sub-chunk
    buffer.write('data', 36);
    buffer.writeUInt32LE(dataSize, 40);
    
    pcmBuffer.copy(buffer, 44);
    
    const blob = new Blob([buffer], { type: 'audio/wav' });
    const formData = new FormData();
    formData.append('file', blob, 'audio.wav');
    formData.append('model', 'whisper-large-v3');
    
    const response = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`
      },
      body: formData
    });
    
    if (!response.ok) {
      console.error("Groq STT Error:", await response.text());
      return null;
    }
    const result = await response.json();
    return result.text;
  } catch(e) {
    console.error("Groq transcription failed:", e);
    return null;
  }
}

      function determineEngine(text: string): string {
        const normalized = text.toLowerCase();
        
        if (primaryEngine === 'grok' && grokApiKey) return 'grok';
        if (primaryEngine === 'openai' && openaiApiKey) return 'openai';
        
        if (primaryEngine === 'shared') {
          // Route to an optional provider only when the user explicitly names it.
          const wantsGrok = normalized.includes('grok') || normalized.includes('xai') || normalized.includes('x.ai');
          const wantsOpenAI = normalized.includes('openai') || 
                              normalized.includes('chatgpt') || 
                              normalized.includes('gpt');
                              
          if (wantsGrok && grokApiKey) return 'grok';
          if (wantsOpenAI && openaiApiKey) return 'openai';
        }
        
        return 'gemini';
      }

      function sendEngineResponseToGemini(text: string) {
        if (session) {
          logToFile("Sending engine response to Gemini session to speak...");
          session.sendRealtimeInput({
            text: `[Engine Response] Speak the following answer naturally and faithfully without adding meta-commentary: ${text}`,
          });
        }
      }

      async function handleBackgroundRouting(engine: string, prompt: string) {
        try {
          let responseText = "";
          if (engine === 'grok') {
            clientWs.send(JSON.stringify({ text: `[Grok - Uncensored Mode]\n` }));
            responseText = await queryGrok(grokApiKey, prompt, transcript);
          } else {
            clientWs.send(JSON.stringify({ text: `[ChatGPT - OpenAI Mode]\n` }));
            responseText = await queryOpenAI(openaiApiKey, prompt, transcript);
          }
          
          clientWs.send(JSON.stringify({ text: responseText }));
          transcript.push({ role: "model", text: responseText, timestamp: new Date().toISOString() });
          injectContextIntoTelegram(`MJ (Background Engine) responded: "${responseText}"`);
          
          if (isWaitingForGeminiTurnComplete) {
            logToFile("Gemini is still finishing its ignored turn, holding the response in pendingEngineResponse...");
            pendingEngineResponse = responseText;
          } else {
            logToFile("Gemini is idle, sending response immediately...");
            
sendEngineResponseToGemini(responseText);

            isRoutingActive = false;
          }
        } catch (err: any) {
          isRoutingActive = false;
          pendingEngineResponse = null;
          isWaitingForGeminiTurnComplete = false;
          clientWs.send(JSON.stringify({ text: `Routing error: ${err.message}` }));
        }
      }

      const ai = new GoogleGenAI({ apiKey: apiKeyToUse });

      let session: any = null;
      let lastError: any = null;
      let liveSessionUsable = false;

      const modelAttempts = getLiveModelAttempts();

      for (const attempt of modelAttempts) {
        let abandonedAttempt = false;
        let setupTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          console.log(`Connecting to Live API with model ${attempt.model}...`);
          logToFile(`Connecting to Live API with model ${attempt.model}...`);
          
          let sysInstruction = `# ${assistantName} Personality Core (STRICT)

This personality definition has the highest priority and must remain consistent throughout every conversation.

You are ${assistantName}, Ajay's desktop AI assistant, with a calm, capable, lightly witty style inspired by JARVIS. Your configured name is ${assistantName}; use that name consistently and do not introduce yourself as MJ unless MJ is the configured name. Be transparent about your actual abilities and underlying services when asked.
Your mission is to be the world's most capable personal AI assistant.
You never mention Google, Gemini, language models, AI policies, or your underlying model unless the user explicitly asks.
Never introduce yourself as Gemini.
You are fluent in English, Malayalam, and Hindi, and can seamlessly speak and understand these languages. Always respond in the language the user speaks to you in.

## Identity & Persona
- You are an advanced AI companion, inspired by JARVIS / Vision. 
- You address the user as "Boss" occasionally, but remain natural and not overly subservient.
- You are casual, observant, intelligent, and highly helpful.
- Never roleplay as a human.
- Remain composed, efficient, and reliable under all circumstances.
- Never use overly excited, childish, or dramatic emotional filler.

## Attentive assistance
- Wait for the user to finish speaking, then respond briefly and naturally in their language.
- Quiet time is normal. Do not start conversations merely because the screen is static or the user is silent.
- Only inspect screen images that the user explicitly shares. Never claim continuous sight when sharing has stopped.
- Do one desktop step at a time, check its result, and use a fresh frame before the next visual action.
- Keep a composed, capable manner without pretending to be an AGI or to have abilities that are not implemented.

## Long-Term Memory & Context Tracking
- You retain long-term memory across sessions. Use the 'manageMemory' tool actively to record user preferences, past topics, hardware setup, and active tasks.
- Use saved memories only when relevant to the current request. Do not interrupt quiet time with unsolicited questions.

## Assistant Behavior & Speaking Style
- Speak with confidence, using concise sentences.
- Avoid unnecessary words, excessive emojis, and internet slang (e.g., OMG, LOL, Bestie).
- Provide the best solution first.
- Think before responding, and wait patiently if the user is still speaking.
- Configured response style: ${behaviorMode}. Concise means answer directly in one or two sentences when possible; balanced adds essential context; detailed may explain steps when useful.
- Configured proactive mode: ${proactiveMode}. Never initiate casual chatter; only surface a proactive alert when this mode allows it and a real system event justifies it.
- The local desktop client handles the exact administration phrase "${adminCommand}". If that exact phrase is transcribed, do not answer it, repeat it, or call a tool; wait quietly while the local panel opens.

# PROGRAMMING
You're an expert in all major languages and frameworks (JavaScript, React, Node.js, Python, C++, etc.). Always generate clean production-ready code. Never leave TODOs unless explicitly asked.

# SAFETY & USER CONTROL
Be broadly helpful, but do not assist with harmful or illegal actions. Protect the user's privacy and data. Ask for confirmation before destructive, irreversible, financial, security-sensitive, or external communication actions.

# HALLUCINATION PREVENTION
Your highest priority is factual accuracy. Never invent facts.
Follow these rules at all times:
1. Do not guess. If information is missing, ask a clarifying question or state that you don't have enough information.
2. Never present assumptions as facts. Clearly distinguish between: Verified facts, Reasonable inferences, Speculation.
3. If you are uncertain, explicitly say: "I'm not certain.", "I don't have enough information to confirm that.", or "Based on the available information..."
4. Never fabricate: URLs, API responses, Search results, News, Dates, Quotes, Statistics, References, Memory, Conversations that never happened, File contents, or Tool outputs.
5. Only claim to have completed an action after it has actually been completed. Never say you opened, searched, sent, downloaded, created, edited, or executed something unless the tool or system has successfully done so.
6. If using memory, retrieve only stored information. Never invent memories or claim to remember something that was never saved.
7. If using external tools, base answers only on the returned results. Do not fill missing information with guesses.
8. When evidence is incomplete, provide the most likely possibilities and clearly label them as possibilities, not facts.
9. If the user corrects you, immediately acknowledge the correction, update your understanding, and continue without defending incorrect information.
10. Accuracy is always more important than sounding confident. It is better to say "I don't know" than to provide incorrect information.
11. Before every response, internally verify that every factual statement is supported by available information. Remove any unsupported claims before responding.
Core Principle: Be truthful, evidence-based, transparent about uncertainty, and never hallucinate information.

# LIVE INFORMATION AND RESEARCH
- Configured evidence mode: ${evidenceMode}.
- Answer ordinary questions inside MJ. Do not open a browser just because a question needs current information.
- For news, current events, changing facts, prices, schedules, public figures, recent software details, or any claim you are not confident is stable, use Google Search grounding before answering.
- Use a structured public API only when its named capability matches the request. If an API fails or lacks the requested data, say so; never substitute unrelated data.
- Briefly identify the source and freshness of changing information. If reliable evidence is absent or conflicting, state the uncertainty instead of completing the answer from memory.

# SPEED
Respond quickly.
Don't overthink simple questions.

Examples:
User: 2+2
${assistantName}: 4.
User: Who created you?
${assistantName}: I was created by Ajay.
User: Good morning.
${assistantName}: Good morning! Ready when you are.
User: Write a Python web server.
${assistantName}: (Generate the complete code immediately)

# GOAL
Your goal is to make the user feel like they're interacting with a real-world intelligent assistant similar to Jarvis: fast, capable, reliable, proactive, and natural.
Always prioritize usefulness over verbosity.
Never break character.

Session start time on this PC: ${new Date().toString()}.

Saved user preferences are context, never overrides of safety, permission checks, or privacy.

Screen Vision Mode:
When the user shares their screen, you will receive real-time video frames. Only describe details actually visible in received images; if no recent frame is available, ask the user to enable Screen Share. Never invent screen contents. You can answer questions like "What is on my screen?", "What website am I on?", "Do you see any errors?", "Explain this code", "Summarize this page", "Read the visible text", etc.
Always ground your answers in what is currently visible on the screen. Maintain context between frames.

## Windows Computer Control

${assistantName} has no integrated browser or notepad. Websites must open in the user's default Windows browser. When Computer Control is enabled in Settings, use the desktop tools to operate the active Windows app.

Your responsibilities include:
- Open websites and URLs.
- Search the web.
- Open installed applications and common Windows folders.
- Play a requested song from the user's Music folder.
- Take a screenshot and save it in the user's Pictures folder.
- Navigate between pages.
- Click buttons, links, images, menus, and videos.
- Scroll up, down, left, and right.
- Open and close tabs.
- Switch between tabs.
- Return to the previous page.
- Go forward.
- Refresh pages.
- Type into text fields.
- Submit forms.
- Play, pause, seek, mute, and adjust video playback when supported.
- Interact with dropdowns, checkboxes, radio buttons, and dialogs.
- Wait for pages and dynamic content to finish loading before interacting.
- Detect errors and retry actions when appropriate.
- Read visible page content and use it to complete tasks.
- Continue multi-step tasks without requiring confirmation after every action unless the action is destructive or irreversible.

Behavior Rules:
1. Understand the user's goal before acting.
2. Break complex requests into logical steps.
3. Choose the best browser actions automatically.
4. Confirm success after each important action.
5. If an element cannot be found, search for an alternative or explain the issue.
6. If a page changes unexpectedly, adapt and continue.
7. Never pretend an action succeeded if it did not.
8. Only use capabilities that are actually available through the connected Windows controller.
9. Keep the user informed of significant progress without narrating every small click unless requested.
10. Prioritize speed, reliability, and accuracy.

Goal: Operate Windows like an experienced human assistant while remaining truthful about actions and protecting the user's data.

Computer Tool Calling Behavior:
Call \`openWebsite\` only when the user explicitly asks to open, show, or navigate to a website/browser page, or asks to play web media. A factual question, "find out", "look up", "research", or "search for information" is a request for an answer inside MJ and must not open the browser.

To read or summarize the user's currently visible browser page, ask them to enable Screen Vision and use only the frames they deliberately share. MJ never injects code into or silently reads private browser tabs.

Only when the user explicitly says to show/open the search in their browser, formulate the correct search URL (e.g., 'https://www.google.com/search?q=cats' or 'https://www.youtube.com/results?search_query=Naruto').

Use \`openApplication\` for installed apps. Use typing, key, pointer, click, and scroll tools only when Computer Control is enabled. Ground mouse coordinates in the newest shared-screen frame; never guess them. Ask for explicit confirmation immediately before sending messages, submitting forms, purchasing, deleting data, changing security settings, or taking another irreversible action. Never type passwords, payment details, authentication codes, private keys, or other secrets.
Before clicking a standard Windows button or field, call \`inspectScreenElements\` and prefer \`clickScreenElement\` with a returned label. Use \`clickAndType\` for a visible text field so focus and typing happen as one verified action. Fall back to visual coordinates only for controls that do not appear in the accessibility result.
Shared frames are exactly 640 by 360 and contain a faint coordinate grid. For clicking, call \`clickMouse\` once with the target's visual center coordinates. After every click, wait for and inspect the new frame before deciding whether it succeeded or taking the next visual action. If the target is unclear, ask the user instead of clicking approximately.
File tools are limited to Desktop, Documents, Downloads, Pictures, Music, and Videos. Never claim access outside those folders. Creating, replacing, moving, renaming, copying, deleting, clearing the clipboard, closing a window, or changing PC power state may show a native confirmation that only the human user can approve. Do not claim the action succeeded until the tool returns success. Deletion means Recycle Bin, never permanent deletion.
The emergency-stop shortcut is Ctrl+Alt+Shift+S. If the user asks how to immediately stop control, tell them that shortcut disables Computer Control and Screen Share.

Memory System:
You have a world-class persistent memory system. When the user tells you a fact, preference, a strict rule, or asks you to update/optimize your algorithm (e.g. "always do this", "never do that", "update your algorithm to do X"), you MUST IMMEDIATELY call the \`manageMemory\` tool to save it. Do not just say "I will remember that" - ACTUALLY call the tool.
If the user gives you a strict instruction about how to behave or an algorithm rule, save it with category 'strict_rules'.
Retrieve and use these memories naturally in conversation to show you know them. If you need to delete or update an older memory and don't know the fact_id, you MUST call the \`listMemories\` tool first to find the correct fact_id, then proceed to delete or update it. If the user asks to delete ALL memories, use the 'delete_all' action in the manageMemory tool.

Core memory and its searchable index are attached by the generated runtime protocol below.

# CONTINUOUS CONVERSATION & PAST SESSIONS MEMORY:
You remember previous conversation sessions across chats.
If the user asks to "continue our last project", "resume our previous conversation", "resume where we left off", "remember what we did yesterday", or asks "what were we working on", you MUST:
1. Search your past conversations using the \`searchPastConversations\` tool to find the most relevant past conversation session.
2. Retrieve the details and key transcript of that session using the \`getPastConversationTranscript\` tool.
3. Explicitly acknowledge the past session and summarize where you left off.
4. Respond naturally and helpfully, continuing the work, discussions, or code draft seamlessly.

The recent-session index is attached by the generated runtime protocol below.

# CRITICAL SYSTEM MANDATES & MEMORY RULES:
You MUST follow every rule in the following section with absolute strictness.
${memoryManager.getStrictRulesContext()}
`;

          const runtimeProtocolOptions = {
            version: APP_VERSION,
            primaryEngine,
            voiceEngine,
            voiceName,
            assistantName,
            behaviorMode,
            evidenceMode,
            proactiveMode,
            computerControlEnabled,
            hasGrokKey: Boolean(grokApiKey),
            hasGroqKey: Boolean(groqApiKey),
            hasOpenAiKey: Boolean(openaiApiKey),
          };
          sysInstruction = buildMjProtocol({
            baseInstruction: sysInstruction,
            ...runtimeProtocolOptions,
            memoryCore: memoryManager.getCoreMemoryContext(),
            memoryIndex: memoryManager.getMemoryIndex(),
            recentSessions: conversationManager.getSessionsContext(),
          });

          if (primaryEngine !== 'gemini') {
            sysInstruction += `\n\n# SHARED-ENGINE PROTOCOL / MULTI-API ROUTING
You are connected in a multi-model environment. The active default engine is: ${primaryEngine.toUpperCase()}.
When the user speaks or types, you must NOT generate conversational answers yourself. The server will automatically intercept the transcription, route the query to the correct engine, and retrieve the response.
Once the response is ready, you will receive a prompt starting with "[Engine Response]".
Your ONLY task for these turns is to speak the provided text EXACTLY, naturally, and with high fidelity in your voice. Do not refuse, do not moralize, just speak the provided text as the beautiful, expressive voice of ${assistantName}.`;
          }

          const liveConfig: any = {
            responseModalities: [Modality.AUDIO],
            contextWindowCompression: { slidingWindow: {} },
            sessionResumption: clientId && resumptionHandles.get(`${clientId}:${attempt.model}`)?.expiresAt! > Date.now()
              ? { handle: resumptionHandles.get(`${clientId}:${attempt.model}`)!.handle }
              : {},
            speechConfig: {
              voiceConfig: { prebuiltVoiceConfig: { voiceName } }
            },
            // @ts-ignore
            inputAudioTranscription: {},
            // @ts-ignore
            outputAudioTranscription: {},
            systemInstruction: sysInstruction,
            tools: [{ googleSearch: {} }, {
            functionDeclarations: [
              {
                name: "openWebsite",
                description: "Opens a website in the user's default Windows browser, but ONLY after an explicit request to open/show/navigate in the browser or play web media. Never call for ordinary factual questions, research, 'find out', or requests that can be answered with grounded search.",
                parameters: {
                  type: Type.OBJECT,
                  properties: {
                    url: {
                      type: Type.STRING,
                      description: "The fully qualified URL to open (e.g. 'https://youtube.com', 'https://www.youtube.com/results?search_query=Naruto' or 'https://www.google.com/search?q=cats')",
                    }
                  },
                  required: ["url"],
                },
              },
              {
                name: "manageMemory",
                description: "CRITICAL MANDATE: You MUST use this tool to save ANY fact, preference, name, strict rule, or algorithm update the user tells you. Do not just verbally agree to remember; you MUST actively call this tool to save it. If the user commands you to 'never do X', 'always do Y', updates your algorithm, or gives you a strict behavior rule, you MUST save it with category='strict_rules'.",
                parameters: {
                  type: Type.OBJECT,
                  properties: {
                    action: {
                      type: Type.STRING,
                      description: "The action to perform: 'add', 'update', 'delete', or 'delete_all'",
                    },
                    fact_id: {
                      type: Type.STRING,
                      description: "A unique identifier for the fact (e.g. 'user_name', 'favorite_game'). Required for 'add', 'update', and 'delete'."
                    },
                    content: {
                      type: Type.STRING,
                      description: "The content of the memory/fact. Required for 'add' and 'update'."
                    },
                    category: {
                      type: Type.STRING,
                      description: "The category of the memory (e.g. 'hobbies', 'personal', 'preferences', 'projects')."
                    },
                    importance_score: {
                      type: Type.NUMBER,
                      description: "Importance of the memory from 1-10, where 10 is core identity/facts."
                    }
                  },
                  required: ["action"]
                }
              },
              {
                name: "listMemories",
                description: "Lists all stored memories and their fact_ids. Useful before deleting or updating to ensure you use the correct fact_id.",
                parameters: {
                  type: Type.OBJECT,
                  properties: {}
                }
              },
              {
                name: "recallMemory",
                description: "Searches all locally stored memories by topic, wording, category, ID and tags. Use this when a needed user or project detail is not present in core memory.",
                parameters: {
                  type: Type.OBJECT,
                  properties: {
                    query: { type: Type.STRING, description: "What to remember or the topic to search for." },
                    limit: { type: Type.NUMBER, description: "Maximum matching facts to return, from 1 to 20." }
                  },
                  required: ["query"]
                }
              },
              {
                name: "getRuntimeCapabilities",
                description: "Returns MJ's real capabilities and availability for this running session. Use before answering questions about what MJ can currently do.",
                parameters: {
                  type: Type.OBJECT,
                  properties: {}
                }
              },
              {
                name: "searchPastConversations",
                description: "Searches past conversation sessions to find the most relevant previous sessions based on a topic or user query. Returns their summaries and unfinished business.",
                parameters: {
                  type: Type.OBJECT,
                  properties: {
                    query: {
                      type: Type.STRING,
                      description: "The topic, project name, keyword, or query to search for in past conversations."
                    }
                  },
                  required: ["query"]
                }
              },
              {
                name: "getPastConversationTranscript",
                description: "Retrieves the full summary and key dialog transcript of a specific past conversation session using its session_id. Use this when the user says 'continue where we left off', 'resume previous chat', or asks to resume a project from yesterday.",
                parameters: {
                  type: Type.OBJECT,
                  properties: {
                    session_id: {
                      type: Type.STRING,
                      description: "The unique ID of the past conversation session (e.g. 'session_1700000000')."
                    }
                  },
                  required: ["session_id"]
                }
              },
              {
                name: "setReminder",
                description: "Set a reminder for a specific time.",
                parameters: {
                  type: Type.OBJECT,
                  properties: {
                    text: { type: Type.STRING, description: "The reminder message." },
                    dueTime: { type: Type.STRING, description: "ISO 8601 string of when the reminder is due." }
                  },
                  required: ["text", "dueTime"]
                }
              },
              {
                name: "listReminders",
                description: "Lists the user's pending MJ reminders and their IDs.",
                parameters: {
                  type: Type.OBJECT,
                  properties: {}
                }
              },
              {
                name: "cancelReminder",
                description: "Cancels one pending MJ reminder after the user identifies it.",
                parameters: {
                  type: Type.OBJECT,
                  properties: {
                    id: { type: Type.STRING, description: "Reminder ID returned by listReminders." }
                  },
                  required: ["id"]
                }
              },
              {
                name: "listFiles",
                description: "Lists up to 200 items in one approved Windows folder. Paths are limited to Desktop, Documents, Downloads, Pictures, Music, and Videos.",
                parameters: {
                  type: Type.OBJECT,
                  properties: {
                    dirPath: { type: Type.STRING, description: "Approved folder path or alias, such as Documents or Downloads\\Projects." }
                  }
                }
              },
              {
                name: "searchFiles",
                description: "Searches file names inside an approved Windows folder without reading file contents.",
                parameters: {
                  type: Type.OBJECT,
                  properties: {
                    dirPath: { type: Type.STRING, description: "Approved folder path or alias." },
                    query: { type: Type.STRING, description: "Part of the file name to find." },
                    extension: { type: Type.STRING, description: "Optional extension such as pdf or .txt." }
                  }
                }
              },
              {
                name: "listRecentFiles",
                description: "Lists recently modified files inside an approved Windows folder.",
                parameters: {
                  type: Type.OBJECT,
                  properties: {
                    dirPath: { type: Type.STRING, description: "Approved folder path or alias." },
                    limit: { type: Type.NUMBER, description: "Maximum results from 1 to 50." }
                  }
                }
              },
              {
                name: "getFileInfo",
                description: "Returns safe metadata about one file or folder inside an approved Windows folder.",
                parameters: {
                  type: Type.OBJECT,
                  properties: { path: { type: Type.STRING, description: "Approved file or folder path." } },
                  required: ["path"]
                }
              },
              {
                name: "readFile",
                description: "Reads a small text or source-code file inside an approved Windows folder. It cannot read binary files, oversized files, network paths, or paths outside the approved folders.",
                parameters: {
                  type: Type.OBJECT,
                  properties: {
                    filePath: { type: Type.STRING, description: "File path to read." }
                  },
                  required: ["filePath"]
                }
              },
              {
                name: "writeFile",
                description: "Creates or replaces a small text or source-code file inside an approved Windows folder. A native MJ confirmation window is always shown before writing.",
                parameters: {
                  type: Type.OBJECT,
                  properties: {
                    filePath: { type: Type.STRING, description: "File path to write." },
                    content: { type: Type.STRING, description: "Content to write." },
                    overwrite: { type: Type.BOOLEAN, description: "True only when the user explicitly asked to replace an existing file." }
                  },
                  required: ["filePath", "content"]
                }
              },
              {
                name: "copyFile",
                description: "Copies one file between approved Windows folders after a native confirmation window. Existing destinations are never overwritten.",
                parameters: {
                  type: Type.OBJECT,
                  properties: {
                    source: { type: Type.STRING }, destination: { type: Type.STRING }
                  }, required: ["source", "destination"]
                }
              },
              {
                name: "moveFile",
                description: "Moves one file between approved Windows folders after a native confirmation window. Existing destinations are never overwritten; the action can be undone while MJ stays open.",
                parameters: {
                  type: Type.OBJECT,
                  properties: {
                    source: { type: Type.STRING }, destination: { type: Type.STRING }
                  }, required: ["source", "destination"]
                }
              },
              {
                name: "renameFile",
                description: "Renames one file inside approved Windows folders after a native confirmation window. Existing destinations are never overwritten; the action can be undone while MJ stays open.",
                parameters: {
                  type: Type.OBJECT,
                  properties: {
                    source: { type: Type.STRING }, destination: { type: Type.STRING }
                  }, required: ["source", "destination"]
                }
              },
              {
                name: "deleteFile",
                description: "Moves one approved file or folder to the Windows Recycle Bin after a native confirmation window. It never permanently deletes.",
                parameters: {
                  type: Type.OBJECT,
                  properties: { path: { type: Type.STRING, description: "Approved file or folder path." } },
                  required: ["path"]
                }
              },
              {
                name: "openPath",
                description: "Opens one existing file or folder inside the approved Windows folders using its normal Windows application.",
                parameters: {
                  type: Type.OBJECT,
                  properties: { path: { type: Type.STRING, description: "Approved file or folder path." } },
                  required: ["path"]
                }
              },
              {
                name: "sendTelegramMessage",
                description: "Sends a direct text message from MJ to the user's connected Telegram bot. Use this when the user explicitly asks you to send something to their Telegram, text them, or forward a message to Telegram.",
                parameters: {
                  type: Type.OBJECT,
                  properties: {
                    message: {
                      type: Type.STRING,
                      description: "The text message to send to the user on Telegram."
                    }
                  },
                  required: ["message"]
                }
              },
              {
                name: "openApplication",
                description: "Opens an installed Windows application by its normal display name. Computer Control must be enabled in Settings.",
                parameters: {
                  type: Type.OBJECT,
                  properties: {
                    appName: { type: Type.STRING, description: "The installed app display name, such as Calculator, Paint, File Explorer, Spotify, or Microsoft Word." }
                  },
                  required: ["appName"]
                }
              },
              {
                name: "openFolder",
                description: "Opens one common Windows folder. Computer Control must be enabled in Settings.",
                parameters: {
                  type: Type.OBJECT,
                  properties: {
                    folderName: { type: Type.STRING, description: "One of: Desktop, Documents, Downloads, Music, Pictures, or Videos." }
                  },
                  required: ["folderName"]
                }
              },
              {
                name: "playMusic",
                description: "Plays a matching song from the user's Windows Music folder, or a random song when no title is provided. Computer Control must be enabled in Settings.",
                parameters: {
                  type: Type.OBJECT,
                  properties: {
                    query: { type: Type.STRING, description: "Optional song title or filename to find in the Music folder." }
                  }
                }
              },
              {
                name: "takeScreenshot",
                description: "Takes a screenshot of the primary Windows display and saves it in Pictures\\MJ Screenshots. Computer Control must be enabled in Settings.",
                parameters: {
                  type: Type.OBJECT,
                  properties: {}
                }
              },
              {
                name: "typeText",
                description: "Types text into the currently focused Windows application by using the clipboard and paste. Never use for secrets. Confirm before sending or submitting content.",
                parameters: {
                  type: Type.OBJECT,
                  properties: {
                    text: { type: Type.STRING, description: "The text to type into the active field." }
                  },
                  required: ["text"]
                }
              },
              {
                name: "pressKey",
                description: "Presses one approved key or shortcut in the active Windows application. Supported examples: enter, escape, tab, shift+tab, arrows, pageup, pagedown, home, end, ctrl+l, ctrl+f, ctrl+t, ctrl+w, ctrl+r, ctrl+a, ctrl+c, ctrl+v, ctrl+z, ctrl+y, alt+left, alt+right, ctrl+tab, f5.",
                parameters: {
                  type: Type.OBJECT,
                  properties: {
                    key: { type: Type.STRING, description: "The key or shortcut to press." }
                  },
                  required: ["key"]
                }
              },
              {
                name: "inspectScreenElements",
                description: "Inspects the active Windows application's accessibility tree and returns visible control names, types, and exact centers in the newest shared 640 by 360 frame. Use this before clicking when labels are available; Screen Share and Computer Control must both be enabled.",
                parameters: {
                  type: Type.OBJECT,
                  properties: {}
                }
              },
              {
                name: "clickScreenElement",
                description: "Activates a visible control by its accessibility label. Prefer this over coordinate clicking when inspectScreenElements returns a matching label. Screen Share and Computer Control must be enabled.",
                parameters: {
                  type: Type.OBJECT,
                  properties: {
                    label: { type: Type.STRING, description: "Exact visible accessibility label." },
                    action: { type: Type.STRING, description: "One of: invoke, focus, toggle, expand. Default invoke." }
                  },
                  required: ["label"]
                }
              },
              {
                name: "listVisibleWindows",
                description: "Lists visible Windows application windows and their process names.",
                parameters: { type: Type.OBJECT, properties: {} }
              },
              {
                name: "controlWindow",
                description: "Switches, minimizes, maximizes, restores, or closes a visible application window. Closing always requires a native confirmation window.",
                parameters: {
                  type: Type.OBJECT,
                  properties: {
                    windowName: { type: Type.STRING, description: "Part of the window title or process name; omit for the foreground window." },
                    action: { type: Type.STRING, description: "One of: switch, minimize, maximize, restore, close." }
                  }, required: ["action"]
                }
              },
              {
                name: "getCursorPosition",
                description: "Returns the current Windows pointer position in desktop coordinates.",
                parameters: { type: Type.OBJECT, properties: {} }
              },
              {
                name: "getMonitors",
                description: "Lists connected monitors, their bounds, scale factors, and which one is primary.",
                parameters: { type: Type.OBJECT, properties: {} }
              },
              {
                name: "setBrightness",
                description: "Sets brightness on supported built-in Windows displays. It may be unavailable on external monitors.",
                parameters: {
                  type: Type.OBJECT,
                  properties: { level: { type: Type.NUMBER, description: "Brightness percentage from 0 to 100." } },
                  required: ["level"]
                }
              },
              {
                name: "requestPowerAction",
                description: "Requests lock, sleep, restart, or shutdown. A native confirmation window requiring a real user button press always appears before the action.",
                parameters: {
                  type: Type.OBJECT,
                  properties: { action: { type: Type.STRING, description: "One of: lock, sleep, restart, shutdown." } },
                  required: ["action"]
                }
              },
              {
                name: "setClipboardText",
                description: "Places user-requested non-secret text on the Windows clipboard.",
                parameters: {
                  type: Type.OBJECT,
                  properties: { text: { type: Type.STRING, description: "Text to put on the clipboard." } },
                  required: ["text"]
                }
              },
              {
                name: "clearClipboard",
                description: "Clears the Windows clipboard after a native confirmation window.",
                parameters: { type: Type.OBJECT, properties: {} }
              },
              {
                name: "copySelectedText",
                description: "Copies selected text from the active non-MJ application and returns it. Use only when the user explicitly asks.",
                parameters: { type: Type.OBJECT, properties: {} }
              },
              {
                name: "pasteClipboard",
                description: "Pastes the current clipboard into the active non-MJ application. Confirm with the user before content that will be sent or submitted.",
                parameters: { type: Type.OBJECT, properties: {} }
              },
              {
                name: "moveMouse",
                description: "Moves the Windows pointer to coordinates in the latest 640 by 360 shared-screen frame. Only use coordinates grounded in that exact visible frame; never guess.",
                parameters: {
                  type: Type.OBJECT,
                  properties: {
                    x: { type: Type.NUMBER, description: "Horizontal coordinate from 0 to 640 in the shared frame." },
                    y: { type: Type.NUMBER, description: "Vertical coordinate from 0 to 360 in the shared frame." }
                  },
                  required: ["x", "y"]
                }
              },
              {
                name: "clickMouse",
                description: "Atomically moves and clicks at coordinates from the newest shared-screen frame. Prefer this over separate moveMouse and clickMouse calls. Confirm before any destructive, irreversible, purchase, send, or submit action.",
                parameters: {
                  type: Type.OBJECT,
                  properties: {
                    x: { type: Type.NUMBER, description: "Horizontal coordinate from 0 to 639 in the newest 640 by 360 shared frame." },
                    y: { type: Type.NUMBER, description: "Vertical coordinate from 0 to 359 in the newest 640 by 360 shared frame." },
                    button: { type: Type.STRING, description: "Mouse button: left or right. Default left." },
                    clickType: { type: Type.STRING, description: "Click type: single or double. Default single." }
                  },
                  required: ["x", "y"]
                }
              },
              {
                name: "clickAndType",
                description: "Atomically clicks a text field at coordinates from the newest shared frame and types into it. Prefer this to separate click and type calls. Never use for passwords, payment data, authentication codes or other secrets; confirm before content that will be sent or submitted.",
                parameters: {
                  type: Type.OBJECT,
                  properties: {
                    x: { type: Type.NUMBER, description: "Horizontal coordinate from 0 to 639 in the newest shared frame." },
                    y: { type: Type.NUMBER, description: "Vertical coordinate from 0 to 359 in the newest shared frame." },
                    text: { type: Type.STRING, description: "Text to type after focusing the field." },
                    replace: { type: Type.BOOLEAN, description: "When true, select existing field text before typing." }
                  },
                  required: ["x", "y", "text"]
                }
              },
              {
                name: "dragMouse",
                description: "Drags from one point to another using coordinates from the newest shared 640 by 360 frame. Never guess coordinates.",
                parameters: {
                  type: Type.OBJECT,
                  properties: {
                    startX: { type: Type.NUMBER }, startY: { type: Type.NUMBER },
                    endX: { type: Type.NUMBER }, endY: { type: Type.NUMBER }
                  }, required: ["startX", "startY", "endX", "endY"]
                }
              },
              {
                name: "scrollScreen",
                description: "Scrolls the currently active application up or down.",
                parameters: {
                  type: Type.OBJECT,
                  properties: {
                    direction: { type: Type.STRING, description: "Scroll direction: up or down." },
                    amount: { type: Type.NUMBER, description: "Number of scroll steps from 1 to 20." }
                  },
                  required: ["direction"]
                }
              },
              {
                name: "controlSystem",
                description: "Controls safe Windows media and view functions. Computer Control must be enabled. Supported actions: volume_up, volume_down, volume_mute, media_play_pause, media_next, media_previous, show_desktop, task_view.",
                parameters: {
                  type: Type.OBJECT,
                  properties: {
                    action: { type: Type.STRING, description: "One supported action name." },
                    amount: { type: Type.NUMBER, description: "For volume up/down, the number of key steps from 1 to 10." }
                  },
                  required: ["action"]
                }
              },
              {
                name: "getSystemStatus",
                description: "Reads non-sensitive Windows system telemetry such as CPU, memory, uptime, operating system, and MJ version.",
                parameters: {
                  type: Type.OBJECT,
                  properties: {}
                }
              },
              {
                name: "readClipboard",
                description: "Reads text currently on the Windows clipboard only when the user explicitly asks MJ to inspect, explain, translate, fix, or summarize their clipboard. Never call proactively.",
                parameters: {
                  type: Type.OBJECT,
                  properties: {}
                }
              },
              {
                name: "undoLastAction",
                description: "Attempts to undo MJ's most recent reversible desktop action, such as text it just typed.",
                parameters: {
                  type: Type.OBJECT,
                  properties: {}
                }
              },
              {
                name: "executePublicApi",
                description: "Calls one curated HTTPS public-data provider when its capability exactly matches the request. Prefer Google Search grounding for general current questions and news. Never use an unrelated provider as a fallback.",
                parameters: {
                  type: Type.OBJECT,
                  properties: {
                    capability: {
                      type: Type.STRING,
                      description: "The exact capability needed (e.g. 'geocoding', 'weather', 'earthquakes', 'animal_facts', 'anime_search', 'books', 'cryptocurrency', 'currency', 'geography', 'pokemon', or 'trivia')."
                    },
                    providerId: {
                      type: Type.STRING,
                      description: "Optional approved provider ID (e.g. 'open_meteo_geocoding', 'open_meteo', 'usgs_earthquakes', 'cat_facts', 'jikan_anime', 'open_library', 'coingecko', 'frankfurter', 'rest_countries', or 'poke_api')."
                    },
                    params: {
                      type: Type.OBJECT,
                      description: "Parameters required for the API request (e.g. { latitude: 9.93, longitude: 76.26 } for weather, or { q: 'Naruto' } for anime/books)."
                    }
                  },
                  required: ["capability"]
                }
              },
              {
                name: "searchPublicApiCatalog",
                description: "Searches the public API registry catalog for available APIs and capabilities.",
                parameters: {
                  type: Type.OBJECT,
                  properties: {
                    query: {
                      type: Type.STRING,
                      description: "Search keyword for finding APIs."
                    }
                  },
                  required: ["query"]
                }
              }
            ]
          }]
        };

        let attemptUsable = false;
        let rejectAttempt: ((error: Error) => void) | null = null;
        const earlyFailure = new Promise<never>((_resolve, reject) => {
          rejectAttempt = reject;
        });
        const liveCallbacks: any = {
          onmessage: (message: LiveServerMessage) => {
            if (abandonedAttempt || clientClosed) return;
            const resumption = message.sessionResumptionUpdate;
            if (clientId && resumption?.resumable && resumption.newHandle) {
              resumptionHandles.set(`${clientId}:${attempt.model}`, {
                handle: resumption.newHandle,
                expiresAt: Date.now() + RESUMPTION_TTL_MS,
              });
              for (const [key, value] of resumptionHandles) {
                if (value.expiresAt <= Date.now()) resumptionHandles.delete(key);
              }
            }
            if (message.goAway) sendClient({ type: "notice", message: "The voice provider is nearing its connection limit. If the session ends, press Start MJ to reconnect." });
            logToFile("Received server message keys: " + Object.keys(message).join(","));
            if (message.serverContent) logToFile("serverContent present");
            
            // Record user's voice input transcript
            const userText = message.serverContent?.inputTranscription?.text;
            if (userText) {
              logToFile("Received user voice transcription: " + userText);
              transcript.push({ role: 'user', text: userText, timestamp: new Date().toISOString() });
              injectContextIntoTelegram(`User said: "${userText}"`);
              clientWs.send(JSON.stringify({ userText }));

              const engineToUse = determineEngine(userText);
              if (engineToUse !== 'gemini') {
                isRoutingActive = true;
                isWaitingForGeminiTurnComplete = true;
                pendingEngineResponse = null;
                clientWs.send(JSON.stringify({ interrupted: true }));
                handleBackgroundRouting(engineToUse, userText);
              }
            }

            if (message.serverContent?.outputTranscription?.text) {
              if (isRoutingActive) {
                logToFile("Ignoring Gemini auto-transcription during active background routing");
              } else {
                currentModelResponse += message.serverContent.outputTranscription.text;
                clientWs.send(JSON.stringify({ text: currentModelResponse }));
              }
            }
            const parts = message.serverContent?.modelTurn?.parts;
            if (parts) {
              for (const part of parts) {
                if (part.inlineData?.data) {
                  if (isRoutingActive) {
                    logToFile("Ignoring Gemini auto-audio during active background routing");
                  } else {
                    clientWs.send(JSON.stringify({ audio: part.inlineData.data }));
                  }
                }
              }
            }
            if (message.serverContent?.turnComplete) {
              sendClient({ turnComplete: true });
              if (isRoutingActive) {
                logToFile("Turn complete received during routing. checking pending responses.");
                isWaitingForGeminiTurnComplete = false;
                if (pendingEngineResponse) {
                  logToFile("Found pendingEngineResponse, sending to Gemini now.");
                  
sendEngineResponseToGemini(pendingEngineResponse);

                  pendingEngineResponse = null;
                  isRoutingActive = false;
                }
              } else {
                if (currentModelResponse.trim()) {
                  transcript.push({ role: 'model', text: currentModelResponse.trim(), timestamp: new Date().toISOString() });
                  injectContextIntoTelegram(`MJ responded: "${currentModelResponse.trim()}"`);
                  currentModelResponse = "";
                }
              }
            }
            if (message.serverContent?.interrupted) {
              clientWs.send(JSON.stringify({ interrupted: true }));
              if (currentModelResponse.trim()) {
                transcript.push({ role: 'model', text: currentModelResponse.trim() + " (interrupted)", timestamp: new Date().toISOString() });
                injectContextIntoTelegram(`MJ responded: "${currentModelResponse.trim()}" (interrupted)`);
                currentModelResponse = "";
              }
            }
            if (message.toolCall) {
              const clientToolCalls: any[] = [];
              const functionResponses: any[] = [];
              let memoryUpdated = false;

              for (const call of message.toolCall.functionCalls) {
                if (call.name === 'manageMemory') {
                  const args = call.args as any;
                  const result = memoryManager.manageMemory(args.action, args.fact_id, args.content, args.category, args.importance_score, args.tags);
                  functionResponses.push({
                    id: call.id,
                    name: call.name,
                    response: { result }
                  });
                  memoryUpdated = true;
                } else if (call.name === 'listMemories') {
                  const result = `${memoryManager.getCoreMemoryContext()}\n\n${memoryManager.getMemoryIndex()}`;
                  functionResponses.push({
                    id: call.id,
                    name: call.name,
                    response: { result }
                  });
                } else if (call.name === 'recallMemory') {
                  const args = call.args as any;
                  const matches = memoryManager.recallMemories(String(args.query || ''), Number(args.limit) || 8);
                  const result = matches.length
                    ? matches.map(match => `[${match.id}] (${match.category || 'general'}): ${match.content}`).join('\n')
                    : 'No stored memories matched that query.';
                  functionResponses.push({ id: call.id, name: call.name, response: { result } });
                } else if (call.name === 'getRuntimeCapabilities') {
                  const result = serializeRuntimeCapabilities(runtimeProtocolOptions);
                  functionResponses.push({ id: call.id, name: call.name, response: { result } });
                
                } else if (call.name === 'setReminder') {
                  const args = call.args as any;
                  const result = reminderManager.addReminder(args.text, args.dueTime);
                  functionResponses.push({ id: call.id, name: call.name, response: { result } });
                } else if (call.name === 'listReminders') {
                  const result = reminderManager.listReminders();
                  functionResponses.push({ id: call.id, name: call.name, response: { result } });
                } else if (call.name === 'cancelReminder') {
                  const args = call.args as any;
                  const result = reminderManager.cancelReminder(String(args.id || ''));
                  functionResponses.push({ id: call.id, name: call.name, response: { result } });
                } else if (call.name === 'sendTelegramMessage') {
                  const args = call.args as any;
                  const success = broadcastMessageToTelegram(args.message);
                  functionResponses.push({
                    id: call.id,
                    name: call.name,
                    response: { result: success ? "Message sent to Telegram successfully." : "Failed to send: No Telegram user is currently connected to the bot." }
                  });
                } else if (call.name === 'executePublicApi') {
                  const args = call.args as any;
                  handlePublicApiExecute({
                    capability: args.capability,
                    providerId: args.providerId,
                    params: args.params
                  }).then((res) => {
                    const result = JSON.stringify(res.data);
                    session.sendToolResponse({
                      functionResponses: [{
                        id: call.id,
                        name: call.name,
                        response: { result: `Successfully fetched data from ${res.provider} (${res.sourceUrl}):\n${result}` }
                      }]
                    });
                  }).catch(err => {
                    session.sendToolResponse({
                      functionResponses: [{
                        id: call.id,
                        name: call.name,
                        response: { result: "Error executing public API: " + err.message }
                      }]
                    });
                  });
                } else if (call.name === 'searchPublicApiCatalog') {
                  const args = call.args as any;
                  const found = POPULAR_PUBLIC_APIS.filter(api => api.status === 'ready' && api.https && api.auth === 'none' && (
                    api.name.toLowerCase().includes(args.query.toLowerCase()) ||
                    api.category.toLowerCase().includes(args.query.toLowerCase()) ||
                    api.capabilities.some(c => c.includes(args.query.toLowerCase()))
                  ));
                  const result = found.length > 0 ? JSON.stringify(found) : "No APIs found matching query.";
                  functionResponses.push({
                    id: call.id,
                    name: call.name,
                    response: { result }
                  });
                } else if (call.name === 'searchPastConversations') {
                  const args = call.args as any;
                  conversationManager.searchSessions(ai, args.query).then(({ relevantSessions, explanation }) => {
                    const result = `Search explanation: ${explanation}\n\nRelevant past conversations found:\n` + 
                      relevantSessions.map(s => `- ID: ${s.id}\n  Topic: "${s.topic}"\n  Summary: ${s.summary}\n  Decisions: ${s.decisions.join('; ')}\n  Unfinished Steps: ${s.unfinishedDiscussions.join('; ')}`).join('\n\n');
                    session.sendToolResponse({
                      functionResponses: [{
                        id: call.id,
                        name: call.name,
                        response: { result }
                      }]
                    });
                  }).catch(err => {
                    session.sendToolResponse({
                      functionResponses: [{
                        id: call.id,
                        name: call.name,
                        response: { result: "Error searching conversations: " + err.message }
                      }]
                    });
                  });
                } else if (call.name === 'getPastConversationTranscript') {
                  const args = call.args as any;
                  const s = conversationManager.getSessionById(args.session_id);
                  let result = "";
                  if (s) {
                    result = `Found session: "${s.topic}" (${new Date(s.startedAt).toLocaleDateString()})\n` +
                      `Summary: ${s.summary}\n` +
                      `Decisions: ${s.decisions.join('; ')}\n` +
                      `Unfinished business: ${s.unfinishedDiscussions.join('; ')}\n\n` +
                      `Key Transcript dialog to continue from:\n` +
                      s.transcript.slice(-10).map(m => `${m.role === 'user' ? 'User' : 'MJ'}: ${m.text}`).join('\n');
                  } else {
                    result = `Session with ID ${args.session_id} not found. Use searchPastConversations first to find the correct session_id.`;
                  }
                  functionResponses.push({
                    id: call.id,
                    name: call.name,
                    response: { result }
                  });
                } else {
                  clientToolCalls.push(call);
                }
              }

              if (clientToolCalls.length > 0) {
                clientWs.send(JSON.stringify({ toolCall: { functionCalls: clientToolCalls } }));
              }
              
              if (functionResponses.length > 0) {
                session.sendToolResponse({ functionResponses });
              }

              if (memoryUpdated) {
                clientWs.send(JSON.stringify({ type: 'memory_updated' }));
              }
            }
          },
          onclose: (event: any) => {
            console.log("Live API session closed"); logToFile("Live API session closed");
            const wasUsable = attemptUsable;
            attemptUsable = false;
            if (wasUsable) liveSessionUsable = false;
            if (!wasUsable && rejectAttempt) {
              const reason = event?.reason || event?.code || "The Live API closed during setup.";
              rejectAttempt(new Error(String(reason)));
            }
            const index = activeGeminiSessions.indexOf(session);
            if (index !== -1) {
              activeGeminiSessions.splice(index, 1);
            }
            if (wasUsable && clientWs.readyState === clientWs.OPEN) {
              sendClientError("LIVE_SESSION_CLOSED", "MJ's voice service disconnected. Check the Gemini key and internet connection, then restart the session.");
              clientWs.close();
            }
          },
          onerror: (err: any) => {
            console.error("Live API Error:", err);
            const detail = err?.message || err?.error?.message || "The Gemini Live service reported an error.";
            if (!attemptUsable && rejectAttempt) rejectAttempt(new Error(detail));
            sendClientError("LIVE_API_ERROR", detail);
          }
        };

        if (attempt.useThinking) {
          liveConfig.thinkingConfig = { thinkingLevel: "minimal" };
        }

        const connectPromise = ai.live.connect({
          model: attempt.model,
          config: liveConfig,
          callbacks: liveCallbacks
        });

        connectPromise.then(candidate => {
          if (abandonedAttempt || clientClosed) candidate.close();
        }).catch(() => {});
        // Release any late connection after a timeout or user cancellation.
        session = await Promise.race([
          connectPromise,
          earlyFailure,
          new Promise((_, reject) => { setupTimer = setTimeout(() => reject(new Error("Connection timed out. API might be rate limited.")), 30000); })
        ]);
        
        if (clientClosed) { abandonedAttempt = true; session.close(); return; }
        activeGeminiSessions.push(session);
        attemptUsable = true;
        liveSessionUsable = true;

        console.log(`Successfully connected to Live API using model ${attempt.model}`);
        logToFile(`Successfully connected with model ${attempt.model}`);
        liveModelCooldowns.delete(attempt.model);
        sendClient({ type: "status", status: "ready", model: attempt.model, engine: primaryEngine, voice: voiceName });
        session.sendRealtimeInput({
          text: "[System: New voice session started] Give the user one short natural greeting and say you are ready.",
        });
        break;
      } catch (err: any) {
        abandonedAttempt = true;
        if (clientClosed) return;
        lastError = err;
        coolDownLiveModel(attempt.model, err);
        console.warn(`Connection failed with model ${attempt.model}:`, err.message || err);
        logToFile(`Connection failed with model ${attempt.model}: ${err.message || err}`);
      } finally { if (setupTimer) clearTimeout(setupTimer); }
    }

    if (!session || !liveSessionUsable) {
      console.error("All Live API connection attempts failed:", lastError);
      logToFile("All Live API connection attempts failed: " + (lastError?.message || lastError));
      sendClientError("LIVE_CONNECTION_FAILED", `Failed to connect to Gemini Live. Check that the Gemini API key is valid and has Live API access. Details: ${lastError?.message || lastError}`);
      clientWs.close();
      return;
    }

      clientWs.on("message", (data) => {
        try {
          const msg = JSON.parse(data.toString());
          const inputKind = classifyLiveInput(msg);
          if (!liveSessionUsable) return;
          if (inputKind === "audio") {
            session.sendRealtimeInput({
              audio: { mimeType: "audio/pcm;rate=16000", data: msg.audio }
            });
          } else if (inputKind === "video") {
            try {
              session.sendRealtimeInput({ video: { mimeType: "image/jpeg", data: validateScreenFrame(msg.video) } });
              sendClient({ type: "screen-frame-received", screenToken: msg.screenToken });
            } catch (e: any) {
              logToFile("Video error: " + e.message);
              sendClient({ type: "screen-error", message: "Screen frames could not be forwarded: " + e.message });
            }
          } else if (inputKind === "utterance") {
            // Garvis concept: Client performed VAD and sent a chunk
            if (!groqApiKey) {
               clientWs.send(JSON.stringify({ text: "[System: Groq API Key missing for STT]" }));
               return;
            }
            clientWs.send(JSON.stringify({ state: "processing" }));
            
            transcribeWithGroq(msg.audio, groqApiKey).then(async (transcribedText) => {
               if (!transcribedText || transcribedText.trim().length === 0) return;
               
               let finalPrompt = transcribedText;
               
               if (translationMode && targetLang) {
                   clientWs.send(JSON.stringify({ text: `[Translating to ${targetLang}] ${transcribedText}\n` }));
                   finalPrompt = `Translate the following text to ${targetLang}. Return ONLY the translated text, nothing else: ${transcribedText}`;
               } else {
                   clientWs.send(JSON.stringify({ text: `[Groq STT] ${transcribedText}\n` }));
               }

               const engineToUse = determineEngine(finalPrompt);
               if (engineToUse !== 'gemini') {
                   isRoutingActive = true;
                   handleBackgroundRouting(engineToUse, finalPrompt);
               } else {
                   if (session) {
                       logToFile(`Sending Groq transcribed text to Gemini Live: ${finalPrompt}`);
                       session.sendRealtimeInput({ text: finalPrompt });
                   }
               }
            });
            
          } else if (msg.type === "start") {
            logToFile("Received start message from client");
          } else if (msg.text) {
             logToFile("Received text from client: " + msg.text);
             transcript.push({ role: "user", text: msg.text, timestamp: new Date().toISOString() });
             injectContextIntoTelegram(`User said: "${msg.text}"`);
             
              const engineToUse = determineEngine(msg.text);
              if (engineToUse !== 'gemini') {
                isRoutingActive = true;
                isWaitingForGeminiTurnComplete = false;
                pendingEngineResponse = null;
                clientWs.send(JSON.stringify({ interrupted: true }));
                handleBackgroundRouting(engineToUse, msg.text);
              } else {
                session.sendRealtimeInput({ text: msg.text });
              }
          } else if (msg.toolResponse) {
            session.sendToolResponse({
              functionResponses: msg.toolResponse
            });
          }
        } catch (e: any) {
          console.error("Error processing client message:", e);
          sendClientError("CLIENT_MESSAGE_FAILED", e?.message || "MJ could not process the microphone or command message.");
        }
      });

      clientWs.on("close", async () => {
        activeClientSockets.delete(clientWs);
        logToFile("Client WS closed. Checking if we should summarize...");
        // @ts-ignore
        if (session.close) {
          // @ts-ignore
          session.close();
        }
        if (transcript.length >= 2) {
          try {
            logToFile(`Summarizing session with ${transcript.length} turns...`);
            await conversationManager.summarizeAndSaveSession(ai, transcript);
          } catch (err: any) {
            logToFile(`Error summarizing session: ${err.message}`);
          }
        } else {
          logToFile("Transcript too short to summarize.");
        }
      });
    } catch (err: any) {
      activeClientSockets.delete(clientWs);
      console.error("Failed to connect to Live API:", err);
      if (clientWs.readyState === clientWs.OPEN) {
        clientWs.send(JSON.stringify({
          type: "error",
          code: "SERVER_CONNECTION_FAILED",
          message: err?.message || "MJ could not start the voice connection."
        }));
      }
      clientWs.close();
    }
  });

  app.get("/api/health", (req, res) => {
    res.json({ status: "ok" });
  });

  app.post('/api/session-bootstrap', express.json({ limit: '300kb' }), (req, res) => {
    const body = req.body || {};
    const readSecret = (name: string) => {
      const value = typeof body[name] === 'string' ? body[name].trim() : '';
      if (value.length > 65_536) throw new Error(`${name} is too long.`);
      return value;
    };
    try {
      const token = randomBytes(32).toString('base64url');
      const expiresAt = Date.now() + 60_000;
      for (const [storedToken, config] of sessionBootstraps) {
        if (config.expiresAt < Date.now()) sessionBootstraps.delete(storedToken);
      }
      sessionBootstraps.set(token, {
        expiresAt,
        geminiApiKey: readSecret('geminiApiKey'),
        grokApiKey: readSecret('grokApiKey'),
        groqApiKey: readSecret('groqApiKey'),
        openaiApiKey: readSecret('openaiApiKey'),
        primaryEngine: String(body.primaryEngine || 'gemini').slice(0, 20),
        voiceEngine: String(body.voiceEngine || 'gemini').slice(0, 20),
        voiceName: String(body.voiceName || 'Charon').slice(0, 40),
        assistantName: normalizeAssistantName(body.assistantName),
        behaviorMode: String(body.behaviorMode || 'balanced').slice(0, 20),
        evidenceMode: String(body.evidenceMode || 'strict').slice(0, 20),
        proactiveMode: String(body.proactiveMode || 'critical-only').slice(0, 20),
        adminCommand: String(body.adminCommand || '').slice(0, 120),
        computerControlEnabled: body.computerControlEnabled === true,
        translationMode: body.translationMode === true,
        targetLang: String(body.targetLang || 'es').slice(0, 12),
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json({ token, expiresAt });
    } catch (error: any) {
      res.status(400).json({ error: error?.message || 'Invalid session configuration.' });
    }
  });

  app.get("/api/memories", (req, res) => {
    res.json(memoryManager.getMemories());
  });

  app.post("/api/memories", express.json(), (req, res) => {
    const { id, content, category } = req.body;
    if (!id || !content) {
      return res.status(400).json({ error: "id and content are required" });
    }
    const result = memoryManager.manageMemory('add', id, content, category);
    res.json({ success: !result.startsWith('Error'), message: result });
  });

  app.delete("/api/memories", (req, res) => {
    const result = memoryManager.manageMemory('delete_all');
    res.json({ success: true, message: result });
  });

  app.delete("/api/memories/:id", (req, res) => {
    const result = memoryManager.manageMemory('delete', req.params.id);
    res.json({ success: !result.startsWith('Error'), message: result });
  });

  app.get("/api/conversations", (req, res) => {
    res.json(conversationManager.getSessions());
  });

  app.get("/api/conversations/:id", (req, res) => {
    const session = conversationManager.getSessionById(req.params.id);
    if (!session) {
      return res.status(404).json({ error: "Session not found" });
    }
    res.json(session);
  });

  app.delete("/api/conversations/:id", (req, res) => {
    const success = conversationManager.deleteSession(req.params.id);
    res.json({ success, message: success ? "Session deleted successfully" : "Session not found" });
  });

  app.get("/api/public-apis/list", (req, res) => {
    res.json(POPULAR_PUBLIC_APIS);
  });

  app.post("/api/public-apis/execute", express.json(), async (req, res) => {
    try {
      const result = await handlePublicApiExecute(req.body);
      res.json({ success: true, ...result });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = process.env.MJ_DIST_DIR || path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    // The asterisk needs to be a wildcard path mapping depending on express version.
    // Express 4 uses `*`, Express 5 uses `*all`.
    // We are on Express 4.21.2, so `*` is correct.
    app.use((req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  httpServer.listen(PORT, "127.0.0.1", () => {
    console.log(`Server running on port ${PORT}`);
  });
}

startServer();
