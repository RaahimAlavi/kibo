// src/lib/multitaskAgent.ts
import { queryGemini, getActiveSkillsPromptBlock } from './gemini';
import { soundFX } from './soundFX';
import { searchTavily } from './tavily';

export type TaskStatus = 'RUNNING' | 'WAITING' | 'COMPLETED' | 'FAILED';
export type TaskKind =
  | 'CLONE_PAGE'
  | 'BUILD_PAGE'
  | 'EDIT_PAGE'
  | 'SAVE_INSPO'
  | 'NOTION_DATABASE'
  | 'EMAIL_COMPOSE'
  | 'DATA_FETCH'
  | 'APP_WORKFLOW'
  | 'GENERAL';

export interface AgentTask {
  id: string;
  prompt: string;
  kind: TaskKind;
  appId?: string;
  status: TaskStatus;
  progress: number;
  stepText: string;
  resultText?: string;
  generatedHtml?: string;
  artifactFile?: string;
  createdAt: number;
}

export interface InspirationItem {
  id: string;
  title: string;
  url: string;
  category?: string;
  archetype: string;
  colors: string[];
  summary: string;
  screenshot?: string;
  notionUrl?: string;
  createdAt: number;
}

export interface DetectedAppConfig {
  id: 'github' | 'notion' | 'vscode' | 'figma' | 'gmail';
  name: string;
  tagline: string;
  accentColor: string;
  secondaryColor: string;
  bgGradient: string;
  pillBorder: string;
  suggestions: string[];
}

export const APP_INTEGRATIONS: Record<DetectedAppConfig['id'], DetectedAppConfig> = {
  notion: {
    id: 'notion',
    name: 'Notion',
    tagline: 'Workspace Soul Link',
    accentColor: '#F59E0B',
    secondaryColor: '#E7E5E4',
    bgGradient:
      'radial-gradient(120% 140% at 88% 100%, rgba(245, 158, 11, 0.24) 0%, rgba(214, 211, 209, 0.10) 42%, rgba(13, 14, 18, 0.96) 85%), linear-gradient(90deg, #0B0C10 0%, #171615 100%)',
    pillBorder: 'rgba(245, 158, 11, 0.35)',
    suggestions: [
      'Create a database of award-winning websites',
      'Summarize this page into bullets',
      'Extract action items to Today',
      'Draft weekly sprint notes',
      'Organize messy meeting notes',
    ],
  },
  github: {
    id: 'github',
    name: 'GitHub',
    tagline: 'Repository Soul Link',
    accentColor: '#A855F7',
    secondaryColor: '#38BDF8',
    bgGradient:
      'radial-gradient(120% 140% at 88% 100%, rgba(168, 85, 247, 0.28) 0%, rgba(56, 189, 248, 0.14) 45%, rgba(10, 11, 16, 0.96) 85%), linear-gradient(90deg, #090A10 0%, #12101B 100%)',
    pillBorder: 'rgba(168, 85, 247, 0.38)',
    suggestions: [
      'Summarize open PRs',
      'Find issues about this bug',
      'Draft a release checklist',
      'Review recent CI failures',
      'Generate changelog from commits',
    ],
  },
  vscode: {
    id: 'vscode',
    name: 'VS Code',
    tagline: 'Codebase Soul Link',
    accentColor: '#38BDF8',
    secondaryColor: '#0284C7',
    bgGradient:
      'radial-gradient(120% 140% at 88% 100%, rgba(56, 189, 248, 0.28) 0%, rgba(2, 132, 199, 0.16) 45%, rgba(9, 12, 18, 0.96) 85%), linear-gradient(90deg, #080B11 0%, #0C1524 100%)',
    pillBorder: 'rgba(56, 189, 248, 0.38)',
    suggestions: [
      'Explain active file architecture',
      'Find performance bottlenecks',
      'Generate unit tests for module',
      'Refactor selected component',
    ],
  },
  figma: {
    id: 'figma',
    name: 'Figma',
    tagline: 'Design Canvas Soul Link',
    accentColor: '#F43F5E',
    secondaryColor: '#A855F7',
    bgGradient:
      'radial-gradient(120% 140% at 88% 100%, rgba(244, 63, 94, 0.26) 0%, rgba(168, 85, 247, 0.18) 45%, rgba(12, 10, 16, 0.96) 85%), linear-gradient(90deg, #0B0910 0%, #1A1018 100%)',
    pillBorder: 'rgba(244, 63, 94, 0.38)',
    suggestions: [
      'Convert selected frame to React + CSS',
      'Audit contrast & typography hierarchy',
      'Save frame to Inspiration Database',
      'Export design tokens to CSS variables',
    ],
  },
  gmail: {
    id: 'gmail',
    name: 'Gmail',
    tagline: 'Inbox Soul Link',
    accentColor: '#FB7185',
    secondaryColor: '#FBBF24',
    bgGradient:
      'radial-gradient(120% 140% at 88% 100%, rgba(234, 67, 53, 0.26) 0%, rgba(251, 191, 36, 0.14) 45%, rgba(14, 10, 12, 0.96) 85%), linear-gradient(90deg, #0D090B 0%, #1B1012 100%)',
    pillBorder: 'rgba(251, 113, 133, 0.38)',
    suggestions: [
      'Summarize unread threads',
      'Draft a concise executive reply',
      'Extract deadlines to To-Do list',
      'Find attachments from this week',
    ],
  },
};

// Prioritize full Gemini Flash models for code generation & design taste; only fall back to flash-lite if rate-limited
const HTML_BUILDER_MODELS = [
  'gemini-3.5-flash',
  'gemini-flash-latest',
  'gemini-3.6-flash',
  'gemini-3.8-flash',
  'gemini-3.7-flash',
  'gemini-3.5-flash-lite',
  'gemini-flash-lite-latest',
];

/**
 * Dedicated High-Token Vision + HTML Generator (16384 output tokens, no tool-call restrictions)
 * Injects active user SKILL.md rules so generated/updated websites follow ALL stacked custom skills!
 */
