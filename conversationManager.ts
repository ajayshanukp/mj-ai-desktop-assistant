import fs from 'fs';
import path from 'path';
import { GoogleGenAI, Type } from '@google/genai';

const DATA_DIR = process.env.MJ_DATA_DIR || process.cwd();
fs.mkdirSync(DATA_DIR, { recursive: true });
const CONVERSATIONS_FILE = path.join(DATA_DIR, 'conversations.json');

export interface ChatMessage {
  role: 'user' | 'model';
  text: string;
  timestamp: string;
}

export interface ConversationSession {
  id: string; // unique session identifier
  startedAt: string;
  endedAt: string;
  topic: string; // Concise title of the session
  summary: string; // Thorough detailed multi-paragraph summary
  decisions: string[]; // Decisions made together
  unfinishedDiscussions: string[]; // Tasks left unfinished / plans
  userPreferences: string[]; // User preferences / corrections spotted
  transcript: ChatMessage[];
}

export class ConversationManager {
  private sessions: ConversationSession[] = [];

  constructor() {
    this.load();
  }

  private load() {
    try {
      if (fs.existsSync(CONVERSATIONS_FILE)) {
        const data = fs.readFileSync(CONVERSATIONS_FILE, 'utf-8');
        this.sessions = JSON.parse(data) as ConversationSession[];
      }
    } catch (e) {
      console.error('Failed to load conversations:', e);
    }
  }

  private save() {
    try {
      const data = JSON.stringify(this.sessions, null, 2);
      fs.writeFileSync(CONVERSATIONS_FILE, data, 'utf-8');
    } catch (e) {
      console.error('Failed to save conversations:', e);
    }
  }

  public getSessions(): ConversationSession[] {
    return this.sessions;
  }

  public getSessionById(id: string): ConversationSession | undefined {
    return this.sessions.find(s => s.id === id);
  }

  public deleteSession(id: string): boolean {
    const initialLength = this.sessions.length;
    this.sessions = this.sessions.filter(s => s.id !== id);
    if (this.sessions.length < initialLength) {
      this.save();
      return true;
    }
    return false;
  }

  /** Summarizes an active conversation with a bounded model fallback ladder. */
  public async summarizeAndSaveSession(
    ai: GoogleGenAI,
    transcript: ChatMessage[]
  ): Promise<ConversationSession | null> {
    if (!transcript || transcript.length < 2) {
      console.log('Transcript too short to summarize.');
      return null;
    }

    try {
      const startedAt = transcript[0].timestamp || new Date().toISOString();
      const endedAt = transcript[transcript.length - 1].timestamp || new Date().toISOString();
      const sessionId = `session_${new Date(startedAt).getTime()}`;

      const transcriptString = transcript
        .map(msg => `${msg.role === 'user' ? 'User' : 'MJ'}: ${msg.text}`)
        .join('\n');

      const prompt = `Analyze this conversation transcript between a User and MJ (an AI assistant). 
Generate a structured summary containing:
1. A concise, highly descriptive topic or title for this session (e.g. "React component debug" or "Drafting marketing emails").
2. A thorough, detailed, multi-paragraph summary of what was discussed, what was worked on, user's input/goals, and MJ's contributions.
3. Specific decisions, choices, or agreements made during the conversation.
4. Tasks left incomplete, issues left unresolved, or explicit plans for future work.
5. Specific user preferences, habits, or corrections stated by the user during the chat (e.g., 'prefers to be called boss', 'wants CSS in separate file').

Transcript:
${transcriptString}`;

      let parsed: any = null;

      const summaryModels = ['gemini-2.5-flash', 'gemini-2.5-flash-lite'];
      for (const model of summaryModels) {
        try {
          const response = await ai.models.generateContent({
            model,
            contents: prompt,
            config: {
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  topic: { type: Type.STRING, description: 'Concise title/topic for this session.' },
                  summary: { type: Type.STRING, description: 'Detailed multi-paragraph summary of the session.' },
                  decisions: { type: Type.ARRAY, items: { type: Type.STRING }, description: 'Decisions made together.' },
                  unfinishedDiscussions: { type: Type.ARRAY, items: { type: Type.STRING }, description: 'Tasks left unfinished or next steps.' },
                  userPreferences: { type: Type.ARRAY, items: { type: Type.STRING }, description: 'User preferences or corrections.' },
                },
                required: ['topic', 'summary', 'decisions', 'unfinishedDiscussions', 'userPreferences'],
              },
            },
          });
          if (response.text) {
            parsed = JSON.parse(response.text);
            break;
          }
        } catch (modelError) {
          console.error(`Session summarization failed with ${model}; trying the next available model.`, modelError);
        }
      }

