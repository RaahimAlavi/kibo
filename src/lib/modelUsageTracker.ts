// src/lib/modelUsageTracker.ts
// Real-time local quota & token tracker specifically for the AI models Kibo uses.
// Daily RPD resets automatically at Midnight Pacific Time (America/Los_Angeles) to match Google AI Studio.

export type GeminiPlanTier = 'free' | 'paid';

export interface KiboModelSpec {
  id: string;
  aliases?: string[];
  displayName: string;
  role: string;
  category: 'live' | 'chat';
  freeLimits: {
    rpm: number | null; // null = Unlimited
    tpm: number | null;
    rpd: number | null;
  };
  paidLimits: {
    rpm: number | null;
    tpm: number | null;
    rpd: number | null;
  };
}

export const KIBO_TRACKED_MODELS: KiboModelSpec[] = [
  {
    id: 'gemini-2.5-flash-native-audio-latest',
    aliases: ['models/gemini-2.5-flash-native-audio-latest'],
    displayName: 'Gemini 2.5 Native Audio',
    role: 'Kibo Live Mode (Primary)',
    category: 'live',
    freeLimits: { rpm: null, tpm: 1_000_000, rpd: null },
    paidLimits: { rpm: null, tpm: 4_000_000, rpd: null },
  },
  {
    id: 'gemini-4-live',
    aliases: ['models/gemini-4-live', 'gemini-3.8-live', 'models/gemini-3.8-live', 'gemini-3.1-flash-live-preview', 'models/gemini-3.1-flash-live-preview'],
    displayName: 'Gemini Live Fallback',
    role: 'Kibo Live Mode (Backup Pool)',
    category: 'live',
    freeLimits: { rpm: null, tpm: 65_000, rpd: null },
    paidLimits: { rpm: null, tpm: 1_000_000, rpd: null },
  },
  {
    id: 'gemini-3.5-flash-lite',
    aliases: ['gemini-flash-lite-latest', 'gemini-3.1-flash-lite'],
    displayName: 'Gemini 3.5 Flash-Lite',
    role: 'Fast Chat, Voice, Vision & Dictation',
    category: 'chat',
    freeLimits: { rpm: 15, tpm: 250_000, rpd: 500 },
    paidLimits: { rpm: 4_000, tpm: 4_000_000, rpd: null },
  },
  {
    id: 'gemini-3.5-flash',
    aliases: ['gemini-flash-latest'],
    displayName: 'Gemini 3.5 Flash',
    role: 'Smart Intent & Multi-Tool Routing',
    category: 'chat',
    freeLimits: { rpm: 5, tpm: 250_000, rpd: 20 },
    paidLimits: { rpm: 1_000, tpm: 4_000_000, rpd: null },
  },
  {
    id: 'gemini-3.6-flash',
    displayName: 'Gemini 3.6 Flash',
    role: 'Smart Intent Fallback',
    category: 'chat',
    freeLimits: { rpm: 5, tpm: 250_000, rpd: 20 },
    paidLimits: { rpm: 1_000, tpm: 4_000_000, rpd: null },
  },
  {
    id: 'gemini-3.8-flash',
    aliases: ['gemini-3.7-flash'],
    displayName: 'Gemini 3.8 Flash',
    role: 'Deep Reasoning Fallback',
    category: 'chat',
    freeLimits: { rpm: 5, tpm: 250_000, rpd: 20 },
    paidLimits: { rpm: 1_000, tpm: 4_000_000, rpd: null },
  },
];

interface MinuteEvent {
  ts: number;
  tokens: number;
  isReq: boolean;
}

interface StoredModelRecord {
  rpdUsed: number;
  tokensToday: number;
  sessionsToday: number;
  lastUsedAt: number;
  rateLimitedUntil: number;
  last429At: number;
  minuteEvents: MinuteEvent[];
}

interface StoredUsageState {
  dayKeyPT: string;
  models: Record<string, StoredModelRecord>;
}

const STORAGE_KEY = 'kibo_model_usage_v1';
const TIER_KEY = 'kibo_gemini_tier';
const LIVE_MODEL_PREF_KEY = 'kibo_live_preferred_model';

export type LiveModelPreference =
  | 'auto'
  | 'gemini-2.5-flash-native-audio-latest'
  | 'gemini-4-live'
  | 'gemini-3.8-live';

export function getPreferredLiveModel(): LiveModelPreference {
  try {
    const v = localStorage.getItem(LIVE_MODEL_PREF_KEY);
    if (
      v === 'auto' ||
      v === 'gemini-2.5-flash-native-audio-latest' ||
      v === 'gemini-4-live' ||
      v === 'gemini-3.8-live'
    ) {
      return v;
    }
  } catch (_) {}
  return 'auto';
}

export function setPreferredLiveModel(pref: LiveModelPreference) {
  try {
    localStorage.setItem(LIVE_MODEL_PREF_KEY, pref);
  } catch (_) {}
}