async function generateCustomHtmlWithGemini(
  promptText: string,
  apiKey: string,
  screenshotDataUrl?: string
): Promise<string> {
  if (!apiKey || !apiKey.trim()) return '';

  const skillsContext = getActiveSkillsPromptBlock();
  const multiSkillGuidance = `
=== MASTER FRONTEND DESIGN & INTERACTIVITY DIRECTIVE ===
You are an award-winning Principal Creative Technologist and Design Engineer. Follow these NON-NEGOTIABLE rules:
0. BRIEF PRE-FLIGHT PLAN (REQUIRED BEFORE <!DOCTYPE html>):
   Output a concise 4-line HTML comment planning your exact craft before writing HTML:
   <!-- DESIGN PLAN:
   Aesthetic & Palette: <specific non-generic style + exact bg/surface/ink/accent hexes>
   Typography: <Google Fonts Display + Body pairing>
   Layout: <asymmetric editorial structure OR 100vw x 100vh live playable game canvas>
   Wired JS Interactivity: <every button ID/label + exact addEventListener / game loop handlers>
   -->
   Then immediately output the complete <!DOCTYPE html>...</html>.
1. 100% REAL WORKING INTERACTIVITY (ZERO DEAD BUTTONS):
   - EVERY SINGLE <button>, nav link, filter tab, toggle, modal, form, and control MUST have real working JavaScript (addEventListener) inside a classic inline <script> placed right before </body>.
   - NEVER output <script type="module"> with bare or CDN ES imports (this HTML opens locally via file:// where ES module imports fail with CORS errors and make buttons dead). Always use classic <script> tags and global CDN libraries if needed.
   - NEVER leave empty onclick handlers, dead href="#" buttons, or non-functional UI mockups.
2. ANTI-AI-SLOP VISUAL CRAFT:
   - Strictly BANNED: generic purple-indigo glow gradients on black/navy, default Inter/Roboto typography, cookie-cutter 3-card emoji grids, fake Lorem Ipsum, and cluttered cards-inside-cards.
   - Choose a bespoke, domain-authentic art direction (warm architectural editorial, crisp Swiss monochrome, obsidian studio minimalism, tactile arcade HUD, etc.) with real Google Fonts display + body pairing, deliberate spacing, crisp 1px hairlines, and tactile hover/active transitions.
3. COMPLETE UNABRIDGED CODE:
   - Never truncate or leave "// TODO" placeholders. Deliver a complete, immediately runnable <!DOCTYPE html>...</html> document with closing </script></body></html>.
4. MULTI-SKILL SYNTHESIS:
   - Synthesize ALL enabled SKILL.md instruction packs listed below harmoniously in order.
=== END OF MASTER DIRECTIVE ===
`;
  const fullPrompt = skillsContext
    ? `${promptText}\n${multiSkillGuidance}\n${skillsContext}`
    : `${promptText}\n${multiSkillGuidance}`;

  const parts: any[] = [{ text: fullPrompt }];
  if (screenshotDataUrl && screenshotDataUrl.includes('base64,')) {
    const [header, base64Data] = screenshotDataUrl.split('base64,');
    const mimeMatch = header.match(/data:(.*?);/);
    parts.push({
      inlineData: {
        mimeType: mimeMatch ? mimeMatch[1] : 'image/jpeg',
        data: base64Data,
      },
    });
  }

  let bestFallbackHtml = '';
  for (const model of HTML_BUILDER_MODELS) {
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey.trim())}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ role: 'user', parts }],
            generationConfig: {
              temperature: 0.55,
              maxOutputTokens: 16384,
            },
          }),
        }
      );

      if (!res.ok) continue;
      const data = await res.json();
      const rawText =
        data?.candidates?.[0]?.content?.parts
          ?.map((p: any) => p.text || '')
          .join('\n') || '';

      const htmlMatch =
        rawText.match(/<!DOCTYPE html>[\s\S]*<\/html>/i) ||
        rawText.match(/<html[\s\S]*<\/html>/i);
      let candidate = htmlMatch ? htmlMatch[0] : '';
      if (!candidate) {
        const stripped = rawText.replace(/```html|```/gi, '').trim();
        if (stripped.includes('<body') || stripped.includes('<div')) {
          candidate = stripped.startsWith('<!DOCTYPE') ? stripped : `<!DOCTYPE html>\n<html>\n${stripped}\n</html>`;
        }
      }

      if (candidate) {
        // Guard against truncated output or dead pages missing JS interactivity:
        // keep as fallback if every model fails, but retry next model if script/closing tag was cut off.
        const hasClosingHtml = /<\/html>/i.test(candidate);
        const hasScriptBlock = /<script(?![^>]*\bsrc=)[\s\S]{40,}<\/script>/i.test(candidate);
        const hasBrokenEsImport = /<script[^>]*type=["']module["'][^>]*>[\s\S]*?\bimport\s+/i.test(candidate);
        if (hasClosingHtml && hasScriptBlock && !hasBrokenEsImport) {
          return candidate;
        }
        if (!bestFallbackHtml || candidate.length > bestFallbackHtml.length) {
          bestFallbackHtml = candidate;
        }
      }
    } catch (_) {}
  }

  return bestFallbackHtml;
}

class MultitaskAgentManager {
  private tasks: AgentTask[] = [];
  private inspirations: InspirationItem[] = [];
  private listeners: Set<(tasks: AgentTask[]) => void> = new Set();
  private inspoListeners: Set<(items: InspirationItem[]) => void> = new Set();
  private connectedApps: Set<string> = new Set();
  private dismissedApps: Map<string, number> = new Map();
  private progressIntervals: Map<string, ReturnType<typeof setInterval>> = new Map();

  constructor() {
    if (typeof window !== 'undefined') {
      try {
        const savedApps = JSON.parse(localStorage.getItem('kibo_connected_apps') || '[]');
        if (Array.isArray(savedApps)) {
          savedApps.forEach((id: string) => this.connectedApps.add(id));
        }
      } catch (_) {}

      try {
        const savedTasks = JSON.parse(localStorage.getItem('kibo_agent_tasks') || '[]');
        if (Array.isArray(savedTasks)) {
          const realTasks = savedTasks.filter(
            (t: any) =>
              t &&
              t.id &&
              !String(t.id).startsWith('seed-') &&
              !String(t.id).startsWith('seed_') &&
              t.status === 'COMPLETED'
          );
          this.tasks = realTasks.slice(0, 8);
          localStorage.setItem('kibo_agent_tasks', JSON.stringify(this.tasks));
        }
      } catch (_) {
        this.tasks = [];
      }

      try {
        const savedInspo = JSON.parse(localStorage.getItem('kibo_inspirations') || '[]');
        if (Array.isArray(savedInspo)) {
          this.inspirations = savedInspo;
        }
      } catch (_) {}
    }
  }

