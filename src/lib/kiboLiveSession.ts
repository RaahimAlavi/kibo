// src/lib/kiboLiveSession.ts
// Zero-lag, silent-first Live Mode: clean final replies (zero thought leakage), voice-customizable UI, 1M-TPM stability

import { findTargetOnScreen } from './screenPointerFinder';
import {
  savePersistentUserMemory,
  forgetPersistentUserMemory,
  getUserMemoryPromptBlock,
  askDeepThinkBrain,
} from './gemini';
import {
  recordGeminiLiveSessionStart,
  recordGeminiLiveTokens,
  recordGeminiRateLimit,
  getPreferredLiveModel,
} from './modelUsageTracker';

export type KiboLiveMode = 'guide' | 'copilot';
export type KiboLiveStatus =
  | 'idle'
  | 'connecting'
  | 'listening'
  | 'responding'
  | 'acting'
  | 'error';

export type LiveBoxPosition =
  | 'detach'
  | 'notch'
  | 'bottom'
  | 'top-right'
  | 'top-left'
  | 'bottom-right'
  | 'cursor';

export interface LiveUiConfig {
  position: LiveBoxPosition;
  widthPx: number;
  fontSizePx: number;
  durationSec: number; // 0 = persist until next reply or cleared
}

export const DEFAULT_LIVE_UI_CONFIG: LiveUiConfig = {
  position: 'detach',
  widthPx: 400,
  fontSizePx: 13.5,
  durationSec: 10,
};

const VALID_POSITIONS: LiveBoxPosition[] = [
  'detach',
  'notch',
  'bottom',
  'top-right',
  'top-left',
  'bottom-right',
  'cursor',
];

export function loadLiveUiConfig(): LiveUiConfig {
  try {
    const raw = localStorage.getItem('kibo_live_ui_config_v2');
    if (raw) {
      const p = JSON.parse(raw);
      return {
        position: VALID_POSITIONS.includes(p.position) ? p.position : 'detach',
        widthPx: Math.max(160, Math.min(1600, Number(p.widthPx) || 400)),
        fontSizePx: Math.max(10, Math.min(96, Number(p.fontSizePx) || 13.5)),
        durationSec: Math.max(0, Math.min(120, typeof p.durationSec === 'number' ? p.durationSec : 10)),
      };
    }
  } catch (_) {}
  return { ...DEFAULT_LIVE_UI_CONFIG };
}

export interface LiveScreenBox {
  id: string;
  x: number;
  y: number;
  width?: number;
  height?: number;
  boxWidthPx?: number;
  boxHeightPx?: number;
  fontSizePx?: number;
  textAlign?: 'left' | 'center' | 'right';
  borderless?: boolean;
  title?: string;
  text: string;
  kind: 'note' | 'pin' | 'action';
  hasRect?: boolean;
  ts: number;
}

export interface KiboLiveState {
  active: boolean;
  status: KiboLiveStatus;
  mode: KiboLiveMode;
  micMuted: boolean;
  screenEnabled: boolean;
  watchMode: boolean;
  watchGoal: string;
  activeModel: string;
  replyText: string;
  replyAnchor: { x: number; y: number } | null;
  lastAction: string;
  framesSent: number;
  error: string | null;
  boxes: LiveScreenBox[];
  uiConfig: LiveUiConfig;
}

export interface KiboLiveStartOptions {
  apiKey: string;
  mode: KiboLiveMode;
  userName?: string;
  micDeviceId?: string;
  onStateChange: (state: KiboLiveState) => void;
  onCustomizeApp?: (patch: { notchStyle?: 'classic' | 'floating'; glassEnabled?: boolean; autoTuck?: boolean }) => void;
}

