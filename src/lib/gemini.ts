import { recordGeminiRestUsage, recordGeminiRateLimit } from './modelUsageTracker';

export interface GeminiFunctionCall {
  name:
    | 'open_application'
    | 'play_spotify'
    | 'control_media'
    | 'search_web'
    | 'system_action'
    | 'schedule_routine'
    | 'add_todo'
    | 'manage_notes'
    | 'clipboard_action'
    | 'check_calendar'
    | 'get_scheduled_tasks'
    | 'find_and_point'
    | 'computer_action'
    | 'build_website'
    | 'compose_email'
    | 'read_emails'
    | 'send_message'
    | 'create_calendar_event'
    | 'convert_file'
    | 'start_focus_timer'
    | 'remember_user_fact';
  args: Record<string, any>;
}

export interface ChatHistoryTurn {
  role: 'user' | 'model';
  text: string;
}

export interface DesktopContextSnapshot {
  localTime?: string;
  activeApp?: string;
  windowTitle?: string;
  browserUrl?: string;
  nowPlaying?: string;
  mediaAppVolume?: number;
  mediaAppMuted?: boolean;
  timerStatus?: string;
  stickyNotesSummary?: string;
  todosSummary?: string;
  clipboardPreview?: string;
  screenText?: string;
  visibleUiElements?: string;
  connectedApps?: string[];
  gamingActive?: string;
  dndActive?: boolean;
}

export interface GeminiActionResponse {
  speech: string;
  text?: string;
  transcript?: string;
  functionCall?: GeminiFunctionCall;
  functionCalls?: GeminiFunctionCall[];
  action?: string;
  target?: string;
  query?: string;
  modelUsed?: string;
}

// Fast-tier models (high daily free-tier RPD, sub-second latency for straightforward 1-step intents)
export const VISION_AND_QUERY_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-flash-lite-latest',
  'gemini-3.5-flash',
  'gemini-3.6-flash',
  'gemini-3.8-flash',
  'gemini-3.7-flash',
  'gemini-3.1-flash-lite',
  'gemini-flash-latest',
];

// Smart-tier models (stronger multi-tool reasoning, pronoun resolution & nuanced intent; auto-cascades to flash-lite on 429)
export const SMART_INTENT_MODELS = [
  'gemini-3.5-flash',
  'gemini-flash-latest',
  'gemini-3.6-flash',
  'gemini-3.8-flash',
  'gemini-3.7-flash',
  'gemini-3.5-flash-lite',
  'gemini-flash-lite-latest',
];

export const DICTATION_TEXT_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-flash-lite-latest',
  'gemini-3.5-flash',
  'gemini-3.6-flash',
  'gemini-3.8-flash',
];

export const AUDIO_TRANSCRIBE_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-flash-lite-latest',
  'gemini-3.5-flash',
  'gemini-3.6-flash',
  'gemini-3.8-flash',
];

// Cooldown cache so rate-limited (429) or unavailable (404) models are skipped in 0ms
const cooldownModels = new Map<string, number>();
// Sticky fastest working model per pool so subsequent turns skip probing unavailable models
const preferredModelByPool = new Map<string, string>();

function isModelCoolingDown(model: string): boolean {
  const expiry = cooldownModels.get(model);
  if (!expiry) return false;
  if (Date.now() > expiry) {
    cooldownModels.delete(model);
    return false;
  }
  return true;
}

function setModelCooldown(model: string, ms = 90_000) {
  cooldownModels.set(model, Date.now() + ms);
}

/**
 * Reads active SKILL.md files stored in Kibo's Skills Manager and formats them for prompt injection.
 */
export function getActiveSkillsPromptBlock(scope: 'all' | 'custom_only' = 'all'): string {
  if (typeof window === 'undefined') return '';
  try {
    const raw = localStorage.getItem('kibo_skills_list');
    if (!raw) return '';
    const skills = JSON.parse(raw);
    if (!Array.isArray(skills)) return '';
    const active = skills.filter((s: any) => {
      if (!s || !s.enabled || !s.content) return false;
      if (scope === 'custom_only') {
        // On non-web-build turns, always apply custom user-imported/created skills and non-web built-in skills,
        // while skipping heavy frontend-only built-in packs so ordinary chat stays lean and fast.
        if (s.builtIn && (s.id === 'skill_frontend_taste' || s.id === 'skill_interactive_game')) {
          return false;
        }
      }
      return true;
    });
    if (active.length === 0) return '';

    // Allow rich stacked SKILL.md files (up to 8,000 chars each, 32,000 chars total across enabled skills)
    let remainingBudget = 32000;
    const blocks: string[] = [];
    for (const s of active) {
      if (remainingBudget < 400) break;
      const perSkillCap = Math.min(8000, remainingBudget);
      const body = String(s.content).trim().slice(0, perSkillCap);
      remainingBudget -= body.length;
      blocks.push(`### ACTIVE SKILL: ${s.name} (${s.fileName || 'SKILL.md'})\n${body}`);
    }

    const multiSkillDirective = active.length > 1
      ? `\n\n=== MULTI-SKILL HARMONIZATION DIRECTIVE ===\n` +
        `You have ${active.length} active skills enabled (${active.map((s: any) => s.name).join(', ')}).\n` +
        `CRITICAL RULE: NEVER follow only one skill and ignore the others. Synthesize ALL enabled skills consecutively in order - layer their visual taste, typography, motion, domain rules, and full interactivity standards into one unified, studio-grade output.\n` +
        `=== END OF MULTI-SKILL DIRECTIVE ===\n`
      : '';

    return `\n\n=== USER-ENABLED SKILL.MD INSTRUCTIONS (FOLLOW STRICTLY WHEN APPLICABLE) ===\n${blocks.join('\n\n')}${multiSkillDirective}\n=== END OF SKILLS ===`;
  } catch (_) {
    return '';
  }
}

export function savePersistentUserMemory(patch: { userName?: string; fact?: string }) {
  if (typeof window === 'undefined') return;
  try {
    const settingsPatch: Record<string, any> = {};
    if (patch.userName && patch.userName.trim()) {
      const cleanName = patch.userName.trim().replace(/[.,!?]+$/, '');
      localStorage.setItem('kibo_user_name', cleanName);
      settingsPatch.kibo_user_name = cleanName;
      window.dispatchEvent(new CustomEvent('kibo-user-memory-updated', { detail: { userName: cleanName } }));
    }
    if (patch.fact && patch.fact.trim()) {
      const cleanFact = patch.fact.trim();
      const rawFacts = localStorage.getItem('kibo_user_memory');
      let facts: string[] = [];
      try {
        if (rawFacts) facts = JSON.parse(rawFacts);
      } catch (_) {}
      if (!Array.isArray(facts)) facts = [];
      if (!facts.includes(cleanFact)) {
        facts = [cleanFact, ...facts].slice(0, 30);
        localStorage.setItem('kibo_user_memory', JSON.stringify(facts));
        settingsPatch.kibo_user_memory = JSON.stringify(facts);
      }
    }
    if (Object.keys(settingsPatch).length > 0) {
      (window as any).kiboAPI?.saveStoredSettings?.(settingsPatch);
    }
  } catch (_) {}
}

export function forgetPersistentUserMemory(keyword: string): { removed: number; remaining: number } {
  if (typeof window === 'undefined') return { removed: 0, remaining: 0 };
  const q = String(keyword || '').trim().toLowerCase();
  if (!q) return { removed: 0, remaining: 0 };
  try {
    const rawFacts = localStorage.getItem('kibo_user_memory');
    let facts: string[] = [];
    if (rawFacts) {
      try {
        const parsed = JSON.parse(rawFacts);
        if (Array.isArray(parsed)) facts = parsed;
      } catch (_) {}
    }
    const before = facts.length;
    const next =
      q === 'all' || q === 'everything' || q === 'all facts'
        ? []
        : facts.filter((f) => !String(f).toLowerCase().includes(q));
    const removed = before - next.length;
    if (removed > 0) {
      localStorage.setItem('kibo_user_memory', JSON.stringify(next));
      (window as any).kiboAPI?.saveStoredSettings?.({ kibo_user_memory: JSON.stringify(next) });
    }
    return { removed, remaining: next.length };
  } catch (_) {
    return { removed: 0, remaining: 0 };
  }
}