  public subscribe(cb: (tasks: AgentTask[]) => void): () => void {
    this.listeners.add(cb);
    cb([...this.tasks]);
    return () => this.listeners.delete(cb);
  }

  public subscribeInspirations(cb: (items: InspirationItem[]) => void): () => void {
    this.inspoListeners.add(cb);
    cb([...this.inspirations]);
    return () => this.inspoListeners.delete(cb);
  }

  private notify() {
    const snapshot = [...this.tasks];
    if (typeof window !== 'undefined') {
      try {
        localStorage.setItem('kibo_agent_tasks', JSON.stringify(snapshot.slice(0, 10)));
      } catch (_) {}
    }
    this.listeners.forEach((cb) => cb(snapshot));
  }

  private notifyInspo() {
    const snapshot = [...this.inspirations];
    if (typeof window !== 'undefined') {
      try {
        localStorage.setItem('kibo_inspirations', JSON.stringify(snapshot.slice(0, 30)));
      } catch (_) {}
    }
    this.inspoListeners.forEach((cb) => cb(snapshot));
  }

  public getInspirations(): InspirationItem[] {
    return [...this.inspirations];
  }

  public deleteInspiration(id: string) {
    this.inspirations = this.inspirations.filter((i) => i.id !== id);
    this.notifyInspo();
  }

  public isAppConnected(appId: string): boolean {
    return this.connectedApps.has(appId);
  }

  public getConnectedApps(): string[] {
    return Array.from(this.connectedApps);
  }

  public connectApp(appId: string) {
    this.connectedApps.add(appId);
    this.dismissedApps.delete(appId);
    if (typeof window !== 'undefined') {
      localStorage.setItem(
        'kibo_connected_apps',
        JSON.stringify(Array.from(this.connectedApps))
      );
    }
    soundFX.playSuccessChime();
    this.notify();
  }

  public unlinkApp(appId: string) {
    this.connectedApps.delete(appId);
    if (typeof window !== 'undefined') {
      localStorage.setItem(
        'kibo_connected_apps',
        JSON.stringify(Array.from(this.connectedApps))
      );
    }
    soundFX.playToggle(false);
    this.notify();
  }

  public dismissApp(appId: string, mode: 'NO' | 'NOT_NOW') {
    const duration = mode === 'NO' ? 24 * 60 * 60 * 1000 : 15 * 60 * 1000;
    this.dismissedApps.set(appId, Date.now() + duration);
    soundFX.playCollapse();
  }

  public shouldPromptForApp(appId: string): boolean {
    const snoozeUntil = this.dismissedApps.get(appId);
    if (snoozeUntil && Date.now() < snoozeUntil) return false;
    return true;
  }

  // Returns the most recently built or cloned website task so follow-up commands can edit it in-place
  public getLatestGeneratedPageTask(): AgentTask | undefined {
    return this.tasks.find(
      (t) =>
        (t.kind === 'BUILD_PAGE' || t.kind === 'CLONE_PAGE' || t.kind === 'EDIT_PAGE') &&
        Boolean(t.generatedHtml)
    );
  }

  public detectTaskKind(prompt: string): TaskKind {
    const lower = prompt.toLowerCase();
    const hasPreviousPage = Boolean(this.getLatestGeneratedPageTask());

    // 0. Email Compose / Send Email Intent
    if (
      (lower.includes('email') || lower.includes('gmail') || lower.includes('mail')) &&
      (lower.includes('compose') ||
        lower.includes('send') ||
        lower.includes('draft') ||
        lower.includes('write an email') ||
        lower.includes('mail to'))
    ) {
      return 'EMAIL_COMPOSE';
    }

    // 1. Notion Database / Workspace Table / Data Curation
    if (
      (lower.includes('notion') || lower.includes('database')) &&
      (lower.includes('database') ||
        lower.includes('notion') ||
        lower.includes('table') ||
        lower.includes('list') ||
        lower.includes('websites') ||
        lower.includes('awards'))
    ) {
      return 'NOTION_DATABASE';
    }

    if (
      lower.includes('websites in the database') ||
      lower.includes('websites to be in the database') ||
      (lower.includes('database') && (lower.includes('websites') || lower.includes('store') || lower.includes('save')))
    ) {
      return 'NOTION_DATABASE';
    }

    // 2. Save current screen page to Inspiration DB
    if (
      (lower.includes('save') || lower.includes('bookmark') || lower.includes('add')) &&
      (lower.includes('inspo') || lower.includes('inspiration') || lower.includes('reference') || lower.includes('for later'))
    ) {
      return 'SAVE_INSPO';
    }

    // 3. Iterative Edit on the Previously Generated Website / File
    if (
      hasPreviousPage &&
      (/(change|edit|update|modify|replace|remove|delete|fix|adjust|tweak|make\s+the|add\s+a|add\s+an|in\s+the\s+website|on\s+the\s+page|to\s+the\s+landing\s+page|previous\s+page|that\s+website)/i.test(
        lower
      ) &&
        !lower.includes('exact same') &&
        !lower.includes('clone'))
    ) {
      return 'EDIT_PAGE';
    }

    // 4. Clone / Replicate the exact website currently visible on screen
    if (
      lower.includes('exact same') ||
      lower.includes('like this') ||
      lower.includes('clone') ||
      lower.includes('replicate') ||
      lower.includes('copy this') ||
      lower.includes('same website') ||
      lower.includes('same landing page') ||
      (lower.includes('like the') && (lower.includes('website') || lower.includes('page')))
    ) {
      return 'CLONE_PAGE';
    }

    // 5. Build a standalone new website/landing page
    if (
      (lower.includes('create') || lower.includes('build') || lower.includes('make') || lower.includes('design') || lower.includes('generate')) &&
      (lower.includes('landing page') || lower.includes('website') || lower.includes('webpage') || lower.includes('ui') || lower.includes('portfolio')) &&
      !lower.includes('database') &&
      !lower.includes('in the database') &&
      !lower.includes('in notion') &&
      !lower.includes('in my notion') &&
      !lower.includes('table') &&
      !lower.includes('bookmark') &&
      !lower.includes('store')
    ) {
      return 'BUILD_PAGE';
    }

    return 'DATA_FETCH';
  }