      if (!parsed) {
        // High quality programmatic fallback when all model options are overloaded/down
        const userMessages = transcript.filter(m => m.role === 'user');
        const firstUserMsg = userMessages[0]?.text || '';
        let topic = 'General Voice Chat';
        
        // Try to find a good descriptive topic from first user message
        if (firstUserMsg) {
          const cleanMsg = firstUserMsg.replace(/[^a-zA-Z0-9\s]/g, '').trim();
          const words = cleanMsg.split(/\s+/);
          if (words.length > 5) {
            topic = words.slice(0, 5).join(' ') + '...';
          } else {
            topic = firstUserMsg.length > 30 ? firstUserMsg.slice(0, 27) + '...' : firstUserMsg;
          }
        }
        
        // Build a nice detailed paragraph summary based on the length and speakers
        const totalMessages = transcript.length;
        const mjMessages = transcript.filter(m => m.role === 'model').length;
        
        let summaryDetail = `An active voice session conducted with MJ. `;
        if (firstUserMsg) {
          summaryDetail += `The conversation initiated with the user saying: "${firstUserMsg.length > 120 ? firstUserMsg.slice(0, 117) + '...' : firstUserMsg}". `;
        }
        summaryDetail += `A total of ${totalMessages} turns were exchanged (${userMessages.length} from user, ${mjMessages} from MJ). `;
        
        // Let's list a preview of the discussion turns
        const transcriptPreview = transcript
          .slice(0, 3)
          .map(m => `${m.role === 'user' ? 'User' : 'MJ'}: "${m.text.length > 60 ? m.text.slice(0, 57) + '...' : m.text}"`)
          .join('; ');
          
        if (transcriptPreview) {
          summaryDetail += `Preview of the initial turns: [ ${transcriptPreview} ].`;
        }

        parsed = {
          topic: topic,
          summary: summaryDetail,
          decisions: ['Saved successfully via offline local fallback mode.'],
          unfinishedDiscussions: ['Review this voice transcript block in the active list.'],
          userPreferences: []
        };
      }

      const session: ConversationSession = {
        id: sessionId,
        startedAt,
        endedAt,
        topic: parsed.topic || 'Untitled Chat',
        summary: parsed.summary || 'No summary available.',
        decisions: parsed.decisions || [],
        unfinishedDiscussions: parsed.unfinishedDiscussions || [],
        userPreferences: parsed.userPreferences || [],
        transcript: transcript, // store the full transcript for natural resumption
      };

      this.sessions.push(session);
      // Sort sessions: newest first
      this.sessions.sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime());
      this.save();

      console.log(`Successfully summarized and saved session: ${session.topic}`);
      return session;
    } catch (e) {
      console.error('Failed to summarize and save session:', e);
      return null;
    }
  }

  /**
   * Uses Gemini to find the most relevant past conversation based on a query or topic.
   */
  public async searchSessions(
    ai: GoogleGenAI,
    query: string
  ): Promise<{ relevantSessions: ConversationSession[]; explanation: string }> {
    if (this.sessions.length === 0) {
      return { relevantSessions: [], explanation: 'No past conversations found.' };
    }

    try {
      const sessionList = this.sessions.map(s => ({
        id: s.id,
        topic: s.topic,
        startedAt: s.startedAt,
        summary: s.summary,
        unfinishedDiscussions: s.unfinishedDiscussions
      }));

      const prompt = `Given the search query: "${query}" and the following list of past conversation sessions, identify the 1 or 2 most relevant sessions that discuss this topic or can help resume where the user left off.
Return a JSON object with:
1. 'relevantSessionIds': an array of the ID strings of the selected sessions.
2. 'explanation': a brief 1-2 sentence explanation of why these are relevant.

Sessions:
${JSON.stringify(sessionList, null, 2)}`;

      const response = await ai.models.generateContent({
        model: 'gemini-2.5-flash',
        contents: prompt,
        config: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              relevantSessionIds: { type: Type.ARRAY, items: { type: Type.STRING } },
              explanation: { type: Type.STRING }
            },
            required: ['relevantSessionIds', 'explanation']
          }
        }
      });

      const parsed = JSON.parse(response.text || '{}');
      const selectedIds: string[] = parsed.relevantSessionIds || [];
      const explanation: string = parsed.explanation || 'Matches found based on topic similarity.';

      const matched = this.sessions.filter(s => selectedIds.includes(s.id));
      return {
        relevantSessions: matched.length > 0 ? matched : this.sessions.slice(0, 2),
        explanation
      };
    } catch (e) {
      console.error('Error in searchSessions:', e);
      // Fallback: simple text keyword matching or most recent sessions
      const matched = this.sessions.filter(s => 
        s.topic.toLowerCase().includes(query.toLowerCase()) || 
        s.summary.toLowerCase().includes(query.toLowerCase())
      );
      return {
        relevantSessions: matched.length > 0 ? matched : this.sessions.slice(0, 2),
        explanation: 'Fell back to simple text keyword search due to processing error.'
      };
    }
  }

  /**
   * Generates a context block of past sessions for the system instruction.
   */
  public getSessionsContext(): string {
    if (this.sessions.length === 0) {
      return 'No previous conversation sessions recorded yet.';
    }

    // List the top 5 most recent sessions
    const recent = this.sessions.slice(0, 5);
    let context = 'PAST CONVERSATION SESSIONS (retrieved across sessions):\n';
    for (const s of recent) {
      context += `\n[Session ID: ${s.id}] Date: ${new Date(s.startedAt).toLocaleDateString()}
Topic: "${s.topic}"
Summary: ${s.summary}
Decisions: ${s.decisions.length > 0 ? s.decisions.join('; ') : 'None'}
Unresolved/Next Steps: ${s.unfinishedDiscussions.length > 0 ? s.unfinishedDiscussions.join('; ') : 'None'}
User Preferences Spotted: ${s.userPreferences.length > 0 ? s.userPreferences.join('; ') : 'None'}
`;
    }
    return context;
  }
}