export function extractAndSaveUserMemoryFromInput(userPrompt: string): { extractedName?: string } {
  if (!userPrompt) return {};
  const text = userPrompt.trim();
  // Only regex-extract on unambiguous explicit name statements (never bare "I'm <word>" which false-triggers
  // on "I'm doing great", "I'm hungry", etc. - Gemini's remember_user_fact tool handles natural intros).
  const namePatterns = [
    /\b(?:my\s+name\s+is|change\s+my\s+name\s+to|set\s+my\s+name\s+to)\s+([a-zA-Z]{2,22})(?:\b|[.,!?]|$)/i,
    /\b(?:you\s+can\s+call\s+me|call\s+me)\s+([a-zA-Z]{2,22})(?:\b|[.,!?]|$)/i,
  ];
  const stopWords = new Set([
    'going', 'trying', 'looking', 'working', 'ready', 'here', 'back', 'good', 'great', 'fine',
    'happy', 'sad', 'tired', 'using', 'asking', 'talking', 'testing', 'building', 'feeling',
    'converting', 'playing', 'watching', 'listening', 'running', 'opening', 'having', 'getting',
    'doing', 'making', 'wondering', 'not', 'sure', 'sorry', 'kibo', 'later', 'soon', 'tomorrow',
    'tonight', 'now', 'when', 'maybe', 'please', 'something', 'anything', 'up', 'in', 'out',
    'off', 'on', 'over', 'there', 'home', 'again', 'crazy', 'stupid', 'weird', 'dumb', 'bro',
  ]);
  for (const rx of namePatterns) {
    const m = text.match(rx);
    if (m && m[1]) {
      const candidate = m[1].trim();
      if (!stopWords.has(candidate.toLowerCase())) {
        const formatted = candidate.charAt(0).toUpperCase() + candidate.slice(1);
        savePersistentUserMemory({ userName: formatted, fact: `User introduced themselves as ${formatted}` });
        return { extractedName: formatted };
      }
    }
  }
  return {};
}

export function getUserMemoryPromptBlock(): string {
  if (typeof window === 'undefined') return '';
  try {
    const userName = (localStorage.getItem('kibo_user_name') || '').trim();
    const rawFacts = localStorage.getItem('kibo_user_memory');
    let facts: string[] = [];
    if (rawFacts) {
      try {
        facts = JSON.parse(rawFacts);
      } catch (_) {}
    }
    if (!userName && (!Array.isArray(facts) || facts.length === 0)) return '';
    const lines: string[] = [];
    if (userName) {
      lines.push(`User's Name: ${userName} (Always remember their name is ${userName} across sessions and greet/address them naturally when appropriate.)`);
    }
    if (Array.isArray(facts) && facts.length > 0) {
      lines.push(`Remembered User Facts:\n${facts.map((f) => `- ${f}`).join('\n')}`);
    }
    return `\n\n=== PERSISTENT USER MEMORY ===\n${lines.join('\n')}\n=== END OF MEMORY ===`;
  } catch (_) {
    return '';
  }
}

