import TelegramBot from 'node-telegram-bot-api';
import { GoogleGenAI, Type } from "@google/genai";
import { MemoryManager } from "./memoryManager";
import { ConversationManager, ChatMessage } from "./conversationManager";
import { ReminderManager } from "./src/reminderManager";
import { FileManager } from "./src/fileManager";
import fs from "fs";
import path from "path";
import os from "os";
import { logToFile, broadcastContextToGemini } from "./server";

const token = process.env.TELEGRAM_BOT_TOKEN;

let bot: TelegramBot | null = null;
let ai: GoogleGenAI | null = null;

const memoryManager = new MemoryManager();
const conversationManager = new ConversationManager();
const fileManager = new FileManager();

const chatHistories: Record<number, ChatMessage[]> = {};
const RECENT_CHATS_FILE = './.recent_chats.json';

// Load recent chats from file if it exists
let initialChats = [];
if (fs.existsSync(RECENT_CHATS_FILE)) {
  try {
    initialChats = JSON.parse(fs.readFileSync(RECENT_CHATS_FILE, 'utf8'));
  } catch(e) {}
}

const recentChatIds: Set<number> = new Set(initialChats);

function saveRecentChats() {
  fs.writeFileSync(RECENT_CHATS_FILE, JSON.stringify(Array.from(recentChatIds)), 'utf8');
}

const reminderManager = new ReminderManager((reminder) => {
  const msg = `⏰ REMINDER: ${reminder.text}`;
  if (reminder.chatId && bot) {
    bot.sendMessage(reminder.chatId, msg).catch(console.error);
  }
  broadcastContextToGemini('Reminder System', msg);
});

export function broadcastMessageToTelegram(message: string): boolean {
  if (!bot || recentChatIds.size === 0) {
    return false;
  }
  for (const chatId of recentChatIds) {
    bot.sendMessage(chatId, message).catch(console.error);
  }
  return true;
}

export function injectContextIntoTelegram(message: string) {
  for (const chatId in chatHistories) {
    chatHistories[chatId].push({ role: 'user', text: `[System Notification] Context from Web App session: ${message}`, timestamp: new Date().toISOString() });
    if (chatHistories[chatId].length > 40) {
      chatHistories[chatId].shift();
    }
  }
}