// Prioritize 1,000,000 TPM model first so Free-Tier keys run smoothly without 65K TPM drops.
const LIVE_MODELS = [
  'models/gemini-2.5-flash-native-audio-latest',
  'models/gemini-4-live',
  'models/gemini-3.8-live',
  'models/gemini-3.1-flash-live-preview',
];

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function downsampleTo16kPcm(floatSamples: Float32Array, inputRate: number): Int16Array {
  if (inputRate === 16000) {
    const out = new Int16Array(floatSamples.length);
    for (let i = 0; i < floatSamples.length; i++) {
      const s = Math.max(-1, Math.min(1, floatSamples[i]));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
  }
  const ratio = inputRate / 16000;
  const outLen = Math.max(1, Math.floor(floatSamples.length / ratio));
  const out = new Int16Array(outLen);
  let offsetResult = 0;
  let offsetBuffer = 0;
  while (offsetResult < outLen) {
    const nextOffsetBuffer = Math.min(floatSamples.length, Math.round((offsetResult + 1) * ratio));
    let accum = 0;
    let count = 0;
    for (let i = offsetBuffer; i < nextOffsetBuffer; i++) {
      accum += floatSamples[i];
      count++;
    }
    const sample = count > 0 ? accum / count : 0;
    const clamped = Math.max(-1, Math.min(1, sample));
    out[offsetResult] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
    offsetResult++;
    offsetBuffer = nextOffsetBuffer;
  }
  return out;
}

function buildLiveToolDeclarations() {
  return [
    {
      functionDeclarations: [
        {
          name: 'customize_kibo',
          description:
            'Customize Kibo Live reply box or notch appearance directly (e.g. "make the text box larger/huge/smaller", "make the font 36px", "spawn near cursor and detach", "dock under notch", "move to bottom / top right / follow mouse", "keep replies longer", "switch to floating notch", "switch to guide mode"). No tiny size restrictions.',
          parameters: {
            type: 'OBJECT',
            properties: {
              sizePreset: {
                type: 'STRING',
                enum: ['smaller', 'larger', 'compact', 'medium', 'large', 'xlarge', 'huge', 'reset'],
                description: 'Adjust the reply text box width and font size',
              },
              widthPx: { type: 'NUMBER', description: 'Optional exact width in px (160-1600)' },
              fontSizePx: { type: 'NUMBER', description: 'Optional exact font size in px (10-96)' },
              position: {
                type: 'STRING',
                enum: ['detach', 'notch', 'bottom', 'top-right', 'top-left', 'bottom-right', 'cursor'],
                description:
                  '"detach" (default: spawns next to cursor and stays still), "notch" (under top notch), "bottom", "top-right", "top-left", "bottom-right", or "cursor" (continuous follow)',
              },
              durationSec: {
                type: 'NUMBER',
                description: 'Seconds reply stays visible before hiding (0 = stay until next reply)',
              },
              mode: {
                type: 'STRING',
                enum: ['copilot', 'guide'],
                description: 'Switch between Co-Pilot and Guide Only mode',
              },
              notchStyle: {
                type: 'STRING',
                enum: ['classic', 'floating'],
                description: 'Change Kibo notch style',
              },
              glassEnabled: {
                type: 'BOOLEAN',
                description: 'Toggle frosted glass on Kibo notch',
              },
            },
          },
        },
        {
          name: 'pin_screen_note',
          description:
            'Place or resize/update text boxes, big display titles, checklists, or button callouts anywhere in empty space on screen. Supports UNRESTRICTED font sizes (10-220px), widths (120-1600px), heights, centering, borderless giant text, and updateLatest=true to expand/move an existing box whenever the user says "make it bigger / huge / move it". NEVER call for casual chat replies.',
          parameters: {
            type: 'OBJECT',
            properties: {
              text: { type: 'STRING', description: 'Text to display inside the screen box' },
              title: { type: 'STRING', description: 'Optional short 1-3 word heading' },
              target: { type: 'STRING', description: 'Optional exact visible UI label to frame with corner brackets' },
              xNorm: { type: 'NUMBER', description: 'Screen X position (0-1000). Pick empty space on screen when user asks to write on screen.' },
              yNorm: { type: 'NUMBER', description: 'Screen Y position (0-1000).' },
              widthPx: { type: 'NUMBER', description: 'Unrestricted box width in px (120-1600)' },
              heightPx: { type: 'NUMBER', description: 'Optional minimum box height in px (40-900)' },
              fontSizePx: { type: 'NUMBER', description: 'Unrestricted font size in px (10-220). Go big (48-160) when user asks for large/huge text!' },
              textAlign: { type: 'STRING', enum: ['left', 'center', 'right'] },
              borderless: { type: 'BOOLEAN', description: 'Set true for clean giant floating text directly on screen with no box card' },
              updateLatest: { type: 'BOOLEAN', description: 'Set true to resize, restyle, or move the existing pinned box without duplicating it' },
              keepExisting: {
                type: 'BOOLEAN',
                description: 'Default false. Set true only when placing multiple notes together.',
              },
            },
          },
        },
        {
          name: 'clear_screen_notes',
          description: 'Clear all pinned note boxes from the screen.',
          parameters: { type: 'OBJECT', properties: {} },
        },
        {
          name: 'open_app_or_url',
          description:
            'Open OR bring to front ANY Windows app (e.g. "paint", "chrome", "spotify", "discord", "task manager", "notepad", "vscode", "steam", "epic games") or https:// URL. ALWAYS call this whenever the user asks to open or launch an app, even if you see its icon on the taskbar or think it might already be open - it restores minimized windows automatically or launches fresh.',
          parameters: {
            type: 'OBJECT',
            properties: { target: { type: 'STRING' } },
            required: ['target'],
          },
        },
        {
          name: 'close_app',
          description:
            'Safely close a desktop app or window (e.g. "task manager", "notepad", "discord", "chrome", "paint", or "active"). Always use this instead of Alt+F4.',
          parameters: {
            type: 'OBJECT',
            properties: { appName: { type: 'STRING' } },
            required: ['appName'],
          },
        },
        {
          name: 'switch_window',
          description: 'Bring an already-open desktop window to the front (e.g. "discord", "chrome", "whatsapp", "paint").',
          parameters: {
            type: 'OBJECT',
            properties: { appName: { type: 'STRING' } },
            required: ['appName'],
          },
        },
        {
          name: 'manage_window',
          description:
            'Minimize, maximize, or restore a desktop window (or minimize all windows to show desktop). ALWAYS use this for minimize/maximize/restore instead of clicking titlebar icons or pressing Win+Down.',
          parameters: {
            type: 'OBJECT',
            properties: {
              action: {
                type: 'STRING',
                enum: ['minimize', 'maximize', 'restore', 'minimize_all'],
                description: 'Window action to perform',
              },
              appName: {
                type: 'STRING',
                description: 'App name (e.g. "discord", "chrome", "paint"), "active" for the front window, or "all" for minimize_all',
              },
            },
            required: ['action'],
          },
        },
        {
          name: 'click_on_screen',
          description:
            'Click, double-click, or right-click a visible UI element in Co-Pilot mode. ALWAYS pass both target label AND visual xNorm/yNorm (0-1000) for the exact element inside the intended window so duplicate desktop icons are never clicked by mistake.',
          parameters: {
            type: 'OBJECT',
            properties: {
              target: { type: 'STRING' },
              action: { type: 'STRING', enum: ['click', 'double_click', 'right_click'] },
              xNorm: { type: 'NUMBER', description: 'Visual center X (0-1000) of the element you see on screen' },
              yNorm: { type: 'NUMBER', description: 'Visual center Y (0-1000) of the element you see on screen' },
            },
            required: ['target', 'xNorm', 'yNorm'],
          },
        },
        {
          name: 'type_on_screen',
          description:
            'Click strictly inside a text input field and type text in Co-Pilot mode. ALWAYS pass visual xNorm and yNorm (0-1000) pointing strictly INSIDE the text box itself (never omit coords just because the mouse pointer is hovering nearby, and never aim at the Submit/Search/Write button beside it!). By default clearFirst=true clears existing text before pasting (set clearFirst=false only to append).',
          parameters: {
            type: 'OBJECT',
            properties: {
              text: { type: 'STRING' },
              target: { type: 'STRING', description: 'Optional label/placeholder of the input field' },
              pressEnter: { type: 'BOOLEAN' },
              clearFirst: {
                type: 'BOOLEAN',
                description: 'Default true (Ctrl+A + Backspace inside the input before pasting). Set false only to append.',
              },
              xNorm: { type: 'NUMBER', description: 'REQUIRED: Visual X (0-1000) strictly inside the text input field' },
              yNorm: { type: 'NUMBER', description: 'REQUIRED: Visual Y (0-1000) strictly inside the text input field' },
            },
            required: ['text', 'xNorm', 'yNorm'],
          },
        },
        {
          name: 'scroll_screen',
          description: 'Scroll the active window up or down in Co-Pilot mode.',
          parameters: {
            type: 'OBJECT',
            properties: {
              direction: { type: 'STRING', enum: ['up', 'down'] },
              amount: { type: 'NUMBER' },
            },
            required: ['direction'],
          },
        },
        {
          name: 'drag_mouse',
          description: 'Drag the mouse with left button held from (fromXNorm, fromYNorm) to (toXNorm, toYNorm) in 0-1000 space.',
          parameters: {
            type: 'OBJECT',
            properties: {
              fromXNorm: { type: 'NUMBER' },
              fromYNorm: { type: 'NUMBER' },
              toXNorm: { type: 'NUMBER' },
              toYNorm: { type: 'NUMBER' },
            },
            required: ['fromXNorm', 'fromYNorm', 'toXNorm', 'toYNorm'],
          },
        },
        {
          name: 'draw_strokes',
          description:
            'Draw clean multi-stroke illustrations or custom shapes on MS Paint, Figma, or whiteboards using 0-1000 normalized screen coords inside the visible white canvas (note: Paint canvas is roughly x:150-880, y:340-790, center ~500,565). For common subjects use preset (house, smiley, cat, car, tree, sun, flower, stickman, rocket, heart, star, crown, mountain, fish, robot) with cx, cy, size; for anything custom pass strokes with explicit points or x1/y1/x2/y2.',
          parameters: {
            type: 'OBJECT',
            properties: {
              description: { type: 'STRING', description: 'Short label of what is being drawn (e.g. "house", "cat", "spiral")' },
              preset: {
                type: 'STRING',
                enum: [
                  'house',
                  'smiley',
                  'cat',
                  'car',
                  'tree',
                  'sun',
                  'flower',
                  'stickman',
                  'rocket',
                  'heart',
                  'star',
                  'crown',
                  'mountain',
                  'fish',
                  'robot',
                ],
                description: 'Built-in clean multi-stroke drawing preset (preferred for these subjects!)',
              },
              cx: { type: 'NUMBER', description: 'Canvas center X (0-1000, default 500)' },
              cy: { type: 'NUMBER', description: 'Canvas center Y (0-1000, default 565 inside Paint canvas)' },
              size: { type: 'NUMBER', description: 'Half-height size in 0-1000 units (default 155)' },
              strokes: {
                type: 'ARRAY',
                description: 'Custom strokes when not using a preset. Always supply explicit points or coordinates.',
                items: {
                  type: 'OBJECT',
                  properties: {
                    shape: {
                      type: 'STRING',
                      enum: ['freehand', 'polyline', 'polygon', 'circle', 'ellipse', 'arc', 'rect', 'triangle', 'star', 'heart', 'line'],
                    },
                    cx: { type: 'NUMBER' },
                    cy: { type: 'NUMBER' },
                    r: { type: 'NUMBER' },
                    rx: { type: 'NUMBER' },
                    ry: { type: 'NUMBER' },
                    startDeg: { type: 'NUMBER' },
                    endDeg: { type: 'NUMBER' },
                    x1: { type: 'NUMBER' },
                    y1: { type: 'NUMBER' },
                    x2: { type: 'NUMBER' },
                    y2: { type: 'NUMBER' },
                    x: { type: 'NUMBER' },
                    y: { type: 'NUMBER' },
                    width: { type: 'NUMBER' },
                    height: { type: 'NUMBER' },
                    points: {
                      type: 'ARRAY',
                      items: {
                        type: 'OBJECT',
                        properties: { x: { type: 'NUMBER' }, y: { type: 'NUMBER' } },
                        required: ['x', 'y'],
                      },
                    },
                  },
                },
              },
            },
          },
        },
        {
          name: 'press_shortcut',
          description: 'Press a safe keyboard shortcut (e.g. "ctrl+t", "ctrl+l", "ctrl+z", "enter", "f5"). Never use Alt+F4.',
          parameters: {
            type: 'OBJECT',
            properties: { keys: { type: 'STRING' } },
            required: ['keys'],
          },
        },
        {
          name: 'control_media',
          description: 'Control music playback (playpause, next, prev) or master volume (0-100).',
          parameters: {
            type: 'OBJECT',
            properties: {
              action: { type: 'STRING', enum: ['playpause', 'next', 'prev', 'set_volume'] },
              volume: { type: 'NUMBER' },
            },
            required: ['action'],
          },
        },
        {
          name: 'send_discord_or_slack',
          description: 'Send a message via connected Discord Bot or Slack. Confirm first unless explicitly instructed.',
          parameters: {
            type: 'OBJECT',
            properties: {
              platform: { type: 'STRING', enum: ['discord', 'slack'] },
              channelOrUser: { type: 'STRING' },
              serverName: { type: 'STRING' },
              message: { type: 'STRING' },
            },
            required: ['platform', 'channelOrUser', 'message'],
          },
        },
        {
          name: 'send_email',
          description: 'Send or draft an email via connected Gmail. Confirm before sending.',
          parameters: {
            type: 'OBJECT',
            properties: {
              recipient: { type: 'STRING' },
              subject: { type: 'STRING' },
              body: { type: 'STRING' },
              mode: { type: 'STRING', enum: ['send', 'draft'] },
            },
            required: ['recipient', 'subject', 'body'],
          },
        },
        {
          name: 'remember_fact',
          description:
            'Save a persistent fact, preference, profile name, contact, or the user name locally across sessions whenever the user asks you to remember something or introduces their name.',
          parameters: {
            type: 'OBJECT',
            properties: {
              fact: {
                type: 'STRING',
                description: 'Short clear fact to remember (e.g. "User Chrome profile is Visual", "User prefers dark themes")',
              },
              userName: {
                type: 'STRING',
                description: 'Optional user first name ONLY if the user explicitly stated their name',
              },
            },
          },
        },
        {
          name: 'forget_fact',
          description:
            'Remove saved persistent memory fact(s) matching a keyword (or "all" to clear all saved facts) when the user asks you to forget something.',
          parameters: {
            type: 'OBJECT',
            properties: {
              keyword: {
                type: 'STRING',
                description: 'Keyword from the fact to forget (e.g. "chrome profile", "movie", or "all")',
              },
            },
            required: ['keyword'],
          },
        },
        {
          name: 'deep_think',
          description:
            'Escalate a hard reasoning, creative/obscure/rare answer, tricky visual puzzle, small-text reading, math, strategy, or coding question to Kibo high-intelligence vision+reasoning brain (with a crisp full-resolution screenshot). ALWAYS use this whenever a task needs clever, non-obvious, rare, or deeply accurate thinking instead of generic obvious answers!',
          parameters: {
            type: 'OBJECT',
            properties: {
              task: {
                type: 'STRING',
                description: 'Exact clear description of what to solve, read, analyze, or generate from the screen',
              },
              includeScreen: {
                type: 'BOOLEAN',
                description: 'Default true. Attach a crisp full-resolution screenshot of the current screen.',
              },
              creativity: {
                type: 'STRING',
                enum: ['precise', 'balanced', 'creative'],
                description: 'Use "creative" for rare/obscure/uncommon/clever answers, "precise" for code/math/exact reading, "balanced" for general puzzles',
              },
            },
            required: ['task'],
          },
        },
        {
          name: 'set_watch_mode',
          description:
            'Turn general autonomous Watch Mode ON or OFF. When ON, Kibo continuously watches screen updates at 1 FPS and automatically reacts/helps with the user goal whenever the screen changes without waiting for the user to keep speaking. Turn OFF when user says "stop watching" or "pause watching".',
          parameters: {
            type: 'OBJECT',
            properties: {
              enabled: { type: 'BOOLEAN' },
              goal: {
                type: 'STRING',
                description: 'Short clear description of what to watch for and do whenever the screen updates',
              },
            },
            required: ['enabled'],
          },
        },
      ],
    },
  ];
}

interface UIElementLite {
  label: string;
  role: string;
  x: number;
  y: number;
  w: number;
  h: number;
  source?: string;
}

function matchLocalElement(
  target: string,
  elements: UIElementLite[],
  hintPos?: { x: number; y: number } | null,
  preferInput = false
): UIElementLite | null {
  const q = String(target || '')
    .toLowerCase()
    .replace(/^(?:the|a|an)\s+/i, '')
    .replace(/\s+(?:button|icon|tab|link|item|field|box|input|profile|card)$/i, '')
    .trim();
  if (!q) return null;

  let best: UIElementLite | null = null;
  let bestScore = 0;

  for (const el of elements) {
    const lbl = String(el.label || '').toLowerCase().trim();
    if (!lbl) continue;
    let score = 0;
    if (lbl === q) score = 100;
    else if (lbl.startsWith(q + ' ') || lbl.endsWith(' ' + q)) score = 74;
    else if (lbl.startsWith(q) || q.startsWith(lbl)) score = 68 - Math.min(20, Math.abs(lbl.length - q.length));
    else if (lbl.includes(q)) score = 56 - Math.min(25, Math.abs(lbl.length - q.length));
    else if (q.length >= 4 && q.includes(lbl) && lbl.length >= 3) score = 45;
    else continue;

    if (el.source === 'uia') score += 8;
    const role = String(el.role || '').toLowerCase();
    if (preferInput) {
      if (['edit', 'combobox', 'document'].includes(role)) score += 28;
      else if (['button', 'hyperlink', 'tab', 'menuitem'].includes(role)) score -= 45;
    } else if (['button', 'edit', 'hyperlink', 'tab', 'menuitem', 'listitem'].includes(role)) {
      score += 6;
    }

    // Spatial fusion: when Gemini provided visual (xNorm, yNorm), strongly prefer elements near
    // that location and reject far-away duplicate labels (e.g. desktop icon "Visual - Chrome" vs Chrome profile "Visual")!
    if (hintPos) {
      const dist = Math.hypot(el.x - hintPos.x, el.y - hintPos.y);
      if (dist <= 130) score += 45;
      else if (dist <= 260) score += 22;
      else if (dist <= 360) score -= 10;
      else score -= 65;
    }

    if (score > bestScore) {
      bestScore = score;
      best = el;
    }
  }
  const minThreshold = hintPos ? 60 : 45;
  return bestScore >= minThreshold ? best : null;
}

export class KiboLiveSession {
  private ws: WebSocket | null = null;
  private micStream: MediaStream | null = null;
  private micCtx: AudioContext | null = null;
  private micProcessor: ScriptProcessorNode | null = null;
  private screenTimer: ReturnType<typeof setInterval> | null = null;
  private replyClearTimer: ReturnType<typeof setTimeout> | null = null;
  private actionBadgeTimer: ReturnType<typeof setTimeout> | null = null;
  private lastScreenHash: string | null = null;
  private lastScreenSize = { w: 1920, h: 1080 };
  private lastCursorPos = { x: 960, y: 420 };
  private forceNextFrame = true;
  private frameInFlight = false;
  private userJustSpokeAt = 0;
  private apiKey = '';
  private userName = '';
  private controlAborted = false;
  private turnReplyStarted = false;
  private reconnecting = false;
  private reconnectAttempts = 0;
  private lastLiveTotalTokens = 0;
  private lastWatchNudgeAt = 0;
  private watchNudgePending = false;
  private watchNudgeHash: string | null = null;
  private dropStaleWatchTurn = false;
  private watchNudgeResetTimer: ReturnType<typeof setTimeout> | null = null;
  private boxSeq = 0;
  private onStateChange: ((state: KiboLiveState) => void) | null = null;
  private onCustomizeApp: KiboLiveStartOptions['onCustomizeApp'] | null = null;

  private state: KiboLiveState = {
    active: false,
    status: 'idle',
    mode: 'copilot',
    micMuted: false,
    screenEnabled: true,
    watchMode: false,
    watchGoal: '',
    activeModel: '',
    replyText: '',
    replyAnchor: null,
    lastAction: '',
    framesSent: 0,
    error: null,
    boxes: [],
    uiConfig: loadLiveUiConfig(),
  };

  private emit(patch: Partial<KiboLiveState>) {
    this.state = { ...this.state, ...patch };
    this.onStateChange?.(this.state);
  }

  public getState(): KiboLiveState {
    return this.state;
  }

  public updateCursorPos(x: number, y: number) {
    this.lastCursorPos = { x, y };
  }

  public updateUiConfig(patch: Partial<LiveUiConfig>) {
    const next: LiveUiConfig = {
      position: patch.position && VALID_POSITIONS.includes(patch.position) ? patch.position : this.state.uiConfig.position,
      widthPx: Math.max(160, Math.min(1600, Math.round(patch.widthPx ?? this.state.uiConfig.widthPx))),
      fontSizePx: Math.max(
        10,
        Math.min(96, Math.round((patch.fontSizePx ?? this.state.uiConfig.fontSizePx) * 2) / 2)
      ),
      durationSec: Math.max(0, Math.min(120, Math.round(patch.durationSec ?? this.state.uiConfig.durationSec))),
    };
    try {
      localStorage.setItem('kibo_live_ui_config_v2', JSON.stringify(next));
    } catch (_) {}
    if (this.state.active) {
      (window as any).kiboAPI?.setLiveModeActive?.(true, next.position === 'cursor');
    }
    this.emit({ uiConfig: next });
    return next;
  }

  private setActionToast(label: string, ms = 3800) {
    if (this.actionBadgeTimer) clearTimeout(this.actionBadgeTimer);
    this.emit({ lastAction: label });
    if (ms > 0) {
      this.actionBadgeTimer = setTimeout(() => {
        this.emit({ lastAction: '' });
      }, ms);
    }
  }

  public setMode(mode: KiboLiveMode) {
    this.controlAborted = false;
    this.setActionToast(mode === 'copilot' ? 'Co-Pilot active' : 'Guide only', 2400);
    this.emit({ mode });
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(
        JSON.stringify({
          clientContent: {
            turns: [
              {
                role: 'user',
                parts: [
                  {
                    text:
                      mode === 'copilot'
                        ? '[MODE] CO-PILOT active.'
                        : '[MODE] GUIDE ONLY active. Do not click, type, or close apps.',
                  },
                ],
              },
            ],
            turnComplete: false,
          },
        })
      );
    }
  }

  public setMicMuted(muted: boolean) {
    this.emit({ micMuted: muted });
  }

  public setScreenEnabled(enabled: boolean) {
    this.forceNextFrame = enabled;
    this.emit({ screenEnabled: enabled, ...(enabled ? {} : { watchMode: false }) });
  }

  public setWatchMode(enabled: boolean, goal?: string) {
    const cleanGoal = typeof goal === 'string' && goal.trim() ? goal.trim() : this.state.watchGoal;
    this.watchNudgePending = false;
    if (this.watchNudgeResetTimer) {
      clearTimeout(this.watchNudgeResetTimer);
      this.watchNudgeResetTimer = null;
    }
    this.emit({
      watchMode: enabled,
      watchGoal: enabled ? cleanGoal : '',
      ...(enabled ? { screenEnabled: true } : {}),
    });
    this.setActionToast(
      enabled
        ? cleanGoal
          ? `Watching: ${cleanGoal.slice(0, 34)}`
          : 'Watch Mode on (auto-reacting to screen)'
        : 'Watch Mode off',
      2600
    );
    if (this.state.active) {
      this.forceNextFrame = true;
      this.startScreenLoop();
    }
  }

  public clearBoxes() {
    this.emit({ boxes: [], replyText: '' });
  }

  public abortControl(reason = 'manual_stop') {
    if (reason === 'mouse_override') {
      // Only stop the active stroke/drag on mouse movement - never permanently lock user out of Co-Pilot!
      this.setActionToast('Stopped action (mouse moved)', 2400);
      this.emit({
        status: this.state.active ? 'listening' : 'idle',
      });
      return;
    }
    this.controlAborted = true;
    this.watchNudgePending = false;
    const label =
      reason === 'double_esc'
        ? 'Paused via Double-Esc (Guide only)'
        : 'Control paused (Guide only)';
    this.emit({
      mode: 'guide',
      watchMode: false,
      status: this.state.active ? 'listening' : 'idle',
      replyText: label,
    });
    this.scheduleReplyClear(3500);
  }

  private scheduleReplyClear(msOverride?: number) {
    if (this.replyClearTimer) clearTimeout(this.replyClearTimer);
    const ms =
      typeof msOverride === 'number'
        ? msOverride
        : this.state.uiConfig.durationSec === 0
        ? 0
        : this.state.uiConfig.durationSec * 1000;
    if (ms <= 0) return;
    this.replyClearTimer = setTimeout(() => {
      this.emit({ replyText: '' });
    }, ms);
  }

  public async start(opts: KiboLiveStartOptions): Promise<boolean> {
    await this.stop();

    this.apiKey = (opts.apiKey || '').trim();
    this.userName = opts.userName || '';
    this.onStateChange = opts.onStateChange;
    this.onCustomizeApp = opts.onCustomizeApp || null;
    this.lastScreenHash = null;
    this.forceNextFrame = true;
    this.controlAborted = false;
    this.turnReplyStarted = false;
    this.reconnecting = false;
    this.reconnectAttempts = 0;

    const uiConfig = loadLiveUiConfig();

    if (!this.apiKey) {
      this.emit({
        active: false,
        status: 'error',
        error: 'Add your Gemini API key in Settings -> Account first.',
        uiConfig,
      });
      return false;
    }

    try {
      const pos = await (window as any).kiboAPI?.getLiveCursorPos?.();
      if (pos && typeof pos.x === 'number' && typeof pos.y === 'number') {
        this.lastCursorPos = { x: pos.x, y: pos.y };
      }
    } catch (_) {}

    this.emit({
      active: true,
      status: 'connecting',
      mode: opts.mode,
      micMuted: false,
      screenEnabled: true,
      watchMode: false,
      watchGoal: '',
      replyText: '',
      replyAnchor: { ...this.lastCursorPos },
      lastAction: 'Connecting...',
      framesSent: 0,
      error: null,
      boxes: [],
      uiConfig,
    });

    (window as any).kiboAPI?.setLiveModeActive?.(true, uiConfig.position === 'cursor');

    const connected = await this.connectWithFallback(this.userName);
    if (!connected) {
      (window as any).kiboAPI?.setLiveModeActive?.(false, false);
      this.emit({
        active: false,
        status: 'error',
        replyText: '',
        lastAction: '',
        error: 'Could not connect to Gemini Live. Check your Gemini API key or rate limit.',
      });
      return false;
    }

    const micOk = await this.startMicrophone(opts.micDeviceId);
    if (!micOk) {
      await this.stop();
      this.emit({
        active: false,
        status: 'error',
        error: 'Microphone permission denied or unavailable.',
      });
      return false;
    }

    this.startScreenLoop();
    this.emit({
      status: 'listening',
      lastAction: '',
    });
    return true;
  }

  private async connectWithFallback(userName: string, skipModel?: string): Promise<boolean> {
    const memoryBlock = getUserMemoryPromptBlock();
    const sysInstruction = [
      `You are Kibo in Silent Live Mode on Windows.`,
      userName ? `User name: ${userName}.` : '',
      `You see live screen frames and hear the user speak. Your reply is displayed as clean text inside Kibo's notch card.`,
      `RULES:`,
      `1. Reply naturally and concisely (1-2 short sentences). Never narrate your internal reasoning or meta-commentary.`,
      `2. NEVER call pin_screen_note for normal replies or action confirmations. ONLY call pin_screen_note when the user explicitly asks to write/display text on screen, make a big banner/note in empty space, or point at a button. There are NO tiny size limits - pass large fontSizePx (e.g. 48, 84, 140) and widthPx (e.g. 600, 1000) or updateLatest: true when asked to make a screen box bigger or huge!`,
      `3. If the user asks to customize Kibo or the Live reply box (e.g. "make the text box larger/huge/smaller", "make the font bigger", "spawn near cursor and detach", "dock under notch", "move it to the bottom / top right / follow cursor", "keep replies visible longer", "switch to floating notch", "switch to guide mode"), call customize_kibo immediately!`,
      `4. In Co-Pilot mode, execute PC actions right away:`,
      `   - Open app or URL -> ALWAYS call open_app_or_url(target) whenever the user says "open <app>" or "open <website>.com/.io" - NEVER type a website URL into a Google search bar or say "it's already open"! open_app_or_url opens URLs directly and restores minimized apps.`,
      `   - Close app/window -> close_app(appName) (NEVER Alt+F4). Pass "active" to close the front window, or the app name like "chrome", "notepad", "discord", "paint".`,
      `   - Minimize / maximize / restore window -> ALWAYS use manage_window(action, appName) (NEVER click tiny titlebar icons or press Win+Down!). Use action="minimize_all" for "minimize everything" / "show desktop".`,
      `   - Switch open window -> switch_window(appName).`,
      `   - Click/type/scroll/drag/shortcut -> click_on_screen (ALWAYS pass visual xNorm & yNorm 0-1000!) / type_on_screen (ALWAYS pass xNorm & yNorm strictly INSIDE the text input box so it clicks & focuses the box before clearing/pasting - never assume an input is already focused just because the mouse pointer is nearby!) / scroll_screen / drag_mouse / press_shortcut.`,
      `   - Draw in Paint/Figma/whiteboard -> draw_strokes (use preset: "house"|"smiley"|"cat"|"car"|"tree"|"sun"|"flower"|"stickman"|"rocket"|"heart"|"star"|"crown"|"mountain"|"fish"|"robot" with cx/cy inside the white canvas, or pass explicit points/coordinates for custom sketches).`,
      `5. HONESTY & ACCURACY RULE: If any tool returns ok: false or success: false, NEVER say you did it. Trust any [SCREEN CONTEXT] ground-truth OCR text over fuzzy guesses from older frames!`,
      `6. DEEP THINK (DUAL-BRAIN): Whenever the user asks for clever, obscure, rare, creative, non-obvious, tricky visual, math, strategy, or coding answers - call deep_think(task, includeScreen: true, creativity) FIRST to consult Kibo's smarter full-resolution reasoning brain, then share or type the smart real answer!`,
      `7. WATCH MODE: If the user asks you to continuously watch the screen and keep reacting/helping/guessing/typing without being prompted each time, call set_watch_mode(enabled: true, goal: "..."). Call set_watch_mode(enabled: false) when they ask you to stop watching.`,
      `8. LEARNED USER RULES & MEMORY: Follow every preference/habit saved in PERSISTENT USER MEMORY strictly as a permanent rule across sessions! Use remember_fact whenever the user teaches you a rule, preference, profile, or detail (or states their name), and forget_fact when they ask you to forget something.`,
      `9. Ask confirmation before sending emails or Discord/Slack messages unless explicitly confirmed.`,
      memoryBlock ? memoryBlock.trim() : '',
    ]
      .filter(Boolean)
      .join('\n');

    const pref = getPreferredLiveModel();
    const prefFull = pref !== 'auto' ? `models/${pref}` : null;
    const baseOrder =
      prefFull && LIVE_MODELS.includes(prefFull)
        ? [prefFull, ...LIVE_MODELS.filter((m) => m !== prefFull)]
        : LIVE_MODELS;
    const candidateModels = skipModel
      ? [...baseOrder.filter((m) => m !== skipModel), skipModel]
      : baseOrder;

    for (const model of candidateModels) {
      const ok = await new Promise<boolean>((resolve) => {
        let settled = false;
        const url = `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${encodeURIComponent(
          this.apiKey
        )}`;

        let ws: WebSocket;
        try {
          ws = new WebSocket(url);
        } catch {
          return resolve(false);
        }

        const timeout = setTimeout(() => {
          if (!settled) {
            settled = true;
            try {
              ws.close();
            } catch {}
            resolve(false);
          }
        }, 6500);

        ws.onopen = () => {
          try {
            ws.send(
              JSON.stringify({
                setup: {
                  model,
                  generationConfig: {
                    responseModalities: ['AUDIO'],
                    speechConfig: {
                      voiceConfig: {
                        prebuiltVoiceConfig: {
                          voiceName: 'Aoede',
                        },
                      },
                    },
                  },
                  // Intentionally omit inputAudioTranscription so we don't echo what the user said
                  outputAudioTranscription: {},
                  systemInstruction: {
                    parts: [{ text: sysInstruction }],
                  },
                  tools: buildLiveToolDeclarations(),
                },
              })
            );
          } catch {
            clearTimeout(timeout);
            if (!settled) {
              settled = true;
              resolve(false);
            }
          }
        };

        ws.onmessage = async (ev) => {
          try {
            const raw =
              typeof ev.data === 'string'
                ? ev.data
                : ev.data instanceof Blob
                ? await ev.data.text()
                : '';
            if (!raw) return;
            const msg = JSON.parse(raw);

            if (!settled && msg.setupComplete) {
              settled = true;
              clearTimeout(timeout);
              this.ws = ws;
              this.reconnectAttempts = 0;
              this.lastLiveTotalTokens = 0;
              const cleanModel = model.replace('models/', '');
              recordGeminiLiveSessionStart(cleanModel);
              this.emit({ activeModel: cleanModel });
              resolve(true);
              return;
            }

            if (!settled && msg.error) {
              settled = true;
              clearTimeout(timeout);
              try {
                ws.close();
              } catch {}
              resolve(false);
              return;
            }

            this.handleServerMessage(msg);
          } catch (_) {}
        };

        ws.onclose = (ev) => {
          clearTimeout(timeout);
          if (!settled) {
            settled = true;
            resolve(false);
          } else if (this.ws === ws && this.state.active && ev.code !== 1000) {
            this.ws = null;
            if (ev.code === 1008 || /quota|rate|429|resource_exhausted/i.test(ev.reason || '')) {
              recordGeminiRateLimit(model.replace('models/', ''), 60_000);
            }
            if (!this.reconnecting && this.reconnectAttempts < 3) {
              this.reconnecting = true;
              this.reconnectAttempts += 1;
              this.setActionToast('Reconnecting...', 2500);
              setTimeout(async () => {
                if (!this.state.active) {
                  this.reconnecting = false;
                  return;
                }
                const recovered = await this.connectWithFallback(this.userName, model);
                this.reconnecting = false;
                if (recovered) {
                  this.forceNextFrame = true;
                  this.emit({ status: 'listening', error: null });
                  this.setActionToast('', 0);
                } else {
                  const reason = ev.reason || `Live stream closed (${ev.code})`;
                  await this.stop();
                  this.emit({ status: 'error', error: reason });
                }
              }, 600);
            } else {
              const reason = ev.reason || `Live stream closed (${ev.code})`;
              this.stop().then(() => {
                this.emit({ status: 'error', error: reason });
              });
            }
          }
        };

        ws.onerror = () => {
          clearTimeout(timeout);
          if (!settled) {
            settled = true;
            resolve(false);
          }
        };
      });

      if (ok) return true;
    }

    return false;
  }

  private async startMicrophone(micDeviceId?: string): Promise<boolean> {
    try {
      const audioConstraints: MediaTrackConstraints = {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
        sampleRate: 16000,
      };
      if (micDeviceId && micDeviceId !== 'default') {
        audioConstraints.deviceId = { ideal: micDeviceId };
      }

      const stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints });
      this.micStream = stream;

      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      const ctx = new AudioCtx();
      this.micCtx = ctx;
      if (ctx.state === 'suspended') {
        await ctx.resume().catch(() => {});
      }

      const source = ctx.createMediaStreamSource(stream);
      const processor = ctx.createScriptProcessor(4096, 1, 1);
      this.micProcessor = processor;

      const zeroGain = ctx.createGain();
      zeroGain.gain.value = 0;

      processor.onaudioprocess = (e) => {
        if (!this.state.active || this.state.micMuted) return;
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;

        const input = e.inputBuffer.getChannelData(0);
        let sumSq = 0;
        for (let i = 0; i < input.length; i++) {
          sumSq += input[i] * input[i];
        }
        const rms = Math.sqrt(sumSq / input.length);
        const now = performance.now();
        if (rms > 0.022) {
          if (now - this.userJustSpokeAt > 1800) {
            this.forceNextFrame = true;
            // Refresh cursor snapshot once on speech onset (zero 30fps polling) for Spawn-at-Cursor & Detach
            (window as any).kiboAPI?.getLiveCursorPos?.().then((pos: any) => {
              if (pos && typeof pos.x === 'number' && typeof pos.y === 'number') {
                this.lastCursorPos = { x: pos.x, y: pos.y };
              }
            }).catch(() => {});
            // Immediately capture a fresh screen frame when the user starts speaking so Gemini never acts on a stale frame
            this.captureAndSendFrameNow();
          }
          this.userJustSpokeAt = now;
        }

        const pcm16 = downsampleTo16kPcm(input, ctx.sampleRate);
        const base64 = bytesToBase64(new Uint8Array(pcm16.buffer));
        try {
          this.ws.send(
            JSON.stringify({
              realtimeInput: {
                audio: {
                  mimeType: 'audio/pcm;rate=16000',
                  data: base64,
                },
              },
            })
          );
        } catch (_) {}
      };

      source.connect(processor);
      processor.connect(zeroGain);
      zeroGain.connect(ctx.destination);
      return true;
    } catch (err) {
      console.warn('[KiboLive] Mic start failed:', err);
      return false;
    }
  }

  private startScreenLoop() {
    if (this.screenTimer) clearInterval(this.screenTimer);
    let inFlight = false;

    const tick = async () => {
      if (inFlight || !this.state.active || !this.state.screenEnabled) return;
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      const api = (window as any).kiboAPI;
      if (!api?.captureLiveFrame) return;

      inFlight = true;
      try {
        const force = this.forceNextFrame;
        this.forceNextFrame = false;
        const frame = await api.captureLiveFrame(this.lastScreenHash, force);
        if (frame?.ok) {
          if (frame.screenWidth && frame.screenHeight) {
            this.lastScreenSize = { w: frame.screenWidth, h: frame.screenHeight };
          }
          if (typeof frame.cursorX === 'number' && typeof frame.cursorY === 'number') {
            this.lastCursorPos = { x: frame.cursorX, y: frame.cursorY };
          }
          if (frame.hash) {
            this.lastScreenHash = String(frame.hash);
          }
          if (!frame.unchanged && frame.base64 && this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(
              JSON.stringify({
                realtimeInput: {
                  video: {
                    mimeType: 'image/jpeg',
                    data: frame.base64,
                  },
                },
              })
            );
            this.emit({ framesSent: this.state.framesSent + 1 });

            // Stale-reply guard: if a new screen update arrives before a pending Watch reply starts,
            // mark that outdated Watch reply to be skipped so stale guesses never appear on a new round!
            if (this.watchNudgePending && this.watchNudgeHash && frame.hash && frame.hash !== this.watchNudgeHash && !this.turnReplyStarted) {
              this.dropStaleWatchTurn = true;
            }

            // Autonomous Watch Mode: when enabled and the screen genuinely changed (dense 384-pt diff),
            // ground Gemini with real on-device OCR + active URL so it never hallucinates screen text!
            if (this.state.watchMode && !force) {
              const now = performance.now();
              const canNudge =
                !this.watchNudgePending &&
                this.state.status === 'listening' &&
                now - this.userJustSpokeAt > 2200 &&
                now - this.lastWatchNudgeAt > 2800;
              if (canNudge && this.ws && this.ws.readyState === WebSocket.OPEN) {
                this.watchNudgePending = true;
                this.dropStaleWatchTurn = false;
                this.watchNudgeHash = frame.hash ? String(frame.hash) : null;
                this.lastWatchNudgeAt = now;
                if (this.watchNudgeResetTimer) clearTimeout(this.watchNudgeResetTimer);
                this.watchNudgeResetTimer = setTimeout(() => {
                  this.watchNudgePending = false;
                }, 10_000);
                const groundTruth = await this.readGroundTruthScreenContext();
                if (!this.state.active || !this.state.watchMode || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
                  this.watchNudgePending = false;
                } else {
                  const goalLine = this.state.watchGoal
                    ? `Active goal: "${this.state.watchGoal}".`
                    : 'Watch what changed on screen and help concisely if useful.';
                  const ctxLine = groundTruth ? `\n[SCREEN CONTEXT] ${groundTruth}` : '';
                  try {
                    this.ws.send(
                      JSON.stringify({
                        clientContent: {
                          turns: [
                            {
                              role: 'user',
                              parts: [
                                {
                                  text: `[WATCH UPDATE] Screen updated. ${goalLine}${ctxLine}\nTrust the exact [SCREEN CONTEXT] text above (never hallucinate older rounds). Use deep_think if clever/rare/sharp reasoning helps, and execute actions right away if the goal involves typing/clicking. Keep replies short.`,
                                },
                              ],
                            },
                          ],
                          turnComplete: true,
                        },
                      })
                    );
                  } catch (_) {
                    this.watchNudgePending = false;
                  }
                }
              }
            }
          }
        }
      } catch (_) {
      } finally {
        inFlight = false;
      }
    };

    tick();
    this.screenTimer = setInterval(tick, this.state.watchMode ? 1000 : 1500);
  }

  private async handleServerMessage(msg: any) {
    // Capture real token accounting from Gemini Live API usageMetadata when present
    const totalLiveTok = msg?.usageMetadata?.totalTokenCount;
    if (typeof totalLiveTok === 'number' && totalLiveTok > this.lastLiveTotalTokens && this.state.activeModel) {
      const delta = totalLiveTok - this.lastLiveTotalTokens;
      this.lastLiveTotalTokens = totalLiveTok;
      recordGeminiLiveTokens(this.state.activeModel, delta);
    }

    if (msg?.serverContent?.interrupted) {
      this.turnReplyStarted = false;
      this.watchNudgePending = false;
      this.dropStaleWatchTurn = false;
      this.emit({ status: 'listening' });
    }

    // STRICTLY read outputTranscription.text (clean final spoken reply ONLY).
    // On Gemini 2.5 Native Audio models, modelTurn.parts[].text contains internal chain-of-thought
    // reasoning ("**Crafting a friendly reply** I realize I'm in silent mode..."), so we NEVER read it.
    const rawOut = msg?.serverContent?.outputTranscription?.text;
    if (!this.dropStaleWatchTurn && typeof rawOut === 'string' && rawOut.length > 0) {
      const cleaned = rawOut.replace(/<noise>|<ctrl\d+>/gi, '');
      if (cleaned.length > 0) {
        if (this.replyClearTimer) {
          clearTimeout(this.replyClearTimer);
          this.replyClearTimer = null;
        }
        const prev = this.state.replyText;
        const needsSpace =
          this.turnReplyStarted &&
          prev.length > 0 &&
          /[.!?]$/.test(prev) &&
          /^[A-Za-z0-9]/.test(cleaned);
        const nextReply = this.turnReplyStarted
          ? (prev + (needsSpace ? ' ' : '') + cleaned).slice(-600)
          : cleaned.trimStart();
        if (nextReply.trim().length > 0) {
          const isFreshTurn = !this.turnReplyStarted;
          this.turnReplyStarted = true;
          this.emit({
            status: 'responding',
            replyText: nextReply,
            ...(isFreshTurn ? { replyAnchor: { ...this.lastCursorPos } } : {}),
          });
        }
      }
    }

    if (msg?.serverContent?.turnComplete) {
      this.turnReplyStarted = false;
      this.watchNudgePending = false;
      this.dropStaleWatchTurn = false;
      this.emit({ status: 'listening' });
      if (this.state.replyText) {
        this.scheduleReplyClear();
      }
    }

    const calls = msg?.toolCall?.functionCalls;
    if (Array.isArray(calls) && calls.length > 0) {
      this.emit({ status: 'acting' });
      const responses: Array<{ id: string; name: string; response: any }> = [];
      for (const call of calls) {
        const result = await this.executeLiveTool(call.name, call.args || {});
        responses.push({
          id: call.id,
          name: call.name,
          response: { result },
        });
      }
      this.forceNextFrame = true;
      this.turnReplyStarted = false;
      // Push a fresh screen snapshot right away after actions settle so Gemini sees the true result
      setTimeout(() => {
        this.captureAndSendFrameNow();
      }, 320);
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ toolResponse: { functionResponses: responses } }));
      }
      this.emit({ status: 'listening' });
    }
  }

  private pushBox(box: Omit<LiveScreenBox, 'id' | 'ts'>, keepExisting: boolean, ephemeralMs?: number) {
    const id = `box_${Date.now()}_${++this.boxSeq}`;
    const fullBox: LiveScreenBox = { ...box, id, ts: Date.now() };
    const nextBoxes = keepExisting
      ? [...this.state.boxes.filter((b) => b.kind !== 'action'), fullBox].slice(-4)
      : [fullBox];
    this.emit({ boxes: nextBoxes });

    if (ephemeralMs && ephemeralMs > 0) {
      setTimeout(() => {
        this.emit({
          boxes: this.state.boxes.filter((b) => b.id !== id),
        });
      }, ephemeralMs);
    }
  }

  private async readGroundTruthScreenContext(): Promise<string> {
    const api = (window as any).kiboAPI;
    const parts: string[] = [];
    try {
      const [ctx, scan] = await Promise.all([
        api?.getActivePageContext?.().catch(() => null),
        api?.scanUIElements?.().catch(() => null),
      ]);
      if (ctx?.appName) parts.push(`App: ${ctx.appName}`);
      if (ctx?.windowTitle) parts.push(`Window: ${String(ctx.windowTitle).slice(0, 80)}`);
      if (ctx?.browserUrl) parts.push(`URL: ${String(ctx.browserUrl).slice(0, 100)}`);
      const ocrText = String(scan?.screen_text || scan?.screenText || '').replace(/\s+/g, ' ').trim();
      if (ocrText) parts.push(`Visible OCR Text: "${ocrText.slice(0, 560)}"`);
    } catch (_) {}
    return parts.join(' | ');
  }

  private async captureAndSendFrameNow() {
    if (this.frameInFlight || !this.state.active || !this.state.screenEnabled) return;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const api = (window as any).kiboAPI;
    if (!api?.captureLiveFrame) return;
    this.frameInFlight = true;
    try {
      const frame = await api.captureLiveFrame(this.lastScreenHash, true);
      if (frame?.ok) {
        if (frame.screenWidth && frame.screenHeight) {
          this.lastScreenSize = { w: frame.screenWidth, h: frame.screenHeight };
        }
        if (typeof frame.cursorX === 'number' && typeof frame.cursorY === 'number') {
          this.lastCursorPos = { x: frame.cursorX, y: frame.cursorY };
        }
        if (frame.hash) this.lastScreenHash = String(frame.hash);
        if (frame.base64 && this.ws && this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(
            JSON.stringify({
              realtimeInput: {
                video: { mimeType: 'image/jpeg', data: frame.base64 },
              },
            })
          );
          this.emit({ framesSent: this.state.framesSent + 1 });
        }
      }
    } catch (_) {
    } finally {
      this.frameInFlight = false;
    }
  }

  private async resolveTargetBox(
    target: string,
    xNorm?: number,
    yNorm?: number,
    preferInput = false
  ): Promise<{ x: number; y: number; w: number; h: number; label: string } | null> {
    const api = (window as any).kiboAPI;
    const sw = this.lastScreenSize.w || window.screen.width || 1920;
    const sh = this.lastScreenSize.h || window.screen.height || 1080;

    const hasValidHint =
      typeof xNorm === 'number' &&
      typeof yNorm === 'number' &&
      Number.isFinite(xNorm) &&
      Number.isFinite(yNorm) &&
      xNorm >= 0 &&
      xNorm <= 1000 &&
      yNorm >= 0 &&
      yNorm <= 1000;

    const hintPos = hasValidHint
      ? {
          x: Math.round((xNorm! / 1000) * sw),
          y: Math.round((yNorm! / 1000) * sh),
        }
      : null;

    if (target && api?.scanUIElements) {
      try {
        const scan = await api.scanUIElements();
        const elements: UIElementLite[] = scan?.elements || [];
        const matched = matchLocalElement(target, elements, hintPos, preferInput);
        if (matched) {
          return {
            x: matched.x,
            y: matched.y,
            w: Math.max(28, matched.w),
            h: Math.max(22, matched.h),
            label: matched.label,
          };
        }
      } catch (_) {}
    }

    // If Gemini pointed at a clear visual coordinate (e.g. Chrome Profile card, custom WebUI button,
    // or canvas element that UIA doesn't expose), trust the visual coordinate instead of clicking a far-away label!
    if (hintPos) {
      return {
        x: hintPos.x,
        y: hintPos.y,
        w: 64,
        h: 36,
        label: target || '',
      };
    }

    if (target && this.apiKey) {
      try {
        const found = await findTargetOnScreen(target, this.apiKey);
        if (found) {
          return {
            x: found.x,
            y: found.y,
            w: Math.max(36, found.width || 64),
            h: Math.max(24, found.height || 30),
            label: found.label || target,
          };
        }
      } catch (_) {}
    }

    return null;
  }

  private async executeLiveTool(name: string, args: Record<string, any>): Promise<any> {
    const api = (window as any).kiboAPI;

    if (name === 'remember_fact') {
      const fact = typeof args.fact === 'string' ? args.fact.trim() : '';
      const newName = typeof args.userName === 'string' ? args.userName.trim() : '';
      if (!fact && !newName) {
        return { ok: false, error: 'Missing fact or userName to remember.' };
      }
      savePersistentUserMemory({
        fact: fact || undefined,
        userName: newName || undefined,
      });
      if (newName) this.userName = newName;
      this.setActionToast('Saved to memory', 2400);
      return { ok: true, savedFact: fact || undefined, savedName: newName || undefined };
    }

    if (name === 'forget_fact') {
      const keyword = String(args.keyword || '').trim();
      if (!keyword) return { ok: false, error: 'Missing keyword to forget.' };
      const res = forgetPersistentUserMemory(keyword);
      this.setActionToast(
        res.removed > 0 ? `Forgot ${res.removed} item${res.removed === 1 ? '' : 's'}` : 'Nothing matched in memory',
        2400
      );
      return { ok: true, removed: res.removed, remaining: res.remaining };
    }

    if (name === 'deep_think') {
      const task = String(args.task || '').trim();
      if (!task) return { ok: false, error: 'Missing task for deep_think.' };
      const includeScreen = args.includeScreen !== false;
      const creativity: 'precise' | 'balanced' | 'creative' =
        args.creativity === 'creative' || args.creativity === 'precise' ? args.creativity : 'balanced';

      this.setActionToast('Thinking deeply...', 8000);
      let screenshotDataUrl: string | undefined;
      let screenText: string | undefined;
      if (includeScreen) {
        try {
          const [shot, gt] = await Promise.all([
            api?.captureScreen?.().catch(() => null),
            this.readGroundTruthScreenContext().catch(() => ''),
          ]);
          if (shot?.success && typeof shot.image === 'string') {
            screenshotDataUrl = shot.image;
          }
          if (gt) screenText = gt;
        } catch (_) {}
      }

      const res = await askDeepThinkBrain({
        apiKey: this.apiKey,
        task,
        screenshotDataUrl,
        screenText,
        creativity,
      });

      if (res.ok && res.answer) {
        this.setActionToast('', 0);
        return {
          ok: true,
          answer: res.answer,
          modelUsed: res.modelUsed,
          instruction: 'Use this sharp answer directly (say it concisely or type it if the user asked you to type).',
        };
      }
      this.setActionToast('', 0);
      return {
        ok: false,
        error: res.error || 'Deep think brain unavailable',
        instruction: 'Fallback to your own best non-obvious answer.',
      };
    }

    if (name === 'set_watch_mode') {
      const enabled = args.enabled === true;
      const goal = typeof args.goal === 'string' ? args.goal.trim() : '';
      this.setWatchMode(enabled, goal || undefined);
      return {
        ok: true,
        watchMode: enabled,
        goal: enabled ? goal || this.state.watchGoal : '',
      };
    }

    if (name === 'customize_kibo') {
      const cur = this.state.uiConfig;
      const patch: Partial<LiveUiConfig> = {};
      const preset = String(args.sizePreset || '').toLowerCase();
      if (preset === 'larger') {
        patch.widthPx = Math.min(1600, Math.round(cur.widthPx * 1.35 + 40));
        patch.fontSizePx = Math.min(96, Math.round((cur.fontSizePx * 1.25 + 2) * 2) / 2);
      } else if (preset === 'smaller') {
        patch.widthPx = Math.max(160, Math.round(cur.widthPx * 0.78));
        patch.fontSizePx = Math.max(10, Math.round((cur.fontSizePx * 0.85) * 2) / 2);
      } else if (preset === 'compact') {
        patch.widthPx = 280;
        patch.fontSizePx = 12;
      } else if (preset === 'medium') {
        patch.widthPx = 400;
        patch.fontSizePx = 13.5;
      } else if (preset === 'large') {
        patch.widthPx = 580;
        patch.fontSizePx = 18;
      } else if (preset === 'xlarge') {
        patch.widthPx = 820;
        patch.fontSizePx = 26;
      } else if (preset === 'huge') {
        patch.widthPx = 1120;
        patch.fontSizePx = 40;
      } else if (preset === 'reset') {
        Object.assign(patch, DEFAULT_LIVE_UI_CONFIG);
      }
      if (typeof args.widthPx === 'number') patch.widthPx = args.widthPx;
      if (typeof args.fontSizePx === 'number') patch.fontSizePx = args.fontSizePx;
      if (typeof args.durationSec === 'number') patch.durationSec = args.durationSec;
      if (typeof args.position === 'string') {
        const p = args.position as LiveBoxPosition;
        if (VALID_POSITIONS.includes(p)) {
          patch.position = p;
        }
      }
      const updated = this.updateUiConfig(patch);

      // If user asked to make it larger/smaller/huge while a pinned screen box exists, scale the latest box too!
      if (
        this.state.boxes.length > 0 &&
        (preset === 'larger' || preset === 'smaller' || preset === 'huge' || preset === 'xlarge' || typeof args.fontSizePx === 'number' || typeof args.widthPx === 'number')
      ) {
        const idx = this.state.boxes.length - 1;
        const latest = this.state.boxes[idx];
        const curFont = latest.fontSizePx || updated.fontSizePx;
        const curW = latest.boxWidthPx || updated.widthPx;
        const nextFont =
          typeof args.fontSizePx === 'number'
            ? Math.max(10, Math.min(220, args.fontSizePx))
            : preset === 'huge'
            ? Math.max(curFont, 84)
            : preset === 'xlarge'
            ? Math.max(curFont, 54)
            : preset === 'larger'
            ? Math.min(220, Math.round(curFont * 1.45 + 6))
            : preset === 'smaller'
            ? Math.max(10, Math.round(curFont * 0.72))
            : curFont;
        const nextW =
          typeof args.widthPx === 'number'
            ? Math.max(120, Math.min(1600, args.widthPx))
            : preset === 'huge'
            ? Math.max(curW, 920)
            : preset === 'xlarge'
            ? Math.max(curW, 680)
            : preset === 'larger'
            ? Math.min(1600, Math.round(curW * 1.4 + 80))
            : preset === 'smaller'
            ? Math.max(140, Math.round(curW * 0.75))
            : curW;
        const nextBoxes = [...this.state.boxes];
        nextBoxes[idx] = { ...latest, fontSizePx: nextFont, boxWidthPx: nextW };
        this.emit({ boxes: nextBoxes });
      }

      if (args.mode === 'copilot' || args.mode === 'guide') {
        this.setMode(args.mode);
      }
      if (args.notchStyle === 'classic' || args.notchStyle === 'floating' || typeof args.glassEnabled === 'boolean') {
        this.onCustomizeApp?.({
          notchStyle: args.notchStyle === 'classic' || args.notchStyle === 'floating' ? args.notchStyle : undefined,
          glassEnabled: typeof args.glassEnabled === 'boolean' ? args.glassEnabled : undefined,
        });
      }
      this.setActionToast(`Updated UI (${updated.widthPx}px, ${updated.position})`, 2600);
      return { ok: true, uiConfig: updated };
    }

    if (name === 'clear_screen_notes') {
      this.clearBoxes();
      return { ok: true };
    }

    if (name === 'pin_screen_note') {
      const sw = this.lastScreenSize.w || window.screen.width || 1920;
      const sh = this.lastScreenSize.h || window.screen.height || 1080;
      const updateLatest = args.updateLatest === true;
      const boxWidthPx =
        typeof args.widthPx === 'number' && Number.isFinite(args.widthPx)
          ? Math.max(120, Math.min(sw - 24, Math.round(args.widthPx)))
          : undefined;
      const boxHeightPx =
        typeof args.heightPx === 'number' && Number.isFinite(args.heightPx)
          ? Math.max(40, Math.min(sh - 80, Math.round(args.heightPx)))
          : undefined;
      const fontSizePx =
        typeof args.fontSizePx === 'number' && Number.isFinite(args.fontSizePx)
          ? Math.max(10, Math.min(220, Math.round(args.fontSizePx)))
          : undefined;
      const textAlign =
        args.textAlign === 'center' || args.textAlign === 'right' || args.textAlign === 'left'
          ? args.textAlign
          : undefined;
      const borderless = typeof args.borderless === 'boolean' ? args.borderless : undefined;

      // Update/resize/move the existing pinned box cleanly when requested
      if (updateLatest && this.state.boxes.length > 0) {
        const idx = this.state.boxes.length - 1;
        const prev = this.state.boxes[idx];
        const nextX =
          typeof args.xNorm === 'number' && Number.isFinite(args.xNorm)
            ? Math.round((Math.max(0, Math.min(1000, args.xNorm)) / 1000) * sw)
            : prev.x;
        const nextY =
          typeof args.yNorm === 'number' && Number.isFinite(args.yNorm)
            ? Math.round((Math.max(0, Math.min(1000, args.yNorm)) / 1000) * sh)
            : prev.y;
        const nextBoxes = [...this.state.boxes];
        nextBoxes[idx] = {
          ...prev,
          x: nextX,
          y: nextY,
          text: typeof args.text === 'string' && args.text.trim() ? args.text.trim() : prev.text,
          title: typeof args.title === 'string' ? args.title.trim() || undefined : prev.title,
          boxWidthPx: boxWidthPx ?? prev.boxWidthPx,
          boxHeightPx: boxHeightPx ?? prev.boxHeightPx,
          fontSizePx: fontSizePx ?? prev.fontSizePx,
          textAlign: textAlign ?? prev.textAlign,
          borderless: borderless ?? prev.borderless,
        };
        this.emit({ boxes: nextBoxes });
        this.setActionToast('Updated screen box', 2200);
        return { ok: true, updated: true };
      }

      const text = String(args.text || '').trim();
      if (!text) return { ok: false, error: 'Missing text' };
      const title = args.title ? String(args.title).trim() : undefined;
      const target = args.target ? String(args.target).trim() : '';
      const keepExisting = args.keepExisting === true;

      if (target) {
        const box = await this.resolveTargetBox(target, args.xNorm, args.yNorm);
        if (box) {
          this.pushBox(
            {
              x: box.x,
              y: box.y,
              width: box.w,
              height: box.h,
              boxWidthPx,
              boxHeightPx,
              fontSizePx,
              textAlign,
              borderless,
              title: title || box.label,
              text,
              kind: 'pin',
              hasRect: true,
            },
            keepExisting
          );
          this.setActionToast(`Pinned: ${title || box.label}`, 2600);
          return { ok: true, pinnedTo: box.label };
        }
      }

      if (
        typeof args.xNorm === 'number' &&
        typeof args.yNorm === 'number' &&
        Number.isFinite(args.xNorm) &&
        Number.isFinite(args.yNorm)
      ) {
        this.pushBox(
          {
            x: Math.round((Math.max(0, Math.min(1000, args.xNorm)) / 1000) * sw),
            y: Math.round((Math.max(0, Math.min(1000, args.yNorm)) / 1000) * sh),
            boxWidthPx,
            boxHeightPx,
            fontSizePx,
            textAlign,
            borderless,
            title,
            text,
            kind: 'note',
            hasRect: false,
          },
          keepExisting
        );
        this.setActionToast('Placed on screen', 2200);
        return { ok: true };
      }

      const existingCount = keepExisting ? this.state.boxes.filter((b) => b.kind === 'note').length : 0;
      this.pushBox(
        {
          x: Math.round(sw * 0.72),
          y: 96 + existingCount * 88,
          boxWidthPx,
          boxHeightPx,
          fontSizePx,
          textAlign,
          borderless,
          title,
          text,
          kind: 'note',
          hasRect: false,
        },
        keepExisting
      );
      this.setActionToast('Placed on screen', 2200);
      return { ok: true };
    }

    if (name === 'open_app_or_url') {
      const target = String(args.target || '').trim();
      if (!target) return { ok: false, error: 'Missing target' };
      // Clear any stale temporary "Click here" pins when launching/focusing an app
      if (this.state.boxes.some((b) => b.kind === 'pin' && b.text === 'Click here')) {
        this.emit({ boxes: this.state.boxes.filter((b) => !(b.kind === 'pin' && b.text === 'Click here')) });
      }
      const res = /^https?:\/\//i.test(target)
        ? await api?.openUrl?.(target)
        : await api?.openApp?.(target);
      if (res?.success) {
        const label = res.app || target;
        this.setActionToast(res.focused ? `Brought ${label} to front` : `Opened ${label}`, 2800);
        // Send a second fresh screen snapshot ~1s later so Gemini sees newly launched apps finish rendering
        setTimeout(() => {
          this.captureAndSendFrameNow();
        }, 1050);
        return { ok: true, success: true, opened: label, focusedExisting: Boolean(res.focused) };
      }
      const errMsg = res?.error || `Could not open "${target}".`;
      this.setActionToast(`Could not open ${target}`, 3000);
      return {
        ok: false,
        success: false,
        error: errMsg,
        instruction: 'Do NOT claim it opened or is already open. Tell the user briefly why opening failed.',
      };
    }

    if (name === 'switch_window') {
      const appName = String(args.appName || '').trim();
      if (!appName) return { ok: false, error: 'Missing appName' };
      const res = await api?.switchWindow?.(appName);
      if (res?.success) {
        this.setActionToast(`Switched to ${res.focused || appName}`, 2800);
        return { ok: true, success: true, focused: res.focused || appName };
      }
      const errMsg = res?.error || `Could not find open window "${appName}".`;
      this.setActionToast(`Could not switch to ${appName}`, 2600);
      return {
        ok: false,
        success: false,
        error: errMsg,
        instruction: 'Do NOT claim you switched to it. Tell the user it is not currently open.',
      };
    }

    if (name === 'manage_window') {
      const action = String(args.action || 'minimize').trim().toLowerCase();
      const appName = String(args.appName || 'active').trim();
      const res = await api?.manageWindow?.(appName, action);
      if (res?.success) {
        const verb =
          action === 'minimize_all'
            ? 'Minimized'
            : action === 'minimize'
            ? 'Minimized'
            : action === 'maximize'
            ? 'Maximized'
            : 'Restored';
        const label = res.window || appName;
        this.setActionToast(`${verb} ${label}`, 2600);
        return { ok: true, success: true, verified: true, action, window: label };
      }
      const errMsg = res?.error || `Could not ${action} "${appName}".`;
      this.setActionToast(`Could not ${action} ${appName}`, 3000);
      return {
        ok: false,
        success: false,
        verified: false,
        error: errMsg,
        instruction: `Do NOT claim you ${action}d it. Tell the user briefly why it failed.`,
      };
    }

    if (name === 'control_media') {
      const act = String(args.action || 'playpause');
      if (act === 'set_volume' && typeof args.volume === 'number') {
        await api?.setVolume?.(Math.max(0, Math.min(100, Math.round(args.volume))));
        this.setActionToast(`Volume ${Math.round(args.volume)}%`, 2200);
        return { ok: true };
      }
      await api?.mediaControl?.(act);
      this.setActionToast(`Media: ${act}`, 2200);
      return { ok: true };
    }

    if (name === 'send_discord_or_slack') {
      const res = await api?.composioSendMessage?.({
        platform: String(args.platform || 'discord'),
        target: String(args.channelOrUser || ''),
        serverName: args.serverName ? String(args.serverName) : undefined,
        message: String(args.message || ''),
        customKey: localStorage.getItem('kibo_composio_key') || undefined,
      });
      if (res?.success) {
        this.setActionToast(`Sent to ${res.target || args.channelOrUser}`, 3200);
      }
      return res || { ok: false, error: 'Messaging bridge unavailable' };
    }

    if (name === 'send_email') {
      const res = await api?.composioSendEmail?.({
        recipient: String(args.recipient || ''),
        subject: String(args.subject || ''),
        body: String(args.body || ''),
        mode: args.mode === 'draft' ? 'draft' : 'send',
        customKey: localStorage.getItem('kibo_composio_key') || undefined,
      });
      if (res?.success) {
        this.setActionToast(`${args.mode === 'draft' ? 'Drafted' : 'Sent'} email`, 3200);
      }
      return res || { ok: false, error: 'Gmail bridge unavailable' };
    }

    // Co-Pilot PC Control Actions
    if (this.state.mode !== 'copilot' || this.controlAborted) {
      if (name === 'click_on_screen' && args.target) {
        const box = await this.resolveTargetBox(String(args.target), args.xNorm, args.yNorm);
        if (box) {
          this.pushBox(
            {
              x: box.x,
              y: box.y,
              width: box.w,
              height: box.h,
              title: box.label,
              text: 'Click here',
              kind: 'pin',
              hasRect: true,
            },
            false,
            5500
          );
        }
      }
      return { ok: false, aborted: true, reason: 'guide_only_mode' };
    }

    if (name === 'close_app') {
      const appName = String(args.appName || 'active').trim();
      const res = await api?.closeApp?.(appName);
      if (res?.success) {
        this.setActionToast(`Closed ${res.closed || appName}`, 2800);
        return { ok: true, success: true, verifiedClosed: true, closed: res.closed || appName };
      }
      const errMsg = res?.error || `Could not close "${appName}".`;
      this.setActionToast(`Could not close ${appName}`, 3000);
      return {
        ok: false,
        success: false,
        verifiedClosed: false,
        error: errMsg,
        instruction: 'Do NOT claim it closed. Tell the user briefly why closing failed.',
      };
    }

    if (name === 'click_on_screen') {
      const target = String(args.target || '').trim();
      const action =
        args.action === 'double_click' || args.action === 'right_click' ? args.action : 'click';
      const box = await this.resolveTargetBox(target, args.xNorm, args.yNorm);
      if (!box) return { ok: false, error: `Could not find "${target}" on screen.` };
      this.pushBox(
        {
          x: box.x,
          y: box.y,
          width: box.w,
          height: box.h,
          text: '',
          kind: 'action',
          hasRect: true,
        },
        true,
        750
      );
      const res = await api?.executeUIAction?.({
        action,
        x: box.x,
        y: box.y,
        respectMouseOverride: true,
      });
      if (res?.aborted) {
        this.abortControl('mouse_override');
        return res;
      }
      this.setActionToast(`Clicked ${box.label}`, 2200);
      return { ok: true, clicked: box.label };
    }

    if (name === 'type_on_screen') {
      const text = String(args.text || '');
      let x: number | undefined;
      let y: number | undefined;
      if (args.target || typeof args.xNorm === 'number') {
        const box = await this.resolveTargetBox(String(args.target || ''), args.xNorm, args.yNorm, true);
        if (box) {
          x = box.x;
          y = box.y;
          this.pushBox(
            { x: box.x, y: box.y, width: box.w, height: box.h, text: '', kind: 'action', hasRect: true },
            true,
            750
          );
        }
      }
      // Only run Ctrl+A + Backspace when we actually clicked/focused a target input box (never blindly on a webpage!)
      const clearFirst = x !== undefined && args.clearFirst !== false;
      const res = await api?.executeUIAction?.({
        action: x !== undefined ? 'type' : 'type_direct',
        x,
        y,
        text,
        pressEnter: Boolean(args.pressEnter),
        clearFirst,
        respectMouseOverride: true,
      });
      if (res?.aborted) {
        this.abortControl('mouse_override');
        return res;
      }
      this.setActionToast(`Typed "${text.slice(0, 22)}"`, 2200);
      return { ok: true, clearedFirst: clearFirst };
    }

    if (name === 'scroll_screen') {
      const dir = args.direction === 'up' ? 1 : -1;
      const amt = Math.max(1, Math.min(10, Math.round(Number(args.amount) || 4)));
      const res = await api?.executeUIAction?.({
        action: 'scroll',
        delta: dir * amt,
        respectMouseOverride: true,
      });
      if (res?.aborted) {
        this.abortControl('mouse_override');
        return res;
      }
      this.setActionToast(`Scrolled ${dir > 0 ? 'up' : 'down'}`, 1800);
      return { ok: true };
    }

    if (name === 'drag_mouse') {
      const sw = this.lastScreenSize.w || window.screen.width || 1920;
      const sh = this.lastScreenSize.h || window.screen.height || 1080;
      const fx = Math.round((Math.max(0, Math.min(1000, Number(args.fromXNorm) || 0)) / 1000) * sw);
      const fy = Math.round((Math.max(0, Math.min(1000, Number(args.fromYNorm) || 0)) / 1000) * sh);
      const tx = Math.round((Math.max(0, Math.min(1000, Number(args.toXNorm) || 0)) / 1000) * sw);
      const ty = Math.round((Math.max(0, Math.min(1000, Number(args.toYNorm) || 0)) / 1000) * sh);
      const res = await api?.drawScreenStrokes?.([[[fx, fy], [tx, ty]]]);
      if (res?.aborted) {
        this.abortControl('mouse_override');
        return res;
      }
      this.setActionToast('Dragged mouse', 1800);
      return res || { ok: true };
    }

    if (name === 'draw_strokes') {
      const sw = this.lastScreenSize.w || window.screen.width || 1920;
      const sh = this.lastScreenSize.h || window.screen.height || 1080;
      const toPxX = (nx: number) => Math.round((Math.max(5, Math.min(995, nx)) / 1000) * sw);
      const toPxY = (ny: number) => Math.round((Math.max(5, Math.min(995, ny)) / 1000) * sh);

      const circlePts = (
        cxPx: number,
        cyPx: number,
        rxPx: number,
        ryPx: number,
        startDeg = 0,
        endDeg = 360,
        steps = 30
      ): Array<[number, number]> => {
        const pts: Array<[number, number]> = [];
        for (let i = 0; i <= steps; i++) {
          const rad = ((startDeg + ((endDeg - startDeg) * i) / steps) * Math.PI) / 180;
          pts.push([Math.round(cxPx + Math.cos(rad) * rxPx), Math.round(cyPx + Math.sin(rad) * ryPx)]);
        }
        return pts;
      };

      const buildPresetStrokes = (
        presetKey: string,
        cxNorm: number,
        cyNorm: number,
        sizeNorm: number
      ): Array<Array<[number, number]>> => {
        const cx = toPxX(cxNorm);
        const cy = toPxY(cyNorm);
        // Uniform unit radius in pixels (scaled off screen height so shapes stay proportional!)
        const u = Math.max(40, Math.round((Math.max(55, Math.min(280, sizeNorm)) / 1000) * sh));
        const p = (dx: number, dy: number): [number, number] => [
          Math.round(cx + dx * u),
          Math.round(cy + dy * u),
        ];

        switch (presetKey) {
          case 'house':
            return [
              // Main house body rectangle
              [p(-0.95, -0.05), p(0.95, -0.05), p(0.95, 0.95), p(-0.95, 0.95), p(-0.95, -0.05)],
              // Overhanging pitched roof
              [p(-1.15, -0.02), p(0, -1.0), p(1.15, -0.02)],
              // Chimney on right slope
              [p(0.45, -0.62), p(0.45, -0.96), p(0.72, -0.96), p(0.72, -0.39)],
              // Front door
              [p(-0.22, 0.95), p(-0.22, 0.32), p(0.22, 0.32), p(0.22, 0.95)],
              // Doorknob
              circlePts(p(0.12, 0.65)[0], p(0.12, 0.65)[1], Math.max(3, u * 0.035), Math.max(3, u * 0.035), 0, 360, 12),
              // Left window + crossbars
              [p(-0.76, 0.16), p(-0.36, 0.16), p(-0.36, 0.56), p(-0.76, 0.56), p(-0.76, 0.16)],
              [p(-0.56, 0.16), p(-0.56, 0.56)],
              [p(-0.76, 0.36), p(-0.36, 0.36)],
              // Right window + crossbars
              [p(0.36, 0.16), p(0.76, 0.16), p(0.76, 0.56), p(0.36, 0.56), p(0.36, 0.16)],
              [p(0.56, 0.16), p(0.56, 0.56)],
              [p(0.36, 0.36), p(0.76, 0.36)],
              // Ground line
              [p(-1.45, 0.95), p(1.45, 0.95)],
            ];
          case 'smiley':
            return [
              circlePts(cx, cy, u, u, 0, 360, 36),
              circlePts(p(-0.34, -0.25)[0], p(-0.34, -0.25)[1], u * 0.1, u * 0.1, 0, 360, 14),
              circlePts(p(0.34, -0.25)[0], p(0.34, -0.25)[1], u * 0.1, u * 0.1, 0, 360, 14),
              circlePts(cx, cy + u * 0.05, u * 0.55, u * 0.48, 22, 158, 22),
            ];
          case 'cat':
            return [
              circlePts(cx, cy + u * 0.08, u * 0.85, u * 0.78, 0, 360, 36),
              // Left & right ears
              [p(-0.72, -0.35), p(-0.82, -1.0), p(-0.22, -0.64)],
              [p(0.72, -0.35), p(0.82, -1.0), p(0.22, -0.64)],
              // Eyes
              circlePts(p(-0.32, -0.06)[0], p(-0.32, -0.06)[1], u * 0.09, u * 0.11, 0, 360, 14),
              circlePts(p(0.32, -0.06)[0], p(0.32, -0.06)[1], u * 0.09, u * 0.11, 0, 360, 14),
              // Nose triangle
              [p(-0.1, 0.16), p(0.1, 0.16), p(0, 0.28), p(-0.1, 0.16)],
              // Mouth "w"
              [p(-0.22, 0.36), p(-0.1, 0.44), p(0, 0.28), p(0.1, 0.44), p(0.22, 0.36)],
              // Whiskers
              [p(-0.52, 0.18), p(-1.18, 0.08)],
              [p(-0.54, 0.28), p(-1.2, 0.28)],
              [p(-0.52, 0.38), p(-1.15, 0.48)],
              [p(0.52, 0.18), p(1.18, 0.08)],
              [p(0.54, 0.28), p(1.2, 0.28)],
              [p(0.52, 0.38), p(1.15, 0.48)],
            ];
          case 'car':
            return [
              // Lower body
              [p(-1.35, 0.32), p(-1.35, -0.1), p(-0.78, -0.16), p(-0.46, -0.68), p(0.48, -0.68), p(0.82, -0.16), p(1.38, -0.06), p(1.38, 0.32), p(-1.35, 0.32)],
              // Windows
              [p(-0.65, -0.18), p(-0.39, -0.57), p(0.0, -0.57), p(0.0, -0.18), p(-0.65, -0.18)],
              [p(0.08, -0.18), p(0.08, -0.57), p(0.42, -0.57), p(0.68, -0.18), p(0.08, -0.18)],
              // Wheels + hubcaps
              circlePts(p(-0.78, 0.38)[0], p(-0.78, 0.38)[1], u * 0.3, u * 0.3, 0, 360, 24),
              circlePts(p(-0.78, 0.38)[0], p(-0.78, 0.38)[1], u * 0.12, u * 0.12, 0, 360, 14),
              circlePts(p(0.78, 0.38)[0], p(0.78, 0.38)[1], u * 0.3, u * 0.3, 0, 360, 24),
              circlePts(p(0.78, 0.38)[0], p(0.78, 0.38)[1], u * 0.12, u * 0.12, 0, 360, 14),
              // Road line
              [p(-1.6, 0.68), p(1.6, 0.68)],
            ];
          case 'tree':
            return [
              // Trunk
              [p(-0.22, 0.98), p(-0.18, 0.12), p(0.18, 0.12), p(0.22, 0.98), p(-0.22, 0.98)],
              // Canopy clouds
              circlePts(p(0, -0.45)[0], p(0, -0.45)[1], u * 0.56, u * 0.52, 0, 360, 26),
              circlePts(p(-0.46, -0.12)[0], p(-0.46, -0.12)[1], u * 0.44, u * 0.42, 0, 360, 22),
              circlePts(p(0.46, -0.12)[0], p(0.46, -0.12)[1], u * 0.44, u * 0.42, 0, 360, 22),
              [p(-0.9, 0.98), p(0.9, 0.98)],
            ];
          case 'sun': {
            const out: Array<Array<[number, number]>> = [circlePts(cx, cy, u * 0.52, u * 0.52, 0, 360, 32)];
            for (let i = 0; i < 10; i++) {
              const rad = (i * 36 * Math.PI) / 180;
              out.push([
                [Math.round(cx + Math.cos(rad) * u * 0.68), Math.round(cy + Math.sin(rad) * u * 0.68)],
                [Math.round(cx + Math.cos(rad) * u * 1.05), Math.round(cy + Math.sin(rad) * u * 1.05)],
              ]);
            }
            return out;
          }
          case 'flower': {
            const out: Array<Array<[number, number]>> = [
              // Stem + leaves
              [p(0, 0.05), p(0, 1.05)],
              [p(0, 0.68), p(-0.4, 0.48), p(-0.12, 0.72)],
              [p(0, 0.56), p(0.4, 0.36), p(0.12, 0.6)],
              // Center
              circlePts(p(0, -0.25)[0], p(0, -0.25)[1], u * 0.22, u * 0.22, 0, 360, 20),
            ];
            for (let i = 0; i < 6; i++) {
              const rad = (i * 60 * Math.PI) / 180;
              const px = p(0, -0.25)[0] + Math.cos(rad) * u * 0.44;
              const py = p(0, -0.25)[1] + Math.sin(rad) * u * 0.44;
              out.push(circlePts(px, py, u * 0.24, u * 0.24, 0, 360, 18));
            }
            return out;
          }
          case 'stickman':
            return [
              circlePts(p(0, -0.68)[0], p(0, -0.68)[1], u * 0.26, u * 0.26, 0, 360, 24),
              [p(0, -0.42), p(0, 0.32)],
              [p(-0.55, -0.05), p(0, -0.22), p(0.55, -0.05)],
              [p(-0.44, 0.96), p(0, 0.32), p(0.44, 0.96)],
            ];
          case 'rocket':
            return [
              // Fuselage + nose cone
              [p(-0.34, 0.48), p(-0.34, -0.38), p(0, -1.02), p(0.34, -0.38), p(0.34, 0.48), p(-0.34, 0.48)],
              // Nose divider
              [p(-0.34, -0.38), p(0.34, -0.38)],
              // Porthole window
              circlePts(p(0, -0.06)[0], p(0, -0.06)[1], u * 0.16, u * 0.16, 0, 360, 20),
              // Left & right fins
              [p(-0.34, 0.12), p(-0.74, 0.62), p(-0.34, 0.48)],
              [p(0.34, 0.12), p(0.74, 0.62), p(0.34, 0.48)],
              // Exhaust flame
              [p(-0.2, 0.48), p(0, 1.02), p(0.2, 0.48)],
            ];
          case 'crown':
            return [
              [p(-0.95, 0.55), p(-1.05, -0.45), p(-0.45, 0.05), p(0, -0.68), p(0.45, 0.05), p(1.05, -0.45), p(0.95, 0.55), p(-0.95, 0.55)],
              [p(-0.95, 0.32), p(0.95, 0.32)],
            ];
          case 'mountain':
            return [
              [p(-1.45, 0.72), p(-0.42, -0.78), p(0.35, 0.72)],
              [p(-0.08, 0.08), p(0.55, -0.62), p(1.45, 0.72)],
              [p(-1.45, 0.72), p(1.45, 0.72)],
              // Snow caps
              [p(-0.66, -0.42), p(-0.5, -0.3), p(-0.38, -0.42), p(-0.22, -0.3)],
              circlePts(p(0.98, -0.72)[0], p(0.98, -0.72)[1], u * 0.22, u * 0.22, 0, 360, 20),
            ];
          case 'fish':
            return [
              circlePts(cx - u * 0.1, cy, u * 0.85, u * 0.46, 0, 360, 32),
              [p(0.74, 0), p(1.25, -0.44), p(1.25, 0.44), p(0.74, 0)],
              circlePts(p(-0.55, -0.1)[0], p(-0.55, -0.1)[1], u * 0.08, u * 0.08, 0, 360, 14),
              [p(-0.25, -0.44), p(0.05, -0.78), p(0.25, -0.42)],
            ];
          case 'robot':
            return [
              // Head + antenna
              [p(-0.56, -0.78), p(0.56, -0.78), p(0.56, -0.12), p(-0.56, -0.12), p(-0.56, -0.78)],
              [p(0, -0.78), p(0, -1.04)],
              circlePts(p(0, -1.08)[0], p(0, -1.08)[1], u * 0.07, u * 0.07, 0, 360, 12),
              // Eyes & mouth
              circlePts(p(-0.24, -0.48)[0], p(-0.24, -0.48)[1], u * 0.09, u * 0.09, 0, 360, 14),
              circlePts(p(0.24, -0.48)[0], p(0.24, -0.48)[1], u * 0.09, u * 0.09, 0, 360, 14),
              [p(-0.28, -0.26), p(0.28, -0.26)],
              // Torso + chest panel
              [p(-0.68, -0.02), p(0.68, -0.02), p(0.68, 0.72), p(-0.68, 0.72), p(-0.68, -0.02)],
              [p(-0.34, 0.16), p(0.34, 0.16), p(0.34, 0.48), p(-0.34, 0.48), p(-0.34, 0.16)],
              // Arms & legs
              [p(-0.68, 0.14), p(-1.05, 0.44)],
              [p(0.68, 0.14), p(1.05, 0.44)],
              [p(-0.3, 0.72), p(-0.3, 1.06)],
              [p(0.3, 0.72), p(0.3, 1.06)],
            ];
          case 'star': {
            const pts: Array<[number, number]> = [];
            for (let i = 0; i <= 10; i++) {
              const rad = ((-90 + i * 36) * Math.PI) / 180;
              const rr = i % 2 === 0 ? u : u * 0.42;
              pts.push([Math.round(cx + Math.cos(rad) * rr), Math.round(cy + Math.sin(rad) * rr)]);
            }
            return [pts];
          }
          case 'heart': {
            const sc = u / 15;
            const pts: Array<[number, number]> = [];
            for (let i = 0; i <= 36; i++) {
              const t = (i / 36) * Math.PI * 2;
              const hx = 16 * Math.pow(Math.sin(t), 3);
              const hy = -(13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t));
              pts.push([Math.round(cx + hx * sc), Math.round(cy + hy * sc)]);
            }
            return [pts];
          }
          default:
            return [];
        }
      };

      const detectPresetFromText = (text: string): string => {
        const low = text.toLowerCase();
        const keys = [
          'house', 'home', 'smiley', 'smile', 'happy face', 'cat', 'kitty', 'car', 'truck',
          'tree', 'sun', 'flower', 'stickman', 'stick figure', 'person', 'rocket', 'spaceship',
          'heart', 'star', 'crown', 'mountain', 'mountains', 'fish', 'robot',
        ];
        for (const k of keys) {
          if (new RegExp(`\\b${k}\\b`, 'i').test(low)) {
            if (k === 'home') return 'house';
            if (k === 'smile' || k === 'happy face') return 'smiley';
            if (k === 'kitty') return 'cat';
            if (k === 'truck') return 'car';
            if (k === 'stick figure' || k === 'person') return 'stickman';
            if (k === 'spaceship') return 'rocket';
            if (k === 'mountains') return 'mountain';
            return k;
          }
        }
        return '';
      };

      const desc = String(args.description || args.preset || 'drawing').trim();
      const explicitPreset = String(args.preset || '').trim().toLowerCase();
      const cxDefault = typeof args.cx === 'number' && Number.isFinite(args.cx) ? args.cx : 500;
      const cyDefault = typeof args.cy === 'number' && Number.isFinite(args.cy) ? args.cy : 565;
      const sizeDefault = typeof args.size === 'number' && Number.isFinite(args.size) ? args.size : 155;

      let compiled: Array<Array<[number, number]>> = [];

      if (explicitPreset) {
        compiled = buildPresetStrokes(explicitPreset, cxDefault, cyDefault, sizeDefault);
      }

      if (compiled.length === 0) {
        const rawStrokes = Array.isArray(args.strokes) ? args.strokes : [];
        for (const st of rawStrokes.slice(0, 24)) {
          if (!st || typeof st !== 'object') continue;

          // 1. ALWAYS honor explicit `points` FIRST (even if Gemini tagged shape: "line" or "polygon"!)
          if (Array.isArray(st.points) && st.points.length >= 2) {
            const pts: Array<[number, number]> = [];
            for (const p of st.points) {
              if (Array.isArray(p) && p.length >= 2 && Number.isFinite(Number(p[0])) && Number.isFinite(Number(p[1]))) {
                pts.push([toPxX(Number(p[0])), toPxY(Number(p[1]))]);
              } else if (p && typeof p === 'object' && Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y))) {
                pts.push([toPxX(Number(p.x)), toPxY(Number(p.y))]);
              }
            }
            if (pts.length >= 2) {
              if (String(st.shape || '').toLowerCase() === 'polygon') {
                pts.push(pts[0]);
              }
              compiled.push(pts);
              continue;
            }
          }

          const shape = String(st.shape || '').toLowerCase();
          if (shape === 'circle' || shape === 'arc' || shape === 'ellipse' || shape === 'oval') {
            if (typeof st.cx !== 'number' && typeof st.cy !== 'number' && typeof st.r !== 'number') continue;
            const cx = toPxX(Number(st.cx ?? cxDefault));
            const cy = toPxY(Number(st.cy ?? cyDefault));
            const rxPx = Math.max(8, Math.round((Math.max(8, Math.min(400, Number(st.rx ?? st.r ?? 80))) / 1000) * (st.rx ? sw : sh)));
            const ryPx = Math.max(8, Math.round((Math.max(8, Math.min(400, Number(st.ry ?? st.r ?? 80))) / 1000) * sh));
            const startDeg = shape === 'arc' ? Number(st.startDeg ?? 20) : 0;
            const endDeg = shape === 'arc' ? Number(st.endDeg ?? 160) : 360;
            compiled.push(circlePts(cx, cy, rxPx, ryPx, startDeg, endDeg, shape === 'arc' ? 20 : 32));
          } else if (shape === 'rect' || shape === 'rectangle' || shape === 'square' || shape === 'box') {
            let x1v = typeof st.x1 === 'number' ? st.x1 : typeof st.x === 'number' ? st.x : NaN;
            let y1v = typeof st.y1 === 'number' ? st.y1 : typeof st.y === 'number' ? st.y : NaN;
            let x2v =
              typeof st.x2 === 'number'
                ? st.x2
                : Number.isFinite(x1v) && typeof (st.width ?? st.w) === 'number'
                ? x1v + Number(st.width ?? st.w)
                : NaN;
            let y2v =
              typeof st.y2 === 'number'
                ? st.y2
                : Number.isFinite(y1v) && typeof (st.height ?? st.h) === 'number'
                ? y1v + Number(st.height ?? st.h)
                : NaN;
            if (!Number.isFinite(x1v) || !Number.isFinite(y1v) || !Number.isFinite(x2v) || !Number.isFinite(y2v)) continue;
            const x1 = toPxX(x1v);
            const y1 = toPxY(y1v);
            const x2 = toPxX(x2v);
            const y2 = toPxY(y2v);
            compiled.push([[x1, y1], [x2, y1], [x2, y2], [x1, y2], [x1, y1]]);
          } else if (shape === 'triangle') {
            if (typeof st.cx !== 'number' && typeof st.cy !== 'number' && typeof st.r !== 'number') continue;
            const cx = toPxX(Number(st.cx ?? cxDefault));
            const cy = toPxY(Number(st.cy ?? cyDefault));
            const radPx = Math.max(12, Math.round((Math.max(12, Math.min(400, Number(st.r ?? 120))) / 1000) * sh));
            const top: [number, number] = [cx, cy - radPx];
            const br: [number, number] = [Math.round(cx + radPx * 1.1), Math.round(cy + radPx * 0.7)];
            const bl: [number, number] = [Math.round(cx - radPx * 1.1), Math.round(cy + radPx * 0.7)];
            compiled.push([top, br, bl, top]);
          } else if (shape === 'star' || shape === 'heart') {
            compiled.push(...buildPresetStrokes(shape, Number(st.cx ?? cxDefault), Number(st.cy ?? cyDefault), Number(st.r ?? 110)));
          } else if (
            typeof st.x1 === 'number' &&
            typeof st.y1 === 'number' &&
            typeof st.x2 === 'number' &&
            typeof st.y2 === 'number'
          ) {
            compiled.push([
              [toPxX(st.x1), toPxY(st.y1)],
              [toPxX(st.x2), toPxY(st.y2)],
            ]);
          }
        }
      }

      // Smart fallback: if Gemini sent malformed strokes for a recognizable subject (e.g. "house"), draw the crisp preset!
      if (compiled.length === 0) {
        const inferred = detectPresetFromText(desc);
        if (inferred) {
          compiled = buildPresetStrokes(inferred, cxDefault, cyDefault, sizeDefault);
        }
      }

      if (compiled.length === 0) {
        return {
          ok: false,
          error: 'No valid strokes or coordinates provided. Use preset (e.g. "house", "cat", "car", "smiley") or pass explicit points/x1/y1/x2/y2.',
          instruction: 'Do NOT claim you drew it. Retry draw_strokes with a valid preset or explicit points.',
        };
      }

      this.setActionToast(`Drawing ${desc}...`, 4500);
      const res = await api?.drawScreenStrokes?.(compiled);
      if (res?.aborted) {
        this.abortControl('mouse_override');
        return res;
      }
      this.setActionToast(`Drew ${desc}`, 2800);
      return { ok: true, drawnStrokes: compiled.length, description: desc };
    }

    if (name === 'press_shortcut') {
      const keys = String(args.keys || '').trim();
      if (/alt\s*\+\s*f4/i.test(keys)) {
        const res = await api?.closeApp?.('active');
        if (res?.success) this.setActionToast(`Closed ${res.closed || 'window'}`, 2800);
        return res || { ok: false };
      }
      if (/^(?:win|super|meta)\s*\+\s*(?:d|m)$/i.test(keys)) {
        const res = await api?.manageWindow?.('all', 'minimize_all');
        if (res?.success) this.setActionToast(`Minimized ${res.window || 'all windows'}`, 2600);
        return res || { ok: false };
      }
      if (/^(?:win|super|meta)\s*\+\s*down$/i.test(keys)) {
        const res = await api?.manageWindow?.('active', 'minimize');
        if (res?.success) this.setActionToast(`Minimized ${res.window || 'window'}`, 2600);
        return res || { ok: false };
      }
      const res = await api?.executeUIAction?.({
        action: 'shortcut',
        keys,
        respectMouseOverride: true,
      });
      if (res?.aborted) {
        this.abortControl('mouse_override');
        return res;
      }
      this.setActionToast(`Pressed ${keys}`, 1800);
      return { ok: Boolean(res?.ok) };
    }

    return { ok: false, error: `Unknown live tool: ${name}` };
  }

  public async stop() {
    this.reconnecting = false;
    if (this.screenTimer) {
      clearInterval(this.screenTimer);
      this.screenTimer = null;
    }
    if (this.replyClearTimer) {
      clearTimeout(this.replyClearTimer);
      this.replyClearTimer = null;
    }
    if (this.actionBadgeTimer) {
      clearTimeout(this.actionBadgeTimer);
      this.actionBadgeTimer = null;
    }
    if (this.watchNudgeResetTimer) {
      clearTimeout(this.watchNudgeResetTimer);
      this.watchNudgeResetTimer = null;
    }
    this.watchNudgePending = false;
    if (this.micProcessor) {
      try {
        this.micProcessor.disconnect();
      } catch (_) {}
      this.micProcessor = null;
    }
    if (this.micStream) {
      for (const track of this.micStream.getTracks()) {
        try {
          track.stop();
        } catch (_) {}
      }
      this.micStream = null;
    }
    if (this.micCtx) {
      try {
        await this.micCtx.close();
      } catch (_) {}
      this.micCtx = null;
    }
    if (this.ws) {
      const sock = this.ws;
      this.ws = null;
      try {
        sock.close(1000, 'user_stopped');
      } catch (_) {}
    }

    (window as any).kiboAPI?.setLiveModeActive?.(false, false);

    this.emit({
      active: false,
      status: 'idle',
      watchMode: false,
      watchGoal: '',
      replyText: '',
      replyAnchor: null,
      boxes: [],
      lastAction: '',
    });
  }
}

export const kiboLiveSession = new KiboLiveSession();