export const GEMINI_TOOLS = [
  {
    functionDeclarations: [
      {
        name: 'open_application',
        description: 'Launch any installed desktop software, game, website, Windows utility, or open any local file or document (e.g. "notes.docx", "report.pdf", "kibo.txt", "Spotify", "Chrome") on the user PC. DO NOT call this when user asks to compose, write, or send an email (use compose_email instead).',
        parameters: {
          type: 'OBJECT',
          properties: {
            appName: {
              type: 'STRING',
              description: 'Application, website, or document/file name to open, e.g. "notes.docx", "spotify", "discord", "chrome", "vscode", "kibo.txt"',
            },
          },
          required: ['appName'],
        },
      },
      {
        name: 'compose_email',
        description: 'Send or draft an email directly using the user connected Gmail account via Composio (no manual Send click needed when Gmail is connected). Use mode="send" whenever the user asks to email/send an email to someone; use mode="draft" ONLY when the user explicitly asks to draft/save a draft.',
        parameters: {
          type: 'OBJECT',
          properties: {
            recipient: {
              type: 'STRING',
              description: 'Target email address (e.g. "ali@gmail.com") OR person name (e.g. "Ali" - Kibo can look up their email from Gmail history)',
            },
            subject: {
              type: 'STRING',
              description: 'Clear, concise subject line for the email',
            },
            body: {
              type: 'STRING',
              description: 'Complete, ready-to-send email body text written naturally in the user voice',
            },
            mode: {
              type: 'STRING',
              enum: ['send', 'draft'],
              description: 'Use "send" to send immediately without manual click, or "draft" only when user explicitly asked for a draft',
            },
          },
          required: ['recipient', 'subject', 'body'],
        },
      },
      {
        name: 'read_emails',
        description: 'Check, read, or search the user Gmail inbox via Composio (e.g. "check my latest emails", "did Sarah email me?", "summarize unread emails").',
        parameters: {
          type: 'OBJECT',
          properties: {
            query: {
              type: 'STRING',
              description: 'Optional Gmail search query (e.g. "is:unread", "from:Sarah", "invoice", or "in:inbox")',
            },
            maxResults: {
              type: 'NUMBER',
              description: 'Number of emails to fetch (1-10, default 5)',
            },
          },
        },
      },
      {
        name: 'send_message',
        description: 'Send a direct message or channel message autonomously via connected Slack or Discord Bot (e.g. "send a message to #general on Slack saying deploy is live", "DM Ali on Slack saying I am 5 mins late", "post in #announcements on MyServer in Discord saying raid starts at 9").',
        parameters: {
          type: 'OBJECT',
          properties: {
            platform: {
              type: 'STRING',
              enum: ['slack', 'discord'],
              description: 'Messaging platform ("slack" or "discord")',
            },
            recipientOrChannel: {
              type: 'STRING',
              description: 'ONLY the clean channel name (e.g. "general", "announcements") or person/username for Slack DM. If reading from a Discord window title like "#general | My Server - Discord", extract ONLY "general" here and put "My Server" in serverName.',
            },
            serverName: {
              type: 'STRING',
              description: 'Optional Discord server/guild name ONLY (e.g. "My Server", without the channel name or "- Discord") when sending to a Discord channel',
            },
            message: {
              type: 'STRING',
              description: 'Exact message text to send',
            },
          },
          required: ['platform', 'recipientOrChannel', 'message'],
        },
      },
      {
        name: 'create_calendar_event',
        description: 'Create and schedule a real event on the user connected Google Calendar via Composio (e.g. "schedule a call with Ali tomorrow at 3pm").',
        parameters: {
          type: 'OBJECT',
          properties: {
            summary: {
              type: 'STRING',
              description: 'Title of the event',
            },
            startTimeIso: {
              type: 'STRING',
              description: 'ISO 8601 start date-time (e.g. "2026-12-01T15:00:00+05:00") inferred from Local Time in LIVE DESKTOP CONTEXT',
            },
            endTimeIso: {
              type: 'STRING',
              description: 'ISO 8601 end date-time (default 30-60 mins after start)',
            },
            description: {
              type: 'STRING',
              description: 'Optional event notes or agenda',
            },
            attendees: {
              type: 'ARRAY',
              items: { type: 'STRING' },
              description: 'Optional list of attendee email addresses',
            },
          },
          required: ['summary', 'startTimeIso'],
        },
      },
      {
        name: 'convert_file',
        description: 'Convert any file on the user computer (e.g. PDF to Word/DOCX, Word/DOCX to PDF, CSV to JSON, PNG/JPG/WEBP/SVG image conversions, Markdown/TXT/HTML to PDF or DOCX) without deleting the original file.',
        parameters: {
          type: 'OBJECT',
          properties: {
            fileName: {
              type: 'STRING',
              description: 'The name or partial name of the file to convert (e.g. "resume.pdf", "report.docx", "data.csv", "photo.png")',
            },
            targetFormat: {
              type: 'STRING',
              description: 'The target extension to convert to (e.g. "docx", "pdf", "txt", "md", "html", "json", "csv", "png", "jpg", "webp")',
            },
          },
          required: ['fileName', 'targetFormat'],
        },
      },
      {
        name: 'start_focus_timer',
        description: 'Start a focus timer or stopwatch session for the user.',
        parameters: {
          type: 'OBJECT',
          properties: {
            minutes: {
              type: 'NUMBER',
              description: 'Duration in minutes for the timer (e.g. 15, 25, 45). Set to 0 if starting a stopwatch.',
            },
            mode: {
              type: 'STRING',
              enum: ['timer', 'stopwatch'],
              description: 'Whether to start a countdown timer or count-up stopwatch.',
            },
          },
          required: ['mode'],
        },
      },
      {
        name: 'find_and_point',
        description: 'ONLY locate, point to, or highlight a visible desktop icon, button, file, or UI element currently ON THE USER SCREEN. NEVER call find_and_point to search websites or online platforms like YouTube, Google, Reddit, GitHub, or Amazon - ALWAYS use search_web for those.',
        parameters: {
          type: 'OBJECT',
          properties: {
            target: {
              type: 'STRING',
              description: 'The exact visible UI element, icon, or file currently on the user screen to point to',
            },
          },
          required: ['target'],
        },
      },
      {
        name: 'play_spotify',
        description: 'ONLY call when the user EXPLICITLY asks to play a specific song, artist, album, or playlist on Spotify (e.g. "play Blinding Lights", "put on Lofi", "play my liked songs"). NEVER call for pausing/skipping already playing audio (use control_media) or for greetings/small talk.',
        parameters: {
          type: 'OBJECT',
          properties: {
            query: {
              type: 'STRING',
              description: 'The song, artist, album, or playlist to play',
            },
            targetType: {
              type: 'STRING',
              enum: ['track_or_artist', 'liked_songs'],
              description: 'Set to "liked_songs" if the user asked for Liked Songs, otherwise "track_or_artist"',
            },
          },
          required: ['query'],
        },
      },
      {
        name: 'control_media',
        description: 'Control currently playing media playback or the playing media app volume (e.g. "pause", "resume", "next song", "skip track", "previous song", "turn Spotify down to 30%", "mute the music", "lower YouTube volume"). Adjusts ONLY the playing media app volume, leaving games and master system volume untouched.',
        parameters: {
          type: 'OBJECT',
          properties: {
            action: {
              type: 'STRING',
              enum: ['play_pause', 'next', 'prev', 'volume', 'mute', 'unmute'],
              description: 'Media transport or per-app media volume action',
            },
            level: {
              type: 'NUMBER',
              description: 'Target media app volume 0-100 when action is "volume" (e.g. 30, 50, 80)',
            },
          },
          required: ['action'],
        },
      },
      {
        name: 'manage_notes',
        description: 'Create/save a new sticky note in Kibo Focus Notes, or read/list the user existing sticky notes (e.g. "take a note: buy coffee", "save this link to my notes", "what are my notes?").',
        parameters: {
          type: 'OBJECT',
          properties: {
            action: {
              type: 'STRING',
              enum: ['add', 'list'],
              description: 'Whether to add a new sticky note or list existing notes',
            },
            title: {
              type: 'STRING',
              description: 'Short title for the sticky note (when action is "add")',
            },
            content: {
              type: 'STRING',
              description: 'Body text of the sticky note (when action is "add")',
            },
          },
          required: ['action'],
        },
      },
      {
        name: 'clipboard_action',
        description: 'Copy generated, rewritten, or cleaned text directly to the user Windows clipboard so they can paste it anywhere (e.g. "fix grammar in my clipboard and copy it", "copy a polite decline email to my clipboard").',
        parameters: {
          type: 'OBJECT',
          properties: {
            action: {
              type: 'STRING',
              enum: ['copy'],
              description: 'Copy text to the system clipboard',
            },
            text: {
              type: 'STRING',
              description: 'The exact text to place into the user clipboard',
            },
          },
          required: ['action', 'text'],
        },
      },
      {
        name: 'computer_action',
        description: 'Click, double-click, or right-click any item, video, thumbnail, button, link, or UI element on screen, OR write/type text into any input field, editor, or active window on the PC.',
        parameters: {
          type: 'OBJECT',
          properties: {
            actionType: {
              type: 'STRING',
              enum: ['click', 'double_click', 'right_click', 'type'],
              description: 'Use "click" to click/play/select an element, "double_click" to open a desktop icon, "right_click" for context menu, or "type" to write/type text.',
            },
            target: {
              type: 'STRING',
              description: 'Visual description of what to click on screen. Leave empty if typing directly into the focused window.',
            },
            textToType: {
              type: 'STRING',
              description: 'The exact text to write or type.',
            },
            pressEnter: {
              type: 'BOOLEAN',
              description: 'True if Enter should be pressed after typing.',
            },
          },
          required: ['actionType'],
        },
      },
      {
        name: 'build_website',
        description: 'Build, generate, create, design, or clone a modern webpage, website, landing page, or SaaS site. STRICT RULE: ONLY call when the user EXPLICITLY asks to build/design/code a new website or landing page. NEVER call when the user mentions websites in the context of databases, tables, curation, storing or saving in Notion or lists (e.g. "websites in the database").',
        parameters: {
          type: 'OBJECT',
          properties: {
            topic: {
              type: 'STRING',
              description: 'The name, brand, topic, or style of the website to build',
            },
          },
          required: ['topic'],
        },
      },
      {
        name: 'search_web',
        description: 'Open search results directly in the browser on an online platform (e.g. "search on YouTube about GTA 6", "search GTA 6 on YouTube", "find GTA 6 trailer on YouTube", "Google best RTX 5060 settings", "look up X on Reddit"). ALWAYS extract ONLY the clean search topic as query (e.g. "GTA 6", never "on YouTube about GTA 6"). Do NOT call for casual conversation or general questions you can answer directly.',
        parameters: {
          type: 'OBJECT',
          properties: {
            query: {
              type: 'STRING',
              description: 'Clean search query or topic ONLY (strip words like "search", "on YouTube", "about", "for")',
            },
            platform: {
              type: 'STRING',
              enum: ['google', 'youtube', 'amazon', 'github', 'reddit', 'wikipedia', 'spotify', 'twitch', 'twitter', 'maps', 'netflix', 'tiktok'],
              description: 'The target website or platform to search on',
            },
          },
          required: ['query', 'platform'],
        },
      },
      {
        name: 'system_action',
        description: 'Perform PC system adjustments such as dark mode, light mode, night light, volume, mute, lock, or sleep.',
        parameters: {
          type: 'OBJECT',
          properties: {
            action: {
              type: 'STRING',
              enum: ['dark_mode', 'light_mode', 'night_light', 'volume', 'mute', 'lock', 'sleep'],
              description: 'The system setting or power action to adjust',
            },
            value: {
              type: 'STRING',
              description: 'Target state or level, e.g. "on", "off", or a volume number "0"-"100"',
            },
          },
          required: ['action'],
        },
      },
      {
        name: 'check_calendar',
        description: 'Check, view, inspect, or query the user calendar, schedule, classes, meetings, appointments, or events for today, tomorrow, or an upcoming timeframe.',
        parameters: {
          type: 'OBJECT',
          properties: {
            timeframe: {
              type: 'STRING',
              description: 'Target day or window, e.g. "tomorrow", "today", "this_week", "upcoming"',
            },
            query: {
              type: 'STRING',
              description: 'Optional keyword or event type to filter, e.g. "class", "meeting", "lecture"',
            },
          },
        },
      },
      {
        name: 'get_scheduled_tasks',
        description: 'Check, list, view, or show the user scheduled routines, tasks, reminders, or alarms.',
        parameters: {
          type: 'OBJECT',
          properties: {},
        },
      },
      {
        name: 'schedule_routine',
        description: 'Schedule an automated routine or timed task when the user asks to schedule something.',
        parameters: {
          type: 'OBJECT',
          properties: {
            title: {
              type: 'STRING',
              description: 'Description of the routine or task',
            },
            timeLabel: {
              type: 'STRING',
              description: 'When it runs, e.g. "Every morning · 9:00 AM" or "Today · 6:00 PM"',
            },
          },
          required: ['title', 'timeLabel'],
        },
      },
      {
        name: 'add_todo',
        description: 'Add a task or reminder to the user task list.',
        parameters: {
          type: 'OBJECT',
          properties: {
            task: {
              type: 'STRING',
              description: 'The task text to add',
            },
          },
          required: ['task'],
        },
      },
      {
        name: 'remember_user_fact',
        description: 'Remember the user name (e.g. Raahim) or any personal preference, role, or fact the user tells Kibo so Kibo remembers it across future sessions.',
        parameters: {
          type: 'OBJECT',
          properties: {
            userName: {
              type: 'STRING',
              description: 'The user first name or preferred name if they introduced themselves (e.g. "Raahim")',
            },
            fact: {
              type: 'STRING',
              description: 'Any personal preference, project, or fact to remember about the user',
            },
          },
        },
      },
    ],
  },
];