export function initTelegramBot() {
  if (bot) return bot;

  if (!token) {
    console.log("No Telegram token found, skipping Telegram bot initialization.");
    return null;
  }

  bot = new TelegramBot(token, { polling: true });
  bot.on("polling_error", (err) => { if ((err as any).code !== "EFATAL" && err.message && err.message.includes("409")) return; console.error("Telegram polling error:", err); });
  console.log("Telegram bot started.");
  logToFile("Telegram bot started.");

  const handleMessage = async (msg: any) => { fs.appendFileSync("/tmp/server_debug.log", "Telegram msg received: " + (msg.text || "no text") + "\n");
    const chatId = msg.chat.id;
    const text = msg.text || '';
    
    if (!text && !msg.voice && !msg.document) return;
    if (!recentChatIds.has(chatId)) {
        recentChatIds.add(chatId);
        saveRecentChats();
    }

    if (!ai) {
      if (!process.env.GEMINI_API_KEY) {
        bot!.sendMessage(chatId, "I am MJ, but my Gemini API key is missing on the server.").catch(console.error);
        return;
      }
      ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY, httpOptions: { timeout: 120000 } });
    }

    if (!chatHistories[chatId]) {
      chatHistories[chatId] = [];
    }

    if (text === '/start') {
        bot!.sendMessage(chatId, "Hello! I am MJ. I am now connected to your Telegram. How can I help you today?").catch(console.error);
        return;
    }

    try {
        bot!.sendChatAction(chatId, 'typing').catch(() => {});
        
        let fileUri = "";
        let mimeType = "";
        
        if (msg.voice) {
            const fileId = msg.voice.file_id;
            const fileLink = await bot!.getFileLink(fileId);
            
            const response = await fetch(fileLink);
            const arrayBuffer = await response.arrayBuffer();
            const buffer = Buffer.from(arrayBuffer);
            
            const tempFilePath = path.join(os.tmpdir(), `voice_${Date.now()}.ogg`);
            fs.writeFileSync(tempFilePath, buffer);
            
            const uploadedFile = await ai.files.upload({
                file: tempFilePath,
                config: { mimeType: 'audio/ogg' }
            });
            fileUri = uploadedFile.uri;
            mimeType = 'audio/ogg';
        } else if (msg.document) {
            const fileId = msg.document.file_id;
            const fileLink = await bot!.getFileLink(fileId);
            
            const response = await fetch(fileLink);
            const arrayBuffer = await response.arrayBuffer();
            const buffer = Buffer.from(arrayBuffer);
            
            const tempFilePath = path.join(os.tmpdir(), msg.document.file_name || `doc_${Date.now()}`);
            fs.writeFileSync(tempFilePath, buffer);
            
            const uploadedFile = await ai.files.upload({
                file: tempFilePath,
                config: { mimeType: msg.document.mime_type || 'text/plain' }
            });
            fileUri = uploadedFile.uri;
            mimeType = msg.document.mime_type || 'text/plain';
        }
        
if (text) {
            chatHistories[chatId].push({ role: 'user', text: text, timestamp: new Date().toISOString() });
            broadcastContextToGemini('Telegram', text);
        } else if (msg.voice) {
            chatHistories[chatId].push({ role: 'user', text: "[Voice Note Sent]", timestamp: new Date().toISOString() });
            broadcastContextToGemini('Telegram', "[Voice Note Sent]");
        } else if (msg.document) {
            const cap = msg.caption || "[Document Uploaded]";
            chatHistories[chatId].push({ role: 'user', text: cap, timestamp: new Date().toISOString() });
            broadcastContextToGemini('Telegram', cap);
        }

        // Keep history size manageable
        if (chatHistories[chatId].length > 40) {
            chatHistories[chatId] = chatHistories[chatId].slice(-40);
        }
        
        const systemInstruction = `You are MJ, a highly intelligent and capable assistant (like Jarvis). \nYou are currently chatting with the user on Telegram. Provide concise and helpful answers. \nYou have robust capabilities:\n1. Setting reminders (call setReminder).\n2. Remote file management (call listFiles, readFile, writeFile).\n3. Analyzing data and generating charts: if the user uploads data and asks for a chart, analyze it and reply with a QuickChart.io URL markdown image link. Example: ![Chart](https://quickchart.io/chart?c={...})\n4. Providing Context-Aware Programming Resources.\nYou can provide real-time information by using your internal capabilities.\n\nMemory System:\nYou have a world-class persistent memory system. When the user tells you a fact, preference, or a strict rule (e.g. "always do this", "never do that"), you MUST IMMEDIATELY call the manageMemory tool to save it.\nRetrieve and use these memories naturally in conversation to show you know them. If you need to delete or update an older memory and don't know the fact_id, you MUST call the listMemories tool first to find the correct fact_id, then proceed to delete or update it.\n\nHere are the facts you currently remember about the user:\n${memoryManager.getMemoryContext()}\n\n${memoryManager.getStrictRulesContext()}`;
        
const rawHistory = chatHistories[chatId];
        const formattedHistory: any[] = [];
        let currentRole = "";
        let currentParts: any[] = [];

        for (const m of rawHistory) {
            const r = m.role === 'user' ? 'user' : 'model';
            if (r === currentRole) {
                currentParts.push({ text: m.text });
            } else {
                if (currentRole) {
                    formattedHistory.push({ role: currentRole, parts: currentParts });
                }
                currentRole = r;
                currentParts = [{ text: m.text }];
            }
        }
if (currentRole) {
            formattedHistory.push({ role: currentRole, parts: currentParts });
        }
        
        let startIndex = 0;
        for (let i = 0; i < formattedHistory.length; i++) {
            if (formattedHistory[i].role === 'user') {
                startIndex = i;
                break;
            }
        }
        
        let historyParts: any[] = formattedHistory.slice(startIndex);
        if (historyParts.length === 0 && text) {
            historyParts = [{ role: 'user', parts: [{ text: text }] }];
        }
        
        if (fileUri) {
            historyParts[historyParts.length - 1] = {
                role: 'user',
                parts: [
                    {
                        fileData: {
                            fileUri: fileUri,
                            mimeType: mimeType
                        }
                    },
                    { text: msg.caption || "Please process this file." }
                ]
            };
        }
        
        const tools: any[] = [
          
          {
            functionDeclarations: [
              {
                name: "manageMemory",
                description: "Adds, updates, or deletes a memory fact or rule. Use this IMMEDIATELY when the user tells you something to remember.",
                parameters: {
                  type: Type.OBJECT,
                  properties: {
                    action: {
                      type: Type.STRING,
                      description: "'add', 'update', or 'delete'"
                    },
                    fact_id: {
                      type: Type.STRING,
                      description: "A short, unique underscore_separated identifier for the fact (e.g., 'user_name', 'project_status'). MUST be provided for all actions."
                    },
                    content: {
                      type: Type.STRING,
                      description: "The full text of the fact to remember. Required for 'add' and 'update'."
                    },
                    category: {
                      type: Type.STRING,
                      description: "Category of the memory (e.g., 'strict_rules', 'personal_info', 'project_details', 'general'). Use 'strict_rules' for behavioral rules the user sets."
                    },
                    tags: {
                      type: Type.ARRAY,
                      items: { type: Type.STRING },
                      description: "Optional tags to help categorize the memory."
                    },
                    importance_score: {
                      type: Type.NUMBER,
                      description: "Importance of the memory from 1-10, where 10 is core identity/facts."
                    }
                  },
                  required: ["action", "fact_id"]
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
                name: "listFiles",
                description: "List files in a directory.",
                parameters: {
                  type: Type.OBJECT,
                  properties: {
                    dirPath: { type: Type.STRING, description: "Directory path (default: '.')" }
                  }
                }
              },
              {
                name: "readFile",
                description: "Read a file's content.",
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
                description: "Write content to a file.",
                parameters: {
                  type: Type.OBJECT,
                  properties: {
                    filePath: { type: Type.STRING, description: "File path to write." },
                    content: { type: Type.STRING, description: "Content to write." }
                  },
                  required: ["filePath", "content"]
                }
              }
            ]
          }
        ];

        const generateWithRetry = async (history, tools, maxRetries = 3) => {
            let lastError;
            for (let i = 0; i < maxRetries; i++) {
                try {
                    return await ai.models.generateContent({
                      model: 'gemini-2.5-flash',
                      contents: history,
                      config: {
                        systemInstruction: systemInstruction,
                        tools: tools
                      }
                    });
                } catch (e) {
                    lastError = e;
                    console.log(`Retrying generation (${i + 1}/${maxRetries}) due to error: ${e.message}`);
                    if (e.message && e.message.includes("429")) {
                      try {
                        console.log("Falling back to gemini-2.5-flash-lite due to rate limit.");
                        return await ai.models.generateContent({
                          model: 'gemini-2.5-flash-lite',
                          contents: history,
                          config: {
                            systemInstruction: systemInstruction,
                            tools: tools
                          }
                        });
                      } catch (fallbackError) {
                          console.log("Fallback also failed: " + fallbackError.message);
                      }
                    }
                    await new Promise(res => setTimeout(res, 3000 * (i + 1))); // Exponential backoff
                }
            }
            throw lastError;
        };

        let response = await generateWithRetry(historyParts, tools);

        // Handle function calls
        if (response.functionCalls && response.functionCalls.length > 0) {
            const functionResponses = [];
            for (const call of response.functionCalls) {
                let result = "";
                try {
                    const args = call.args as any;
                    if (call.name === "setReminder") {
                        result = reminderManager.addReminder(args.text, args.dueTime, chatId);
                                        } else if (call.name === "manageMemory") {
                        result = memoryManager.manageMemory(args.action, args.fact_id, args.content, args.category, args.importance_score, args.tags);
                    } else if (call.name === "listMemories") {
                        result = memoryManager.getMemoryContext();
                    } else if (call.name === "listFiles") {
                        result = fileManager.listFiles(args.dirPath);
                    } else if (call.name === "readFile") {
                        result = fileManager.readFile(args.filePath);
                    } else if (call.name === "writeFile") {
                        result = fileManager.writeFile(args.filePath, args.content);
                    }
                } catch (e: any) {
                    result = `Error: ${e.message}`;
                }
                functionResponses.push({
                    name: call.name,
                    response: { result }
                });
            }
            
            historyParts.push({ role: 'model', parts: response.functionCalls.map(c => ({ functionCall: c })) });
            historyParts.push({ role: 'user', parts: functionResponses.map(r => ({ functionResponse: r })) });
            
            response = await generateWithRetry(historyParts, tools);
        }

        const replyText = response.text || 'Sorry, I have no response.';
        chatHistories[chatId].push({ role: 'model', text: replyText, timestamp: new Date().toISOString() });
        broadcastContextToGemini('Telegram (Your own response to the user via Telegram bot)', replyText);
        
        bot!.sendMessage(chatId, replyText).catch(console.error);
    } catch (e: any) {
        console.error("Telegram bot error:", e); fs.appendFileSync("/tmp/server_debug.log", "Telegram Bot Error: " + (e.stack || e) + "\n");
        let errorMsg = "I encountered an error processing your request.";
        if (e.message && e.message.includes("quota")) {
           errorMsg = "My AI brain has exceeded its daily free quota for Gemini API. Please try again later or upgrade your API tier.";
        } else if (e.message && e.message.includes("429")) {
           errorMsg = "I am currently rate limited by the AI provider. Please try again in a minute.";
        }
        bot!.sendMessage(chatId, errorMsg).catch(console.error);
    }
  };

  bot.on('message', handleMessage);
  bot.on('channel_post', handleMessage);

  return bot;
}