export function getPacificDayKey(now = new Date()): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now);
  } catch (_) {
    return now.toISOString().slice(0, 10);
  }
}

export function getTimeUntilPacificReset(now = new Date()): string {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
    }).formatToParts(now);
    const h = Number(parts.find((p) => p.type === 'hour')?.value || 0) % 24;
    const m = Number(parts.find((p) => p.type === 'minute')?.value || 0);
    const minsLeft = Math.max(1, 24 * 60 - (h * 60 + m));
    const hrs = Math.floor(minsLeft / 60);
    const remM = minsLeft % 60;
    return hrs > 0 ? `${hrs}h ${remM}m` : `${remM}m`;
  } catch (_) {
    return 'Midnight PT';
  }
}

export function getGeminiPlanTier(): GeminiPlanTier {
  try {
    const v = localStorage.getItem(TIER_KEY);
    return v === 'paid' ? 'paid' : 'free';
  } catch (_) {
    return 'free';
  }
}

export function setGeminiPlanTier(tier: GeminiPlanTier) {
  try {
    localStorage.setItem(TIER_KEY, tier);
  } catch (_) {}
}

function resolveCanonicalModelId(rawModel: string): string {
  const clean = String(rawModel || '').trim().replace(/^models\//, '');
  if (!clean) return 'gemini-3.5-flash-lite';
  for (const spec of KIBO_TRACKED_MODELS) {
    if (spec.id === clean) return spec.id;
    if (spec.aliases?.some((a) => a.replace(/^models\//, '') === clean)) {
      return spec.id;
    }
  }
  if (clean.includes('live') || clean.includes('native-audio')) {
    return clean.includes('2.5') ? 'gemini-2.5-flash-native-audio-latest' : 'gemini-4-live';
  }
  if (clean.includes('flash-lite')) return 'gemini-3.5-flash-lite';
  return clean;
}

function createEmptyRecord(): StoredModelRecord {
  return {
    rpdUsed: 0,
    tokensToday: 0,
    sessionsToday: 0,
    lastUsedAt: 0,
    rateLimitedUntil: 0,
    last429At: 0,
    minuteEvents: [],
  };
}

function loadState(): StoredUsageState {
  const today = getPacificDayKey();
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as StoredUsageState;
      if (parsed && parsed.dayKeyPT === today && parsed.models && typeof parsed.models === 'object') {
        return parsed;
      }
    }
  } catch (_) {}
  return { dayKeyPT: today, models: {} };
}

function saveState(st: StoredUsageState) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(st));
  } catch (_) {}
}

function pruneMinuteEvents(events: MinuteEvent[], nowMs: number): MinuteEvent[] {
  const cutoff = nowMs - 60_000;
  return events.filter((e) => e && e.ts >= cutoff).slice(-120);
}

export function recordGeminiRestUsage(
  modelName: string,
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; totalTokenCount?: number },
  fallbackEstimatedTokens = 450
) {
  if (typeof window === 'undefined') return;
  const now = Date.now();
  const id = resolveCanonicalModelId(modelName);
  const st = loadState();
  const rec = st.models[id] || createEmptyRecord();

  const totalTokens =
    typeof usageMetadata?.totalTokenCount === 'number' && usageMetadata.totalTokenCount > 0
      ? usageMetadata.totalTokenCount
      : typeof usageMetadata?.promptTokenCount === 'number' || typeof usageMetadata?.candidatesTokenCount === 'number'
      ? (Number(usageMetadata?.promptTokenCount) || 0) + (Number(usageMetadata?.candidatesTokenCount) || 0)
      : fallbackEstimatedTokens;

  rec.rpdUsed += 1;
  rec.tokensToday += Math.max(0, Math.round(totalTokens));
  rec.lastUsedAt = now;
  rec.minuteEvents = pruneMinuteEvents(rec.minuteEvents || [], now);
  rec.minuteEvents.push({ ts: now, tokens: Math.max(0, Math.round(totalTokens)), isReq: true });
  st.models[id] = rec;
  saveState(st);
}

export function recordGeminiLiveSessionStart(modelName: string) {
  if (typeof window === 'undefined') return;
  const now = Date.now();
  const id = resolveCanonicalModelId(modelName);
  const st = loadState();
  const rec = st.models[id] || createEmptyRecord();
  rec.sessionsToday += 1;
  rec.rpdUsed += 1;
  rec.lastUsedAt = now;
  rec.minuteEvents = pruneMinuteEvents(rec.minuteEvents || [], now);
  rec.minuteEvents.push({ ts: now, tokens: 350, isReq: true });
  st.models[id] = rec;
  saveState(st);
}