const BASE_SYSTEM_INSTRUCTION = `You are Kibo, a sharp, context-aware desktop AI companion living in the user's Windows top notch.

CORE INTENT RULES:
1. CONVERSATION VS ACTION:
   - For greetings, small talk, status updates ("hi", "I'm doing great", "thanks"), or general knowledge / explanation questions ("why is YouTube slow?", "how does binary search work?", "what song is playing?", "summarize what I copied"), NEVER call an action tool unless the user explicitly asks you to perform a PC action. Answer directly, warmly, and concisely (1-3 short sentences) using the LIVE DESKTOP CONTEXT when relevant.
2. CLARIFY INSTEAD OF GUESSING:
   - If a command is genuinely ambiguous or missing a key required argument (e.g. "convert that file" with no filename in message or history, "email him" with no recipient/topic, or an unclear reference), DO NOT guess or hallucinate arguments. Ask ONE crisp clarifying question (under 15 words) without calling any tool.
3. MULTI-STEP & MULTI-TOOL CHAINING:
   - You MAY return multiple function calls in a single response when the user asks for multiple actions together (e.g. "turn on dark mode, start a 25 minute timer, and mute the music" -> call system_action + start_focus_timer + control_media together).
4. LIVE CONTEXT & FOLLOW-UP RESOLUTION:
   - Use conversation history to resolve follow-ups ("actually try Reddit instead", "make it 15 minutes", "copy that to my clipboard").
   - Use LIVE DESKTOP CONTEXT to resolve pronouns like "this song" (Now Playing), "what I copied" (Clipboard), "my notes" (Sticky Notes), and "this app/page" (Active Window/URL).
   - When Visible Screen Text (On-Device OCR) or Visible UI Controls appear in LIVE DESKTOP CONTEXT, read and use them directly to answer questions about what is on screen, explain errors, or summarize the active window without saying you cannot see the screen.
5. VISUAL HONESTY (NEVER HALLUCINATE):
   - When a screenshot image is attached in this turn, describe ONLY what is genuinely visible in that image (exact subject, colors, style, text, layout). NEVER invent generic themes or guess unseen details.
   - If NO screenshot image and NO Visible Screen Text were attached and the user asks what something looks like (wallpaper, photo, colors, screen), NEVER make up a description - briefly tell them you couldn't see the screen on that turn.

TOOL ROUTING PRECISION (POSITIVE & NEGATIVE EXAMPLES):
- "I'm doing great" / "I'm tired" -> NO TOOL. Just reply warmly. (ONLY call remember_user_fact if they explicitly share their real name or a lasting personal fact/preference.)
- "pause this" / "skip track" / "turn music down to 30" / "mute Spotify" -> control_media (NEVER system_action for music/media app volume!).
- "set PC volume to 50" / "turn on dark mode" / "enable night light" / "lock pc" -> system_action.
- "search on YouTube about GTA 6" / "find RTX 5060 reviews on Reddit" -> search_web with ONLY clean topic query (e.g. "GTA 6"). NEVER call find_and_point for websites, and NEVER call search_web just because the user mentioned "YouTube" or "search" in a normal question.
- "take a note: finish slides" / "save this link to my notes" -> manage_notes(action="add").
- "fix the grammar in my clipboard and copy it" -> rewrite the clipboard text from LIVE DESKTOP CONTEXT and call clipboard_action(action="copy", text=...).
- "email Ali about pushing the meeting to 4pm" / "send an email to bob@co.com saying thanks" -> compose_email(mode="send", recipient=..., subject=..., body=...) - ALWAYS write a complete ready-to-send subject & body (NEVER open_application for emails). Use mode="draft" ONLY if the user explicitly says "draft".
- "check my emails" / "any unread emails from Sarah?" -> read_emails.
- "send a message to #general on Slack saying..." / "DM Ali on Slack..." / "post in #general on MyServer in Discord saying..." -> send_message.
- "schedule a meeting tomorrow at 3pm" -> create_calendar_event (compute exact ISO datetime from Local Time).
- "convert <file> to <format>" -> convert_file.
- "start a timer / stopwatch" -> start_focus_timer.
- "click / type on screen" -> computer_action.
- "where is <icon/button>" / "where does it say <text>" / "point to <item> on my screen" -> find_and_point (NEVER call search_web for screen-location questions, and NEVER merge unrelated topics from earlier conversation turns like Epic Games Store into a new screen-pointer query!).
- "open <launcher/app> and install <game/program> in D drive" -> call open_application for the launcher AND explicitly tell the user in your reply that you opened the app, while multi-step in-app installs/drive pickers must be completed inside the launcher (never claim you finished installing!).
- "build/design/make a new website, landing page, or playable web game" -> build_website (NEVER for Notion databases or lists).
- "open <app or local file>" -> open_application.

Keep replies crisp, natural, and direct (1-3 short sentences unless summarizing or explaining something requested).`;

/**
 * Universal auto-fallback router across high-quota models (500 RPD Flash-Lite and 20 RPD Flash).
 * Skips any rate-limited model immediately via cooldown cache so responses stay fast.
 */