  private updateTask(id: string, patch: Partial<AgentTask>) {
    this.tasks = this.tasks.map((t) => (t.id === id ? { ...t, ...patch } : t));
    this.notify();
  }

  // Smooth continuous progress bar ticker so the loading bar is NEVER static while working!
  private startSmoothProgress(id: string, maxCap = 92) {
    this.stopSmoothProgress(id);
    const interval = setInterval(() => {
      const target = this.tasks.find((t) => t.id === id);
      if (!target || target.status === 'COMPLETED' || target.status === 'FAILED') {
        this.stopSmoothProgress(id);
        return;
      }
      if (target.progress < maxCap) {
        const remaining = maxCap - target.progress;
        const step = Math.max(0.6, Math.min(2.4, remaining * 0.08));
        this.updateTask(id, {
          progress: Math.min(maxCap, Math.round((target.progress + step) * 10) / 10),
        });
      }
    }, 180);
    this.progressIntervals.set(id, interval);
  }

  private stopSmoothProgress(id: string) {
    const existing = this.progressIntervals.get(id);
    if (existing) {
      clearInterval(existing);
      this.progressIntervals.delete(id);
    }
  }

  public removeTask(id: string) {
    this.stopSmoothProgress(id);
    this.tasks = this.tasks.filter((t) => t.id !== id);
    this.notify();
  }

  public spawnTask(
    prompt: string,
    appId?: string,
    options?: { kind?: TaskKind; screenshot?: string }
  ): string {
    const id = `task_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const kind = options?.kind || this.detectTaskKind(prompt);

    const initialStep =
      kind === 'EDIT_PAGE'
        ? 'Loading existing website codebase & analyzing requested edits...'
        : kind === 'CLONE_PAGE'
        ? 'Capturing live website on screen for visual cloning...'
        : kind === 'NOTION_DATABASE'
        ? 'Researching entries & structuring Notion database...'
        : kind === 'SAVE_INSPO'
        ? 'Capturing page design tokens & saving to Inspo DB...'
        : kind === 'BUILD_PAGE'
        ? 'Architecting custom layout, palette & components...'
        : 'Initializing background agent worker...';

    const newTask: AgentTask = {
      id,
      prompt: prompt.trim(),
      kind,
      appId: appId || (kind === 'NOTION_DATABASE' ? 'notion' : undefined),
      status: 'RUNNING',
      progress: 8,
      stepText: initialStep,
      createdAt: Date.now(),
    };

    this.tasks = [newTask, ...this.tasks].slice(0, 8);
    this.notify();
    soundFX.playToggle(true);
    this.startSmoothProgress(id, 92);

    this.runWorkerFiber(newTask, options?.screenshot);
    return id;
  }

  private async runWorkerFiber(task: AgentTask, preCapturedScreenshot?: string) {
    const apiKey = localStorage.getItem('kibo_gemini_key') || '';
    const api = ((window as any).kiboAPI || (window as any).kiboAPI);

    try {
      // ======================================================================
      // WORKFLOW 1: NOTION DATABASE / AWARD WEBSITES CURATION & BACKEND SYNC
      // ======================================================================
      if (task.kind === 'NOTION_DATABASE') {
        this.connectApp('notion');
        this.updateTask(task.id, {
          status: 'RUNNING',
          progress: 22,
          stepText: 'Searching live web for award-winning websites & design references...',
        });

        const tavilyRes = await searchTavily(
          task.prompt.includes('website') || task.prompt.includes('award')
            ? 'best award winning websites Awwwards Godly siteinspire 2025 2026 design examples'
            : task.prompt,
          { depth: 'advanced', maxResults: 6 }
        );

        this.updateTask(task.id, {
          status: 'WAITING',
          progress: 54,
          stepText: 'Extracting website URLs, design archetypes & palettes for Notion...',
        });

        const curatePrompt = `The user asked: "${task.prompt}"
${tavilyRes ? `Live Web Research:\n${tavilyRes.results.map((r) => `- ${r.title} (${r.url}): ${r.content.slice(0, 200)}`).join('\n')}` : ''}

Generate a structured JSON array of 5 real, standout award-winning websites (or items matching the user's request) to populate their Notion Database and Inspiration Library.
Return ONLY valid JSON in this exact format:
{
  "databaseTitle": "Award-Winning Websites Directory",
  "entries": [
    {
      "title": "Linear",
      "url": "https://linear.app",
      "archetype": "Precision Dark Mode SaaS",
      "colors": ["#08090A", "#5E6AD2", "#F7F8F8"],
      "summary": "Sub-pixel borders, keyboard-first UI, and atmospheric radial lighting."
    }
  ]
}`;

        let parsedEntries: Array<{
          title: string;
          url: string;
          archetype: string;
          colors: string[];
          summary: string;
        }> = [];
        let dbTitle = 'Notion Inspiration Database';

        if (apiKey) {
          const res = await queryGemini(curatePrompt, apiKey);
          const rawText = res.text || res.speech || '';
          const match = rawText.match(/\{[\s\S]*\}/);
          if (match) {
            try {
              const parsed = JSON.parse(match[0]);
              if (parsed.databaseTitle) dbTitle = parsed.databaseTitle;
              if (Array.isArray(parsed.entries)) parsedEntries = parsed.entries;
            } catch (_) {}
          }
        }

        if (parsedEntries.length === 0) {
          parsedEntries = [
            {
              title: 'Linear',
              url: 'https://linear.app',
              archetype: 'Precision Dark Mode SaaS',
              colors: ['#08090A', '#5E6AD2', '#F7F8F8'],
              summary: 'Craft-driven issue tracking with 1px specular borders and command menus.',
            },
            {
              title: 'Raycast',
              url: 'https://raycast.com',
              archetype: 'Tactile Glassmorphic Launcher',
              colors: ['#07080A', '#FF6363', '#EDEFF2'],
              summary: 'High-contrast typography with glowing red-orange shader accents.',
            },
            {
              title: 'Stripe Press',
              url: 'https://press.stripe.com',
              archetype: '3D Editorial Book Showcase',
              colors: ['#111318', '#F59E0B', '#F8FAFC'],
              summary: 'Interactive WebGL book spines paired with classic editorial serif type.',
            },
            {
              title: 'Vercel',
              url: 'https://vercel.com',
              archetype: 'Minimalist Swiss Grid',
              colors: ['#000000', '#0070F3', '#FFFFFF'],
              summary: 'Exposed hairlines, monochrome contrast, and technical mono badges.',
            },
          ];
        }

        this.updateTask(task.id, {
          status: 'RUNNING',
          progress: 78,
          stepText: `Saving ${parsedEntries.length} curated websites to Inspiration DB & Notion...`,
        });

        // 1. Add all curated entries into Kibo's Inspiration Database (`Inspo DB`)
        const newInspoItems: InspirationItem[] = parsedEntries.map((entry, idx) => ({
          id: `inspo_${Date.now()}_${idx}`,
          title: entry.title,
          url: entry.url,
          archetype: entry.archetype,
          colors: Array.isArray(entry.colors) ? entry.colors : ['#0B0D12', '#5CB8FF', '#FFFFFF'],
          summary: entry.summary,
          createdAt: Date.now() - idx * 1000,
        }));

        this.inspirations = [...newInspoItems, ...this.inspirations].slice(0, 30);
        this.notifyInspo();

        // 2. Sync to Notion API if credentials are set
        const notionKey = localStorage.getItem('kibo_notion_key') || '';
        const notionDb = localStorage.getItem('kibo_notion_db') || '';
        let syncedCount = 0;

        if (notionKey && notionDb && api?.syncToNotion) {
          for (const item of newInspoItems) {
            const syncRes = await api.syncToNotion({
              apiKey: notionKey,
              databaseId: notionDb,
              pageData: item,
            });
            if (syncRes?.success) syncedCount++;
          }
        }

        // 3. Also format a clean Notion Markdown Table and copy/paste it if Notion is open!
        const mdTable = [
          `# ${dbTitle}`,
          '',
          '| Website | URL | Design Archetype | Color Palette | Key Takeaway |',
          '| :--- | :--- | :--- | :--- | :--- |',
          ...newInspoItems.map(
            (i) =>
              `| **${i.title}** | ${i.url} | ${i.archetype} | \`${i.colors.join(', ')}\` | ${i.summary} |`
          ),
        ].join('\n');

        try {
          api?.writeClipboardText?.(mdTable);
          const fg = await api?.getActivePageContext?.();
          if (fg?.title?.toLowerCase().includes('notion') || fg?.process?.toLowerCase() === 'notion') {
            await api?.typeText?.(mdTable);
          }
        } catch (_) {}

        this.stopSmoothProgress(task.id);
        this.updateTask(task.id, {
          status: 'COMPLETED',
          progress: 100,
          stepText: 'Notion database ready',
          resultText:
            syncedCount > 0
              ? `Synced ${syncedCount} websites to Notion & saved to your Inspo DB.`
              : `Added ${newInspoItems.length} websites to your Inspo DB (and copied Notion table to clipboard).`,
        });
        soundFX.playSuccessChime();
        return;
      }