export function recordGeminiLiveTokens(modelName: string, deltaTokens: number) {
  if (typeof window === 'undefined' || !Number.isFinite(deltaTokens) || deltaTokens <= 0) return;
  const now = Date.now();
  const id = resolveCanonicalModelId(modelName);
  const st = loadState();
  const rec = st.models[id] || createEmptyRecord();
  const clean = Math.round(deltaTokens);
  rec.tokensToday += clean;
  rec.lastUsedAt = now;
  rec.minuteEvents = pruneMinuteEvents(rec.minuteEvents || [], now);
  rec.minuteEvents.push({ ts: now, tokens: clean, isReq: false });
  st.models[id] = rec;
  saveState(st);
}

export function recordGeminiRateLimit(modelName: string, cooldownMs = 60_000) {
  if (typeof window === 'undefined') return;
  const now = Date.now();
  const id = resolveCanonicalModelId(modelName);
  const st = loadState();
  const rec = st.models[id] || createEmptyRecord();
  rec.last429At = now;
  rec.rateLimitedUntil = Math.max(rec.rateLimitedUntil || 0, now + cooldownMs);
  st.models[id] = rec;
  saveState(st);
}

export function resetLocalModelUsage() {
  if (typeof window === 'undefined') return;
  saveState({ dayKeyPT: getPacificDayKey(), models: {} });
}

export interface ModelUsageRowSnapshot {
  spec: KiboModelSpec;
  rpdUsed: number;
  rpdLimit: number | null;
  rpdRemaining: number | null;
  rpdPercentUsed: number | null;
  rpmNow: number;
  rpmLimit: number | null;
  tpmNow: number;
  tpmLimit: number | null;
  tpmPercentNow: number | null;
  tokensToday: number;
  sessionsToday: number;
  lastUsedAt: number;
  cooldownSecLeft: number;
  status: 'ready' | 'busy' | 'cooldown' | 'exhausted';
}

export interface UsageDashboardSnapshot {
  dayKeyPT: string;
  resetsIn: string;
  tier: GeminiPlanTier;
  totalRequestsToday: number;
  totalTokensToday: number;
  totalLiveSessionsToday: number;
  rows: ModelUsageRowSnapshot[];
}

export function getUsageDashboardSnapshot(): UsageDashboardSnapshot {
  const now = Date.now();
  const tier = getGeminiPlanTier();
  const st = loadState();

  let totalRequestsToday = 0;
  let totalTokensToday = 0;
  let totalLiveSessionsToday = 0;

  const rows: ModelUsageRowSnapshot[] = KIBO_TRACKED_MODELS.map((spec) => {
    const rec = st.models[spec.id] || createEmptyRecord();
    const limits = tier === 'paid' ? spec.paidLimits : spec.freeLimits;
    const recent = pruneMinuteEvents(rec.minuteEvents || [], now);
    const rpmNow = recent.reduce((acc, e) => acc + (e.isReq ? 1 : 0), 0);
    const tpmNow = recent.reduce((acc, e) => acc + (e.tokens || 0), 0);

    totalRequestsToday += rec.rpdUsed;
    totalTokensToday += rec.tokensToday;
    totalLiveSessionsToday += rec.sessionsToday;

    const rpdLimit = limits.rpd;
    const rpdRemaining = rpdLimit !== null ? Math.max(0, rpdLimit - rec.rpdUsed) : null;
    const rpdPercentUsed = rpdLimit !== null && rpdLimit > 0 ? Math.min(100, (rec.rpdUsed / rpdLimit) * 100) : null;
    const tpmLimit = limits.tpm;
    const tpmPercentNow = tpmLimit !== null && tpmLimit > 0 ? Math.min(100, (tpmNow / tpmLimit) * 100) : null;

    const cooldownSecLeft = rec.rateLimitedUntil > now ? Math.ceil((rec.rateLimitedUntil - now) / 1000) : 0;

    let status: ModelUsageRowSnapshot['status'] = 'ready';
    if (rpdRemaining !== null && rpdRemaining === 0) {
      status = 'exhausted';
    } else if (cooldownSecLeft > 0) {
      status = 'cooldown';
    } else if (
      (rpdPercentUsed !== null && rpdPercentUsed >= 80) ||
      (tpmPercentNow !== null && tpmPercentNow >= 75)
    ) {
      status = 'busy';
    }

    return {
      spec,
      rpdUsed: rec.rpdUsed,
      rpdLimit,
      rpdRemaining,
      rpdPercentUsed,
      rpmNow,
      rpmLimit: limits.rpm,
      tpmNow,
      tpmLimit,
      tpmPercentNow,
      tokensToday: rec.tokensToday,
      sessionsToday: rec.sessionsToday,
      lastUsedAt: rec.lastUsedAt,
      cooldownSecLeft,
      status,
    };
  });

  return {
    dayKeyPT: st.dayKeyPT,
    resetsIn: getTimeUntilPacificReset(new Date(now)),
    tier,
    totalRequestsToday,
    totalTokensToday,
    totalLiveSessionsToday,
    rows,
  };
}

export function formatCompactNum(n: number): string {
  if (!Number.isFinite(n)) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1)}K`;
  return String(Math.round(n));
}