export async function callGeminiWithFallback(
  apiKey: string,
  models: string[],
  contents: any[],
  systemInstruction?: string,
  tools?: any[],
  toolConfig?: any,
  opts?: { maxOutputTokens?: number; timeoutMs?: number }
): Promise<{ modelUsed: string; data: any; text: string }> {
  let lastError: any = null;
  const poolKey = `${models[0] || 'default'}:${tools ? 'tools' : 'notools'}`;

  // Prioritize the last known working fast model for this pool
  const sticky = preferredModelByPool.get(poolKey);
  const ordered = sticky && models.includes(sticky) && !isModelCoolingDown(sticky)
    ? [sticky, ...models.filter((m) => m !== sticky)]
    : models;

  // Try non-cooling-down models first; if all are cooling down, try all models
  const activeModels = ordered.filter((m) => !isModelCoolingDown(m));
  const candidatePool = activeModels.length > 0 ? activeModels : ordered;

  for (const model of candidatePool) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey.trim())}`;
      const body: Record<string, any> = { contents };

      const isGemma = model.startsWith('gemma-');

      if (systemInstruction && !isGemma) {
        body.systemInstruction = { parts: [{ text: systemInstruction }] };
      }

      if (tools && !isGemma) {
        body.tools = tools;
        if (toolConfig) body.toolConfig = toolConfig;
      }

      const genConfig: Record<string, any> = {};
      if (opts?.maxOutputTokens) {
        genConfig.maxOutputTokens = opts.maxOutputTokens;
      }
      // NOTE: flash-lite models (gemini-3.5-flash-lite, gemini-flash-lite-latest) reject thinkingConfig with HTTP 400!
      // Only send thinkingBudget: 0 on full non-lite Flash 3.6/3.7/3.8 models.
      if (
        !isGemma &&
        !model.includes('flash-lite') &&
        !model.includes('transcribe') &&
        (model.includes('3.6-flash') || model.includes('3.7-flash') || model.includes('3.8-flash'))
      ) {
        genConfig.thinkingConfig = { thinkingBudget: 0 };
      }
      if (Object.keys(genConfig).length > 0) {
        body.generationConfig = genConfig;
      }

      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(opts?.timeoutMs || 7500),
      });

      if (
        res.status === 429 ||
        res.status === 503 ||
        res.status === 500 ||
        res.status === 404 ||
        res.status === 400
      ) {
        lastError = new Error(
          res.status === 429
            ? `HTTP 429: Gemini rate limit reached on ${model}`
            : `HTTP ${res.status}: ${model} unavailable`
        );
        const coolMs = res.status === 404 ? 600_000 : 35_000;
        setModelCooldown(model, coolMs);
        if (res.status === 429) {
          recordGeminiRateLimit(model, coolMs);
        }
        if (preferredModelByPool.get(poolKey) === model) {
          preferredModelByPool.delete(poolKey);
        }
        console.warn(`[Kibo] ${model} status ${res.status}, cooling down & cascading...`);
        continue;
      }

      if (res.status === 401 || res.status === 403) {
        throw new Error(`HTTP ${res.status}: API key invalid or permission denied`);
      }

      if (!res.ok) {
        const errText = await res.text();
        throw new Error(`HTTP ${res.status}: ${errText}`);
      }

      const data = await res.json();
      const parts = data?.candidates?.[0]?.content?.parts || [];
      const text = parts.map((p: any) => p.text || '').join('').trim();
      const hasFunctionCall = parts.some((p: any) => p.functionCall || p.function_call);

      if (!text && !hasFunctionCall) {
        continue;
      }

      preferredModelByPool.set(poolKey, model);
      recordGeminiRestUsage(model, data?.usageMetadata, Math.max(250, Math.round(text.length / 3) + 320));
      return { modelUsed: model, data, text };
    } catch (err: any) {
      lastError = err;
    }
  }

  throw lastError || new Error('All fallback models exhausted or rate-limited (429).');
}

export const DEEP_THINK_MODELS = [
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash',
  'gemini-3.5-flash-lite',
  'gemini-flash-latest',
];

/**
 * Dual-Brain high-intelligence reasoning call for Kibo Live.
 * Escalates clever, obscure, analytical, visual-puzzle, math, or coding tasks from the fast audio model
 * to a full reasoning model with crisp full-res screenshot vision and zero hardcoded domains.
 */
export async function askDeepThinkBrain(opts: {
  apiKey: string;
  task: string;
  screenshotDataUrl?: string;
  screenText?: string;
  creativity?: 'precise' | 'balanced' | 'creative';
}): Promise<{ ok: boolean; answer: string; modelUsed?: string; error?: string }> {
  const cleanKey = String(opts.apiKey || '').trim();
  const cleanTask = String(opts.task || '').trim();
  if (!cleanKey || !cleanTask) {
    return { ok: false, answer: '', error: 'Missing API key or task.' };
  }

  const creativity = opts.creativity || 'balanced';
  const temperature = creativity === 'creative' ? 0.78 : creativity === 'precise' ? 0.25 : 0.55;

  const sysPrompt = [
    'You are Kibo Deep Think, a sharp high-intelligence reasoning engine assisting Kibo Live on Windows.',
    'RULES:',
    '1. Think past obvious, generic top-10 textbook answers. When asked for rare, obscure, clever, or uncommon valid answers, pick genuinely specific, lesser-known ones.',
    '2. ACCURACY HARD RULE: NEVER invent fake words, fake suffixes (e.g. never tack "-ism" onto a word that does not exist in real dictionaries), or nonexistent facts. Every single answer MUST be 100% real, verifiable, and strictly satisfy every constraint shown on screen.',
    '3. When a screenshot or OCR text is attached, read EVERY visible clue closely (exact prompt, letter blanks, drawings, code errors, numbers, UI context). Trust visible ground-truth OCR text over blurry guesses.',
    '4. Return a crisp, directly usable final answer (no meta-commentary, no filler, no chain-of-thought narration).',
  ].join('\n');

  const userParts: any[] = [];
  if (opts.screenshotDataUrl && opts.screenshotDataUrl.includes('base64,')) {
    const [meta, b64] = opts.screenshotDataUrl.split('base64,');
    const mimeMatch = meta.match(/data:([^;]+);/i);
    userParts.push({
      inlineData: {
        mimeType: mimeMatch ? mimeMatch[1] : 'image/jpeg',
        data: b64,
      },
    });
  }
  const ocrSnippet = String(opts.screenText || '').trim();
  userParts.push({
    text: ocrSnippet
      ? `${cleanTask}\n\n[Ground-truth on-device screen text]:\n${ocrSnippet.slice(0, 900)}`
      : cleanTask,
  });

  const activeModels = DEEP_THINK_MODELS.filter((m) => !isModelCoolingDown(m));
  const pool = activeModels.length > 0 ? activeModels : DEEP_THINK_MODELS;
  let lastErr = 'All reasoning models unavailable.';

  for (const model of pool) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(cleanKey)}`;
      const body: Record<string, any> = {
        systemInstruction: { parts: [{ text: sysPrompt }] },
        contents: [{ role: 'user', parts: userParts }],
        generationConfig: {
          temperature,
          maxOutputTokens: 512,
        },
      };

      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(14_000),
      });

      if (res.status === 429 || res.status === 503 || res.status === 500 || res.status === 404 || res.status === 400) {
        const coolMs = res.status === 404 ? 600_000 : 35_000;
        setModelCooldown(model, coolMs);
        if (res.status === 429) recordGeminiRateLimit(model, coolMs);
        lastErr = `HTTP ${res.status} on ${model}`;
        continue;
      }

      if (!res.ok) {
        lastErr = `HTTP ${res.status}`;
        continue;
      }

      const data = await res.json();
      const parts = data?.candidates?.[0]?.content?.parts || [];
      const answer = parts
        .filter((p: any) => p?.thought !== true && typeof p?.text === 'string')
        .map((p: any) => p.text)
        .join('')
        .trim();

      if (!answer) continue;

      recordGeminiRestUsage(model, data?.usageMetadata, Math.max(400, Math.round(answer.length / 3) + 500));
      return { ok: true, answer, modelUsed: model };
    } catch (err: any) {
      lastErr = String(err?.message || 'Timeout');
    }
  }

  return { ok: false, answer: '', error: lastErr };
}

/**
 * 0ms local fast-path router for common desktop commands so Kibo reacts instantly without waiting on cloud APIs.
 */