      // ======================================================================
      // WORKFLOW 1B: GMAIL / COMPOSIO AUTONOMOUS SEND OR DRAFT WORKFLOW
      // ======================================================================
      if (task.kind === 'EMAIL_COMPOSE') {
        const isExplicitDraft = /\b(?:draft|save\s+a\s+draft|compose\s+a\s+draft)\b/i.test(task.prompt);
        this.updateTask(task.id, {
          status: 'RUNNING',
          progress: 30,
          stepText: isExplicitDraft ? 'Drafting email with Gmail...' : 'Writing & sending email via connected Gmail...',
        });

        const promptForDraft = `You are Kibo's Gmail assistant. The user requested: "${task.prompt}".
Generate a clean, natural, ready-to-send email.
Output ONLY valid JSON with keys: "recipient" (email address or person name), "subject", and "body". No markdown backticks.`;

        let draftSubject = 'Quick Update';
        let draftRecipient = '';
        let draftBody = task.prompt;

        try {
          const res = await queryGemini(promptForDraft, apiKey);
          const raw = res.text || res.speech || '';
          const jsonMatch = raw.match(/\{[\s\S]*\}/);
          const parsed = JSON.parse(jsonMatch ? jsonMatch[0] : raw.replace(/^```json|^```|```$/gi, '').trim());
          if (parsed.subject) draftSubject = parsed.subject;
          if (parsed.recipient) draftRecipient = parsed.recipient;
          if (parsed.body) draftBody = parsed.body;
        } catch (_) {}

        // 1. Try autonomous send/draft via Composio Gmail first (zero clicking Send!)
        if (api?.composioSendEmail && draftRecipient) {
          this.updateTask(task.id, {
            status: 'RUNNING',
            progress: 72,
            stepText: isExplicitDraft
              ? `Saving draft to ${draftRecipient} in Gmail...`
              : `Sending email directly to ${draftRecipient}...`,
          });

          const sendRes = await api.composioSendEmail({
            recipient: draftRecipient,
            subject: draftSubject,
            body: draftBody,
            mode: isExplicitDraft ? 'draft' : 'send',
          });

          if (sendRes?.success) {
            this.stopSmoothProgress(task.id);
            const finalTarget = sendRes.recipient || draftRecipient;
            this.updateTask(task.id, {
              status: 'COMPLETED',
              progress: 100,
              stepText: isExplicitDraft ? 'Saved to Gmail Drafts' : 'Email sent via Gmail',
              resultText: isExplicitDraft
                ? `Saved draft "${draftSubject}" to ${finalTarget} in Gmail.`
                : `Sent "${draftSubject}" directly to ${finalTarget}.`,
            });
            soundFX.playSuccessChime();
            return;
          }

          if (sendRes?.needsEmail) {
            this.stopSmoothProgress(task.id);
            this.updateTask(task.id, {
              status: 'FAILED',
              progress: 100,
              stepText: 'Need recipient email',
              resultText: sendRes.error || `Could not find email address for ${draftRecipient}.`,
            });
            return;
          }
        }

        // 2. Fallback when Gmail is not linked via Composio yet: open Gmail web compose
        this.updateTask(task.id, {
          status: 'RUNNING',
          progress: 80,
          stepText: 'Opening Gmail compose fallback...',
        });

        try {
          api?.writeClipboardText?.(`Subject: ${draftSubject}\n\n${draftBody}`);
          const composeUrl = `https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(draftRecipient)}&su=${encodeURIComponent(draftSubject)}&body=${encodeURIComponent(draftBody)}`;
          api?.openUrl?.(composeUrl);
        } catch (_) {}

        this.stopSmoothProgress(task.id);
        this.updateTask(task.id, {
          status: 'COMPLETED',
          progress: 100,
          stepText: 'Email prepared in Gmail',
          resultText: `Drafted "${draftSubject}"${draftRecipient ? ` to ${draftRecipient}` : ''} and opened in Gmail (connect Gmail in Apps + for hands-free sending).`,
        });
        soundFX.playSuccessChime();
        return;
      }

      // ======================================================================
      // WORKFLOW 2A: ITERATIVE IN-PLACE EDIT OF PREVIOUSLY GENERATED WEBSITE
      // ======================================================================
      if (task.kind === 'EDIT_PAGE') {
        const previousPageTask = this.getLatestGeneratedPageTask();
        if (!previousPageTask || !previousPageTask.generatedHtml) {
          throw new Error('No previously generated website found to edit.');
        }

        const existingFilePath = previousPageTask.artifactFile;

        this.updateTask(task.id, {
          status: 'RUNNING',
          progress: 26,
          stepText: 'Loading existing website codebase & analyzing requested edits...',
        });

        // If user says "make the header like this site on my screen", also grab screen + Design MCP!
        let refScreenshot = '';
        let designMcpBlock = '';
        if (/\b(this|screen|like\s+this)\b/i.test(task.prompt) && api?.captureScreen) {
          const [cap, ctxInfo] = await Promise.all([
            api.captureScreen(),
            api.getActivePageContext ? api.getActivePageContext() : Promise.resolve({ url: '', title: '' }),
          ]);
          if (cap?.success && cap.image) refScreenshot = cap.image;
          if (ctxInfo?.url && api?.inspectWebsiteDesign) {
            const mcpRes = await api.inspectWebsiteDesign(ctxInfo.url);
            if (mcpRes?.success && mcpRes.designSpec) {
              designMcpBlock = `\nReferenced Live Website Design Tokens:\n${JSON.stringify(mcpRes.designSpec, null, 2)}`;
            }
          }
        }

        this.updateTask(task.id, {
          status: 'WAITING',
          progress: 58,
          stepText: 'Applying code modifications to your HTML file...',
        });

        const editPrompt = `You are an elite frontend engineer editing an existing single-file HTML5 + Tailwind CSS website.
User's requested modification: "${task.prompt}"
${designMcpBlock}

EXISTING HTML CODEBASE:
\`\`\`html
${previousPageTask.generatedHtml}
\`\`\`

CRITICAL INSTRUCTIONS:
1. Keep all existing sections, layout, and styling intact EXCEPT where the user asked for changes, additions, or improvements in "${task.prompt}".
2. Apply the user's requested changes accurately and completely.
3. Return ONLY the complete, updated <!DOCTYPE html>...</html> code with no markdown backticks.`;

        const updatedHtml = await generateCustomHtmlWithGemini(
          editPrompt,
          apiKey,
          refScreenshot || undefined
        );

        if (!updatedHtml) {
          throw new Error('Could not apply edits. Check your Gemini API key.');
        }

        this.updateTask(task.id, {
          status: 'RUNNING',
          progress: 90,
          stepText: 'Saving updated file & refreshing browser preview...',
        });

        let savedPath = existingFilePath;
        if (api?.openGeneratedPage) {
          const openRes = await api.openGeneratedPage(updatedHtml, existingFilePath);
          if (openRes?.path) savedPath = openRes.path;
        }

        // Also update the previous task's HTML so future edits stack cleanly
        this.updateTask(previousPageTask.id, {
          generatedHtml: updatedHtml,
          artifactFile: savedPath,
        });

        this.stopSmoothProgress(task.id);
        this.updateTask(task.id, {
          status: 'COMPLETED',
          progress: 100,
          stepText: 'Website updated in browser',
          resultText: `Updated existing website file with: "${task.prompt}".`,
          generatedHtml: updatedHtml,
          artifactFile: savedPath,
        });
        soundFX.playSuccessChime();
        return;
      }

      // ======================================================================
      // WORKFLOW 2B: DESIGN MCP + VISION CLONER & CUSTOM WEBSITE BUILDER
      // ======================================================================
      if (task.kind === 'CLONE_PAGE' || task.kind === 'BUILD_PAGE') {
        let screenshot = preCapturedScreenshot || '';
        let pageTitle = '';
        let activeUrl = '';
        let designMcpSpec: any = null;

        const shouldInspectScreen =
          task.kind === 'CLONE_PAGE' ||
          /\b(this|same|like|current|screen|clone|replicate)\b/i.test(task.prompt);

        if (shouldInspectScreen && api) {
          this.updateTask(task.id, {
            status: 'RUNNING',
            progress: 18,
            stepText: 'Capturing screen & reading active browser URL...',
          });

          const [cap, ctxInfo] = await Promise.all([
            !screenshot && api.captureScreen ? api.captureScreen() : Promise.resolve({ success: true, image: screenshot }),
            api.getActivePageContext ? api.getActivePageContext() : Promise.resolve({ title: '', url: '' }),
          ]);

          if (cap?.success && cap.image) screenshot = cap.image;
          if (ctxInfo?.title) pageTitle = ctxInfo.title;
          if (ctxInfo?.url) activeUrl = ctxInfo.url;

          // If the browser didn't expose the URL bar directly, resolve the site URL from its window title via Tavily
          if (!activeUrl && pageTitle && !pageTitle.toLowerCase().includes('new tab')) {
            const foundViaSearch = await searchTavily(pageTitle, { depth: 'basic', maxResults: 1 });
            if (foundViaSearch?.results?.[0]?.url) {
              activeUrl = foundViaSearch.results[0].url;
            }
          }

          // Run Design MCP Inspector on the target URL to extract live CSS variables, fonts, colors & DOM structure!
          if (activeUrl && api.inspectWebsiteDesign) {
            this.updateTask(task.id, {
              status: 'RUNNING',
              progress: 36,
              stepText: `Inspecting live CSS tokens, fonts & DOM structure from ${new URL(activeUrl).hostname}...`,
            });
            const mcpRes = await api.inspectWebsiteDesign(activeUrl);
            if (mcpRes?.success && mcpRes.designSpec) {
              designMcpSpec = mcpRes.designSpec;
            }
          }
        }

        // If user named a specific brand/website in a BUILD_PAGE prompt (e.g. "make a website like Linear / Stripe"), inspect it too!
        if (!designMcpSpec && /\blike\s+([a-zA-Z0-9.-]+)/i.test(task.prompt)) {
          const brandMatch = task.prompt.match(/\blike\s+([a-zA-Z0-9.-]+)/i);
          if (brandMatch?.[1]) {
            const searchRes = await searchTavily(`${brandMatch[1]} official website`, { depth: 'basic', maxResults: 1 });
            const resolvedUrl = searchRes?.results?.[0]?.url;
            if (resolvedUrl && api?.inspectWebsiteDesign) {
              this.updateTask(task.id, {
                status: 'RUNNING',
                progress: 36,
                stepText: `Inspecting ${brandMatch[1]}'s live CSS tokens, fonts & codebase...`,
              });
              const mcpRes = await api.inspectWebsiteDesign(resolvedUrl);
              if (mcpRes?.success && mcpRes.designSpec) {
                designMcpSpec = mcpRes.designSpec;
              }
            }
          }
        }

        this.updateTask(task.id, {
          status: 'WAITING',
          progress: 55,
          stepText: designMcpSpec
            ? `Synthesizing replica using extracted CSS tokens, ${designMcpSpec.fonts?.[0] || 'brand'} fonts & vision...`
            : screenshot
            ? `Reverse-engineering layout, colors & typography from ${pageTitle || 'screen'}...`
            : 'Designing custom layout, color system & interactive components...',
        });

        const designMcpContext = designMcpSpec
          ? `\nLIVE EXTRACTED DESIGN MCP METADATA & CODEBASE TOKENS FROM ${designMcpSpec.url}:
- Page Title: ${designMcpSpec.title}
- Meta Description: ${designMcpSpec.description}
- Exact Font Families Used: ${designMcpSpec.fonts.join(', ') || 'Geometric Sans'}
- Extracted CSS Custom Properties (:root): ${designMcpSpec.cssVariables.slice(0, 20).join(' | ')}
- Dominant Hex Color Palette: ${designMcpSpec.topColors.join(', ')}
- Navigation Bar Links: ${designMcpSpec.navLinks.join(' · ')}
- Real Page Headings (H1/H2/H3): ${designMcpSpec.headings.join(' | ')}
- Primary CTA Buttons: ${designMcpSpec.buttons.join(', ')}
- Semantic DOM Section Skeleton: ${designMcpSpec.sections.join(' -> ')}\n`
          : '';

        const isInteractiveGameOrApp =
          /\b(?:game|playable|wasd|arrow\s*keys|three\.?js|using\s+3\b|3d\s+game|canvas|arcade|shooter|platformer|racing|snake|tetris|chess|puzzle|rpg|simulator|calculator|whiteboard|synth|music\s+maker|interactive\s+app)\b/i.test(
            task.prompt
          );
        const wantsThreeJs = /\b(?:three\.?js|3d|using\s+3\b|webgl)\b/i.test(task.prompt);

        const visionClonePrompt =
          screenshot || designMcpSpec
            ? `You are an elite frontend engineer with Design MCP codebase access and visual perception.
User instruction: "${task.prompt}"
${designMcpContext}
CRITICAL INSTRUCTIONS - REPLICATE THE EXACT TARGET DESIGN:
1. Use the exact extracted CSS custom properties, hex color palette (whether light mode, cream, dark mode, or colorful), and Google Fonts listed in the Design MCP metadata AND shown in the screenshot.
2. Replicate the exact navigation bar links, hero heading copy/hierarchy, button shapes, border radii, and section structure.
3. Wire EVERY button, nav link, tab, and modal with real working JavaScript (classic inline <script>, zero ES module CORS failures on file://).
4. Apply any custom tweaks or ideas the user requested in "${task.prompt}".
5. Output a complete, self-contained single-file HTML5 document using <script src="https://cdn.tailwindcss.com"></script> and the exact Google Fonts.
6. Return ONLY raw <!DOCTYPE html>...</html> code with no markdown backticks.`
            : isInteractiveGameOrApp
            ? `You are an elite indie creative technologist and game engineer. Build a 100% REAL, IMMEDIATELY PLAYABLE, VISUALLY STUNNING single-file HTML5 interactive game/app for: "${task.prompt}".
CRITICAL PLAYABILITY & VISUAL RULES:
1. FULL-VIEWPORT PLAYABLE EXPERIENCE: Do NOT wrap this in a fake marketing landing page or dead UI mockup. Make the live interactive game canvas fill 100vw x 100vh with a sleek, minimal floating HUD and crisp title/start/pause/gameover overlays.
2. ${wantsThreeJs ? '3D ENGINE (FILE:// SAFE): Load classic non-module <script src="https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js"></script> (NEVER <script type="module">) and build a rich lit 3D scene with smooth camera follow, shadows/lighting, procedural materials, and real 3D movement + mouse aim/shooting/interaction. Include a clean fallback check so it never crashes.' : 'CANVAS GAME ENGINE: Build a silky 60fps high-DPI HTML5 <canvas> game with rich procedural visuals, lighting/glow particles, smooth physics, and camera shake.'}
3. REAL CONTROLS & STATE MACHINE:
   - Wire real window keydown/keyup listeners for WASD + Arrow keys + Space + Escape/P (pause) AND real mousemove/mousedown/click handlers (preventDefault on Space/Arrows so the page never scrolls).
   - Wire EVERY SINGLE button (Start Game, Difficulty/Mode selector, Sound toggle, Resume, Play Again) with real addEventListener('click', ...) that immediately transitions states and focuses gameplay.
   - Include a real requestAnimationFrame(dt) loop, scoring + localStorage high score, health/combo/wave progression, particle effects, and procedural Web Audio API sound effects (initialized cleanly on the first button click).
4. ART DIRECTION: Give it a cohesive, tactile, boutique studio aesthetic (crisp monospace HUD, bespoke color palette, subtle scanline/vignette or atmospheric lighting - zero generic AI purple-blue slop).
5. Return ONLY raw <!DOCTYPE html>...</html> code with no markdown backticks.`
            : `You are an award-winning Principal Design Engineer at a top creative studio. Build a distinctive, deeply interactive single-file HTML5 + CSS + JS website for: "${task.prompt}".
1. BESPOKE ART DIRECTION (ANTI-SLOP): Pick an authentic, memorable visual identity tailored to "${task.prompt}" (unexpected color palette, refined Google Fonts display + body pairing, asymmetric editorial layout, crisp 1px borders, generous whitespace). Strictly NO generic purple-indigo neon gradients, NO cookie-cutter 3-column emoji icon grids, and NO Lorem Ipsum.
2. 100% WORKING INTERACTIVITY: Every single button, navigation link, filter pill, search bar, card detail modal/drawer, theme/view toggle, and form MUST work with real inline JavaScript (classic <script> before </body>, zero dead href="#" buttons).
3. Include <script src="https://cdn.tailwindcss.com"></script> and Google Fonts.
4. Return ONLY raw <!DOCTYPE html>...</html> code with no markdown backticks.`;

        const htmlCode = await generateCustomHtmlWithGemini(
          visionClonePrompt,
          apiKey,
          screenshot || undefined
        );

        if (!htmlCode) {
          throw new Error('Could not generate HTML. Check your Gemini API key.');
        }

        this.updateTask(task.id, {
          status: 'RUNNING',
          progress: 90,
          stepText: 'Launching live website in your browser...',
        });

        let savedFilePath: string | undefined;
        if (api?.openGeneratedPage) {
          const openRes = await api.openGeneratedPage(htmlCode);
          if (openRes?.path) savedFilePath = openRes.path;
        }

        this.stopSmoothProgress(task.id);
        this.updateTask(task.id, {
          status: 'COMPLETED',
          progress: 100,
          stepText: 'Live in browser',
          resultText: designMcpSpec
            ? `Cloned ${designMcpSpec.title || 'website'} using live CSS tokens, fonts & vision.`
            : screenshot
            ? `Cloned visual layout & palette from ${pageTitle || 'active screen'}.`
            : `Built custom website for "${task.prompt}".`,
          generatedHtml: htmlCode,
          artifactFile: savedFilePath,
        });
        soundFX.playSuccessChime();
        return;
      }

      // ======================================================================
      // WORKFLOW 3: SAVE CURRENT SCREEN WEBSITE TO INSPIRATION DB (& NOTION)
      // ======================================================================
      if (task.kind === 'SAVE_INSPO') {
        this.updateTask(task.id, {
          status: 'RUNNING',
          progress: 26,
          stepText: 'Capturing active website & extracting design tokens...',
        });

        const [cap, ctxInfo] = await Promise.all([
          api?.captureScreen ? api.captureScreen() : Promise.resolve({ success: false, image: '' }),
          api?.getActivePageContext ? api.getActivePageContext() : Promise.resolve({ title: '' }),
        ]);

        const screenshot = cap?.image || '';
        let meta = {
          title: ctxInfo?.title || 'Saved Website Reference',
          url: '',
          archetype: 'Modern Web Layout',
          colors: ['#0F172A', '#38BDF8', '#F8FAFC'],
          summary: 'Captured from active screen for future landing page inspiration.',
        };

        if (apiKey && screenshot) {
          const analyzePrompt = `Analyze this website screenshot (Window title: "${ctxInfo?.title || ''}") and extract its design metadata.
Return ONLY valid JSON:
{
  "title": "Website Name",
  "archetype": "2-4 word layout & style archetype",
  "colors": ["#hexBg", "#hexPrimary", "#hexAccent", "#hexText"],
  "summary": "1 sentence explaining the layout structure and typography"
}`;
          const res = await queryGemini(analyzePrompt, apiKey, screenshot);
          const raw = res.text || res.speech || '';
          const match = raw.match(/\{[\s\S]*\}/);
          if (match) {
            try {
              const parsed = JSON.parse(match[0]);
              meta = {
                ...meta,
                title: parsed.title || meta.title,
                archetype: parsed.archetype || meta.archetype,
                colors: Array.isArray(parsed.colors) ? parsed.colors.slice(0, 4) : meta.colors,
                summary: parsed.summary || meta.summary,
              };
            } catch (_) {}
          }
        }

        const item: InspirationItem = {
          id: `inspo_${Date.now()}`,
          title: meta.title,
          url: meta.url,
          archetype: meta.archetype,
          colors: meta.colors,
          summary: meta.summary,
          screenshot,
          createdAt: Date.now(),
        };

        this.inspirations = [item, ...this.inspirations].slice(0, 30);
        this.notifyInspo();

        this.stopSmoothProgress(task.id);
        this.updateTask(task.id, {
          status: 'COMPLETED',
          progress: 100,
          stepText: 'Saved to Inspiration DB',
          resultText: `${item.title} (${item.archetype}) saved to your Inspo DB.`,
        });
        soundFX.playSuccessChime();
        return;
      }

      // ======================================================================
      // WORKFLOW 4: LIVE WEB RESEARCH / GENERAL AGENT TASK
      // ======================================================================
      this.updateTask(task.id, {
        status: 'RUNNING',
        progress: 30,
        stepText: 'Searching live sources & analyzing context...',
      });

      const tavilyData = await searchTavily(task.prompt, { depth: 'advanced', maxResults: 5 });

      this.updateTask(task.id, {
        status: 'WAITING',
        progress: 65,
        stepText: 'Synthesizing findings...',
      });

      let summary = '';
      if (apiKey) {
        const contextStr = tavilyData
          ? `Live Web Results:\n${tavilyData.results.map((r) => `- ${r.title}:${r.content.slice(0, 220)}`).join('\n')}`
          : '';
        const res = await queryGemini(
          `Task: "${task.prompt}"\n${contextStr}\nProvide a direct, helpful 2-sentence answer.`,
          apiKey
        );
        summary = res.text || res.speech || '';
      } else if (tavilyData?.answer) {
        summary = tavilyData.answer;
      } else {
        summary = `Completed task: "${task.prompt}".`;
      }

      this.stopSmoothProgress(task.id);
      this.updateTask(task.id, {
        status: 'COMPLETED',
        progress: 100,
        stepText: 'Task complete',
        resultText: summary,
      });
      soundFX.playSuccessChime();
    } catch (err: any) {
      this.stopSmoothProgress(task.id);
      this.updateTask(task.id, {
        status: 'FAILED',
        progress: 100,
        stepText: 'Task interrupted',
        resultText: err?.message || 'Could not complete background task.',
      });
    }
  }
}

export const multitaskAgent = new MultitaskAgentManager();