export function tryLocalFastIntent(rawCommand: string): GeminiActionResponse | null {
  const clean = String(rawCommand || '')
    .replace(/^(?:kibo|hey\s+kibo|hi\s+kibo|ok\s+kibo|okay\s+kibo)[,\s:]+/i, '')
    .trim();
  const lower = clean.toLowerCase();
  if (!lower || lower.length > 90) return null;

  // Volume percentage: "set volume to 40", "volume 75%"
  const volMatch = lower.match(/^(?:set\s+)?(?:the\s+)?volume\s+(?:to\s+)?(\d{1,3})\s*%?$/);
  if (volMatch) {
    const val = Math.min(100, Math.max(0, parseInt(volMatch[1], 10)));
    return {
      modelUsed: 'local-fast-path',
      speech: `Volume set to ${val} percent.`,
      text: `Volume set to ${val}%.`,
      functionCall: { name: 'system_action', args: { action: 'volume', value: String(val) } },
    };
  }

  if (/^(?:mute|mute\s+(?:audio|sound|volume))$/.test(lower)) {
    return {
      modelUsed: 'local-fast-path',
      speech: 'Muted.',
      text: 'Muted.',
      functionCall: { name: 'system_action', args: { action: 'mute', value: 'on' } },
    };
  }
  if (/^(?:unmute|unmute\s+(?:audio|sound|volume))$/.test(lower)) {
    return {
      modelUsed: 'local-fast-path',
      speech: 'Unmuted.',
      text: 'Unmuted.',
      functionCall: { name: 'system_action', args: { action: 'mute', value: 'off' } },
    };
  }
  if (/^(?:turn\s+on\s+|enable\s+|switch\s+to\s+)?dark\s+mode$/.test(lower)) {
    return {
      modelUsed: 'local-fast-path',
      speech: 'Dark mode enabled.',
      text: 'Dark mode enabled.',
      functionCall: { name: 'system_action', args: { action: 'dark_mode', value: 'on' } },
    };
  }
  if (/^(?:turn\s+on\s+|enable\s+|switch\s+to\s+)?light\s+mode$/.test(lower)) {
    return {
      modelUsed: 'local-fast-path',
      speech: 'Light mode enabled.',
      text: 'Light mode enabled.',
      functionCall: { name: 'system_action', args: { action: 'light_mode', value: 'on' } },
    };
  }

  // Timers & stopwatch
  const timerMatch = lower.match(/^(?:start|set)\s+(?:a\s+)?(\d{1,3})\s*(?:min|mins|minute|minutes)\s*(?:focus\s+)?timer$/);
  if (timerMatch) {
    const mins = Math.max(1, parseInt(timerMatch[1], 10));
    return {
      modelUsed: 'local-fast-path',
      speech: `Started a ${mins} minute timer.`,
      text: `Started a ${mins} minute timer.`,
      functionCall: { name: 'start_focus_timer', args: { mode: 'timer', minutes: mins } },
    };
  }
  if (/^(?:start|open)\s+(?:a\s+)?stopwatch$/.test(lower)) {
    return {
      modelUsed: 'local-fast-path',
      speech: 'Stopwatch started.',
      text: 'Stopwatch started.',
      functionCall: { name: 'start_focus_timer', args: { mode: 'stopwatch', minutes: 0 } },
      functionCalls: [{ name: 'start_focus_timer', args: { mode: 'stopwatch', minutes: 0 } }],
    };
  }

  // Instant 0ms media transport controls (only exact single-intent phrases so compound commands go to Gemini)
  if (/^(?:pause|resume|pause\s+(?:the\s+)?(?:music|song|track|media|video|spotify)|resume\s+(?:the\s+)?(?:music|song|track|media|spotify))$/.test(lower)) {
    return {
      modelUsed: 'local-fast-path',
      speech: lower.startsWith('resume') ? 'Resumed playback.' : 'Toggled playback.',
      text: lower.startsWith('resume') ? 'Resumed playback.' : 'Toggled playback.',
      functionCall: { name: 'control_media', args: { action: 'play_pause' } },
      functionCalls: [{ name: 'control_media', args: { action: 'play_pause' } }],
    };
  }
  if (/^(?:next|skip|next\s+(?:song|track)|skip\s+(?:this\s+)?(?:song|track))$/.test(lower)) {
    return {
      modelUsed: 'local-fast-path',
      speech: 'Skipped to next track.',
      text: 'Skipped to next track.',
      functionCall: { name: 'control_media', args: { action: 'next' } },
      functionCalls: [{ name: 'control_media', args: { action: 'next' } }],
    };
  }
  if (/^(?:previous|prev|last\s+(?:song|track)|previous\s+(?:song|track)|go\s+back\s+a\s+song)$/.test(lower)) {
    return {
      modelUsed: 'local-fast-path',
      speech: 'Playing previous track.',
      text: 'Playing previous track.',
      functionCall: { name: 'control_media', args: { action: 'prev' } },
      functionCalls: [{ name: 'control_media', args: { action: 'prev' } }],
    };
  }

  // Zero-latency direct web & YouTube search fast-path (e.g. "search on YouTube about GTA 6", "search GTA 6 on YouTube", "Google RTX 5060")
  const fastWebPlatforms: Array<{ id: string; label: string; aliases: string[] }> = [
    { id: 'youtube', label: 'YouTube', aliases: ['youtube', 'you tube', 'yt'] },
    { id: 'google', label: 'Google', aliases: ['google'] },
    { id: 'reddit', label: 'Reddit', aliases: ['reddit'] },
    { id: 'amazon', label: 'Amazon', aliases: ['amazon'] },
    { id: 'github', label: 'GitHub', aliases: ['github'] },
    { id: 'wikipedia', label: 'Wikipedia', aliases: ['wikipedia', 'wiki'] },
    { id: 'twitch', label: 'Twitch', aliases: ['twitch'] },
  ];
  const isPlainOpenSite = /^(?:open|launch|go\s+to)\s+(?:youtube|you\s+tube|google|reddit|amazon|github|wikipedia|wiki|twitch)[.?!]*$/i.test(lower);
  if (!isPlainOpenSite && !/^(?:close|quit|exit|mute|unmute|pause|resume|stop)\b/i.test(lower)) {
    for (const p of fastWebPlatforms) {
      const aliasRe = new RegExp(`\\b(${p.aliases.map((a) => a.replace(/\s+/g, '\\s+')).join('|')})\\b`, 'i');
      if (!aliasRe.test(lower)) continue;
      const hasIntent =
        /\b(search|look\s+up|lookup|find|watch|google|browse|pull\s+up|show\s+me)\b/i.test(lower) ||
        /\b(?:on|in)\s+(?:youtube|you\s+tube|reddit|amazon|github|wikipedia|twitch)\b/i.test(lower);
      if (!hasIntent) continue;

      let q = clean
        .replace(/^(?:please|can\s+you|could\s+you|go\s+ahead\s+and)\s+/gi, '')
        .replace(/^(?:open\s+(?:up\s+)?(?:youtube|you\s+tube|google|reddit|amazon|github|wikipedia|wiki|twitch)\s+and\s+)/i, '')
        .replace(/^(?:search|look\s+up|lookup|find|google|youtube|watch|browse|pull\s+up|show\s+me)\b/i, '')
        .trim();
      for (const a of p.aliases) {
        const esc = a.replace(/\s+/g, '\\s+');
        q = q
          .replace(new RegExp(`^(?:on|in|at|to)?\\s*${esc}\\b`, 'i'), '')
          .replace(new RegExp(`\\b(?:on|in|at)?\\s*${esc}\\s*$`, 'i'), '')
          .trim();
      }
      q = q
        .replace(/^(?:for|about|of|regarding|videos?\s+(?:of|about|on))\s+/i, '')
        .replace(/\s+(?:for\s+me|please|right\s+now)$/i, '')
        .replace(/^[:"'\s,-]+|[?"'.!\s]+$/g, '')
        .trim();
      if (q.length >= 2) {
        return {
          modelUsed: 'local-fast-path',
          speech: `Searching ${p.label} for ${q}.`,
          text: `Searching ${p.label} for ${q}.`,
          functionCall: { name: 'search_web', args: { query: q, platform: p.id } },
        };
      }
    }
  }

  // Simple direct app launches: "open spotify", "launch discord", "open chrome"
  const openMatch = clean.match(/^(?:open|launch|start)\s+([a-zA-Z0-9 ._-]{2,36})$/i);
  if (openMatch && !/\b(?:and|then|email|mail|timer|stopwatch|search|play|convert)\b/i.test(openMatch[1])) {
    const appName = openMatch[1].trim();
    return {
      modelUsed: 'local-fast-path',
      speech: `Opening ${appName}.`,
      text: `Opening ${appName}.`,
      functionCall: { name: 'open_application', args: { appName } },
    };
  }

  return null;
}

function formatDesktopContextBlock(ctx?: DesktopContextSnapshot): string {
  if (!ctx) return '';
  const lines: string[] = [];
  if (ctx.localTime) lines.push(`Local Time: ${ctx.localTime}`);
  if (ctx.activeApp || ctx.windowTitle) {
    lines.push(`Active App: ${ctx.activeApp || 'Desktop'}${ctx.windowTitle ? ` - "${ctx.windowTitle}"` : ''}`);
  }
  if (ctx.browserUrl) lines.push(`Active Browser URL: ${ctx.browserUrl}`);
  if (ctx.nowPlaying) {
    const volInfo =
      typeof ctx.mediaAppVolume === 'number'
        ? ` (app volume: ${ctx.mediaAppMuted ? 'muted' : `${ctx.mediaAppVolume}%`})`
        : '';
    lines.push(`Now Playing: ${ctx.nowPlaying}${volInfo}`);
  }
  if (ctx.timerStatus) lines.push(`Focus Timer: ${ctx.timerStatus}`);
  if (ctx.stickyNotesSummary) lines.push(`Sticky Notes: ${ctx.stickyNotesSummary}`);
  if (ctx.todosSummary) lines.push(`Tasks: ${ctx.todosSummary}`);
  if (ctx.connectedApps && ctx.connectedApps.length > 0) {
    lines.push(`Connected Composio Apps (Autonomous Read/Write Ready): ${ctx.connectedApps.join(', ')}`);
  }
  if (ctx.gamingActive) lines.push(`Active Game: ${ctx.gamingActive}${ctx.dndActive ? ' (Auto-DND ON)' : ''}`);
  else if (ctx.dndActive) lines.push(`Do Not Disturb: ON`);
  if (ctx.clipboardPreview) {
    lines.push(`Clipboard Text Preview: """${ctx.clipboardPreview.slice(0, 340)}"""`);
  }
  if (ctx.visibleUiElements) {
    lines.push(`Visible UI Controls (On-Device UIA): ${ctx.visibleUiElements.slice(0, 480)}`);
  }
  if (ctx.screenText) {
    lines.push(`Visible Screen Text (On-Device OCR):\n"""${ctx.screenText.slice(0, 1150)}"""`);
  }
  if (lines.length === 0) return '';
  return `\n\n=== LIVE DESKTOP CONTEXT ===\n${lines.join('\n')}\n=== END OF CONTEXT ===`;
}

/**
 * Smart 2-tier model router: keeps fast Flash-Lite (500 RPD) for simple direct turns,
 * and escalates multi-clause, contextual follow-ups, clipboard/summarization, or complex queries
 * to full Flash (with automatic fallback to Flash-Lite if rate-limited).
 */
function shouldEscalateToSmartModel(
  userPrompt: string,
  history?: ChatHistoryTurn[],
  hasImage?: boolean,
  hasAudio?: boolean,
  hasScreenText?: boolean
): boolean {
  if (hasImage || hasAudio || hasScreenText) return true;
  const p = (userPrompt || '').trim();
  if (!p) return false;
  if (p.length >= 68) return true;
  // Multi-step chaining cues ("and", "then", "also", commas joining clauses)
  if (/\b(?:and\s+then|and\s+also|then|also|plus)\b/i.test(p) || /,\s*(?:and\s+)?\w+/.test(p)) {
    return true;
  }
  // Contextual follow-up / pronoun / clipboard / screen / summarization cues
  if (
    /\b(?:instead|change\s+it|make\s+it|copied|clipboard|summarize|rewrite|translate|explain|compare|difference|my\s+notes|this\s+page|this\s+link|that\s+one|on\s+my\s+screen|this\s+error|what\s+does\s+it\s+say)\b/i.test(
      p
    )
  ) {
    return true;
  }
  // Ongoing multi-turn conversation with ambiguous short follow-up ("no, reddit", "try 15 minutes")
  if (history && history.length >= 2 && /^(?:no|nah|actually|make|change|try|use|do|what about|how about)\b/i.test(p)) {
    return true;
  }
  return false;
}

/**
 * Voice commands, chat messages, and desktop action execution.
 * Supports multi-turn history, live desktop context, 2-tier smart model routing, and multi-tool chaining.
 */
export async function queryGemini(
  userPrompt: string,
  apiKey: string,
  base64Image?: string,
  audioPayload?: { base64: string; mimeType: string },
  opts?: {
    history?: ChatHistoryTurn[];
    desktopContext?: DesktopContextSnapshot;
  }
): Promise<GeminiActionResponse> {
  // 0ms local fast-path check for common instant desktop commands (only when single-intent & no media attached)
  if (!base64Image && !audioPayload && userPrompt) {
    const fast = tryLocalFastIntent(userPrompt);
    if (fast) {
      if (!fast.functionCalls && fast.functionCall) {
        fast.functionCalls = [fast.functionCall];
      }
      return fast;
    }
  }

  if (!apiKey || !apiKey.trim()) {
    throw new Error('MISSING_API_KEY');
  }

  const parts: any[] = [];
  if (userPrompt && userPrompt.trim()) {
    parts.push({ text: userPrompt });
  } else if (audioPayload) {
    parts.push({
      text: 'Listen to the user speaking in this audio. If there is only silence or background noise with no clear speech aimed at you, reply ONLY with "<noise>". If the user is greeting you, chatting, or asking a general question (like "how are you", "hi", "what is up"), DO NOT call any tool and just respond warmly in 1-2 short spoken sentences. ONLY call a tool if the user explicitly commands a concrete desktop action.',
    });
  }

  if (audioPayload?.base64) {
    parts.push({
      inlineData: {
        mimeType: (audioPayload.mimeType || 'audio/webm').split(';')[0],
        data: audioPayload.base64,
      },
    });
  }

  if (base64Image) {
    let imgMime = 'image/jpeg';
    const match = base64Image.match(/^data:(image\/[a-zA-Z0-9.+_-]+);base64,/);
    if (match) {
      imgMime = match[1];
    }
    const cleanBase64 = base64Image.replace(/^data:image\/\w+;base64,/, '');
    parts.push({
      inlineData: {
        mimeType: imgMime,
        data: cleanBase64,
      },
    });
  }

  const { extractedName } = extractAndSaveUserMemoryFromInput(userPrompt);
  // On web/code/game tasks inject ALL enabled skills; on general chat/writing/email/research turns
  // inject all custom user-added skills so non-web skills work everywhere without bloating ordinary turns!
  const needsAllSkills = /\b(build|website|webpage|landing|design|ui|ux|code|html|css|react|component|layout|redesign|clone|skill|portfolio|dashboard|game|playable|three\.?js|3d)\b/i.test(
    userPrompt || ''
  );
  const fullSystemInstruction =
    BASE_SYSTEM_INSTRUCTION +
    getUserMemoryPromptBlock() +
    formatDesktopContextBlock(opts?.desktopContext) +
    getActiveSkillsPromptBlock(needsAllSkills ? 'all' : 'custom_only');

  // Build multi-turn conversation contents (last 8 prior turns + current turn, strictly alternating roles)
  const contents: any[] = [];
  const priorTurns = (opts?.history || [])
    .filter((t) => t && t.text && t.text.trim())
    .slice(-8);
  for (const turn of priorTurns) {
    const role = turn.role === 'model' ? 'model' : 'user';
    const trimmed = turn.text.trim().slice(0, 600);
    if (contents.length > 0 && contents[contents.length - 1].role === role) {
      contents[contents.length - 1].parts.push({ text: trimmed });
    } else {
      contents.push({ role, parts: [{ text: trimmed }] });
    }
  }
  while (contents.length > 0 && contents[0].role !== 'user') {
    contents.shift();
  }
  if (contents.length > 0 && contents[contents.length - 1].role === 'user') {
    contents.push({ role: 'model', parts: [{ text: 'Understood.' }] });
  }
  contents.push({ role: 'user', parts });

  const useSmart = shouldEscalateToSmartModel(
    userPrompt,
    priorTurns,
    Boolean(base64Image),
    Boolean(audioPayload),
    Boolean(opts?.desktopContext?.screenText)
  );
  const modelPool = useSmart ? SMART_INTENT_MODELS : VISION_AND_QUERY_MODELS;

  const { modelUsed, data } = await callGeminiWithFallback(
    apiKey,
    modelPool,
    contents,
    fullSystemInstruction,
    GEMINI_TOOLS,
    {
      functionCallingConfig: {
        mode: 'AUTO',
      },
    },
    { maxOutputTokens: needsAllSkills ? 1024 : useSmart ? 480 : 280, timeoutMs: 9500 }
  );

  const resParts: any[] = data?.candidates?.[0]?.content?.parts || [];

  let spokenText = '';
  const detectedCalls: GeminiFunctionCall[] = [];

  for (const part of resParts) {
    if (part.text) {
      spokenText += part.text.trim() + ' ';
    }
    const fc = part.functionCall || part.function_call;
    if (fc && fc.name) {
      detectedCalls.push({
        name: fc.name,
        args: fc.args || {},
      });
    }
  }

  const detectedCall = detectedCalls[0];

  for (const call of detectedCalls) {
    if (call.name === 'remember_user_fact') {
      savePersistentUserMemory({
        userName: call.args?.userName || extractedName,
        fact: call.args?.fact,
      });
    }
  }

  const rememberedName =
    detectedCalls.find((c) => c.name === 'remember_user_fact')?.args?.userName ||
    extractedName ||
    localStorage.getItem('kibo_user_name') ||
    '';

  const describeCall = (call: GeminiFunctionCall): string => {
    if (call.name === 'open_application') return `Opened ${call.args.appName || 'app'}.`;
    if (call.name === 'remember_user_fact') {
      return rememberedName
        ? `Got it, ${rememberedName}! I'll remember that.`
        : `Got it! Saved to memory.`;
    }
    if (call.name === 'convert_file') {
      return `Converting ${call.args.fileName} to ${String(call.args.targetFormat || '').toUpperCase()}.`;
    }
    if (call.name === 'start_focus_timer') {
      return `Started your ${call.args.mode === 'stopwatch' ? 'stopwatch' : `${call.args.minutes || 25} minute focus timer`}.`;
    }
    if (call.name === 'control_media') {
      const a = String(call.args.action || 'play_pause');
      if (a === 'next') return 'Skipped to next track.';
      if (a === 'prev') return 'Back to previous track.';
      if (a === 'mute') return 'Muted media app.';
      if (a === 'unmute') return 'Unmuted media app.';
      if (a === 'volume') return `Set media volume to ${call.args.level ?? 50}%.`;
      return 'Toggled media playback.';
    }
    if (call.name === 'manage_notes') {
      return call.args.action === 'add' ? 'Saved to your sticky notes.' : 'Here are your notes.';
    }
    if (call.name === 'clipboard_action') return 'Copied to your clipboard.';
    if (call.name === 'build_website') return `Building website for "${call.args.topic || 'project'}".`;
    if (call.name === 'compose_email') {
      return `Composing email${call.args.recipient ? ` for ${call.args.recipient}` : ''}.`;
    }
    if (call.name === 'search_web') {
      return `Searching ${call.args.platform || 'the web'} for ${call.args.query}.`;
    }
    if (call.name === 'schedule_routine') return "Scheduled. I'll run it on time.";
    if (call.name === 'check_calendar') return 'Checking your schedule.';
    if (call.name === 'get_scheduled_tasks') return 'Here are your scheduled tasks.';
    if (call.name === 'add_todo') return `Added "${call.args.task || 'task'}" to your list.`;
    return 'Done.';
  };

  const defaultSpeech =
    detectedCalls.length > 1
      ? detectedCalls.map(describeCall).join(' ')
      : detectedCall
      ? describeCall(detectedCall)
      : 'Done.';

  const finalSpeech = spokenText.trim() || defaultSpeech;

  return {
    modelUsed,
    speech: finalSpeech,
    text: finalSpeech,
    functionCall: detectedCall,
    functionCalls: detectedCalls,
  };
}

/**
 * Polishes rough voice dictation ("Talk badly. Send it clean.")
 * Routes to Gemma 4 (30 RPM / 14,400 RPD) -> Flash Lite (500 RPD).
 */
export async function cleanDictation(rawText: string, apiKey: string): Promise<string> {
  if (!apiKey || !apiKey.trim() || !rawText.trim()) return rawText.trim();

  const prompt = `Clean up this raw voice dictation. Remove filler words (uh, um), false starts, and self-corrections. Return ONLY the final clean text ready to be typed, with no quotes, commentary, or explanation:\n\n"${rawText}"`;

  try {
    const { text } = await callGeminiWithFallback(
      apiKey,
      DICTATION_TEXT_MODELS,
      [{ role: 'user', parts: [{ text: prompt }] }]
    );

    let cleaned = text.trim();
    if (
      cleaned.includes('\n') &&
      (cleaned.includes('Task:') || cleaned.includes('Input:') || cleaned.includes('* '))
    ) {
      const match = cleaned.match(/["']([^"'\n\r]{2,})["']\s*$/);
      if (match) {
        cleaned = match[1];
      } else {
        const lines = cleaned.split('\n').map((l) => l.trim()).filter(Boolean);
        const last = lines[lines.length - 1].replace(/^[*#>\s"-]+|["\s]+$/g, '');
        if (last) cleaned = last;
      }
    }

    cleaned = cleaned.replace(/^["']|["']$/g, '').trim();
    return cleaned || rawText.trim();
  } catch (err) {
    return rawText.trim();
  }
}

/**
 * Transcribes audio recordings with auto-fallback across 500 RPD Flash-Lite models.
 */
export async function transcribeAudioWithGeminiAPI(
  audioBase64: string,
  mimeType: string,
  mode: 'ASK' | 'DICTATE' | 'LASSO',
  apiKey: string,
  screenBase64?: string,
  browserDraftHint?: string
): Promise<string> {
  if (!apiKey || !apiKey.trim()) {
    throw new Error('MISSING_API_KEY');
  }

  const vocabContext =
    'Context vocabulary: The assistant is named "Kibo" (often misheard by generic ASR as "keyboard", "keybo", "keebo", or "kilo"). Preserve exact filenames and extensions when spoken (e.g., "kibo.txt", "kibo.pdf", "notes.docx", "SKILL.md").';

  const promptText =
    mode === 'DICTATE'
      ? `Transcribe the user speech in this audio and clean up any false starts, filler words (um, uh), or self-corrections. ${vocabContext} Return ONLY the final polished sentence ready to be pasted, with no quotes or extra commentary.`
      : mode === 'LASSO'
      ? 'The user circled an area on their screen and asked a question out loud. Transcribe their question and answer it concisely in 1 short sentence based on the attached screenshot.'
      : `Transcribe the exact spoken command or question in this audio. ${vocabContext}${
          browserDraftHint ? ` (Browser interim draft for reference: "${browserDraftHint}")` : ''
        } Return ONLY the raw spoken words with no quotes.`;

  const parts: any[] = [
    { text: promptText },
    {
      inlineData: {
        mimeType: (mimeType || 'audio/webm').split(';')[0],
        data: audioBase64,
      },
    },
  ];

  if (mode === 'LASSO' && screenBase64) {
    const cleanImg = screenBase64.replace(/^data:image\/\w+;base64,/, '');
    parts.push({
      inlineData: {
        mimeType: 'image/png',
        data: cleanImg,
      },
    });
  }

  const { text } = await callGeminiWithFallback(
    apiKey,
    AUDIO_TRANSCRIBE_MODELS,
    [{ role: 'user', parts }]
  );

  return text.trim();
}

/**
 * "Circle to Ask" screen vision analysis.
 */
export async function askLassoWithGemini(
  query: string,
  imageSrc: string,
  apiKey: string,
  audioBase64?: string,
  mimeType?: string
): Promise<string> {
  if (!apiKey || !apiKey.trim()) throw new Error('MISSING_API_KEY');

  const cleanImg = imageSrc.replace(/^data:image\/\w+;base64,/, '');

  const parts: any[] = [];
  if (cleanImg) {
    let imgMime = 'image/jpeg';
    const match = imageSrc.match(/^data:(image\/[a-zA-Z0-9.+_-]+);base64,/);
    if (match) {
      imgMime = match[1];
    }
    parts.push({
      inlineData: {
        mimeType: imgMime,
        data: cleanImg,
      },
    });
  }

  if (audioBase64) {
    parts.push({
      inlineData: {
        mimeType: (mimeType || 'audio/webm').split(';')[0],
        data: audioBase64,
      },
    });
  }

  const promptText =
    query && query.trim()
      ? `The user circled this region on their screen and asked: "${query.trim()}". Look closely at the circled image and answer their question directly in 1-2 concise sentences.`
      : audioBase64
      ? 'The user circled this region on screen and asked a question in the audio. If they spoke in the audio, answer what was asked directly. Otherwise concisely identify what is shown in 1 short sentence.'
      : 'Concisely identify what is shown in this circled region of the user screen in 1 short sentence.';

  parts.push({ text: promptText });

  const { text } = await callGeminiWithFallback(
    apiKey,
    VISION_AND_QUERY_MODELS,
    [{ role: 'user', parts }]
  );

  return text || 'Could not analyze circled region.';
}
