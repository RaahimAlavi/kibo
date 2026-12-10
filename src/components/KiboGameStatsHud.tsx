// src/components/KiboGameStatsHud.tsx
// 100% Anti-Cheat Safe External Game Stats HUD (Read-Only OS/Vendor Telemetry, Zero Injection, Zero Distraction)
import React from 'react';

export interface GameHudConfig {
  enabled: boolean;
  autoHideInGames: boolean;
  useDxgiFps: boolean;
  dxgiExplicitlyEnabled?: boolean;
  previewOnDesktop: boolean;
  layout: 'notch' | 'top-left' | 'top-right';
  style: 'ghost' | 'stealth' | 'stack';
  clickThrough: boolean;
  showFps: boolean;
  showGpu: boolean;
  showVram: boolean;
  showCpu: boolean;
  showRam: boolean;
  showPing: boolean;
  showGraph: boolean;
  hudV2Migrated?: boolean;
  hudV3Migrated?: boolean;
}

export const DEFAULT_GAME_HUD_CONFIG: GameHudConfig = {
  enabled: false,
  autoHideInGames: true,
  useDxgiFps: true,
  previewOnDesktop: false,
  layout: 'top-right',
  style: 'ghost',
  clickThrough: true,
  showFps: true,
  showGpu: true,
  showVram: false,
  showCpu: true,
  showRam: true,
  showPing: true,
  showGraph: false,
  hudV2Migrated: true,
  hudV3Migrated: true,
};

export function normalizeGameHudConfig(raw?: Partial<GameHudConfig> | null): {
  config: GameHudConfig;
  migrated: boolean;
} {
  if (!raw || typeof raw !== 'object') {
    return { config: { ...DEFAULT_GAME_HUD_CONFIG }, migrated: false };
  }
  const needsV2 = !raw.hudV2Migrated;
  const needsV3 = !raw.hudV3Migrated;
  const config: GameHudConfig = {
    ...DEFAULT_GAME_HUD_CONFIG,
    ...raw,
    // One-time v3 optimization: switch Game HUD to opt-in + enable Zero-FPS-Loss OS Stealth Hide
    // so Optimus gaming laptops keep Hardware Independent Flip (full uncapped FPS) out of the box.
    enabled: needsV3 ? false : Boolean(raw.enabled),
    autoHideInGames: needsV3
      ? true
      : typeof raw.autoHideInGames === 'boolean'
      ? raw.autoHideInGames
      : true,
    useDxgiFps: typeof raw.useDxgiFps === 'boolean' ? raw.useDxgiFps : true,
    style: raw.style || 'ghost',
    layout:
      needsV2 && (!raw.layout || raw.layout === 'notch')
        ? 'top-right'
        : raw.layout || 'top-right',
    showGraph: needsV2 ? false : Boolean(raw.showGraph),
    hudV2Migrated: true,
    hudV3Migrated: true,
  };
  return { config, migrated: needsV2 || needsV3 };
}

export interface GameTelemetryData {
  fps: number;
  low1Fps: number;
  frametimeMs: number;
  refreshHz: number;
  cpuPercent: number;
  gpuPercent: number;
  gpuName: string;
  gpuTempC?: number | null;
  gpuPowerW?: number | null;
  gpuClockMhz?: number | null;
  vramUsedGb: string;
  vramTotalGb: string;
  ramUsedGb: string;
  ramTotalGb: string;
  ramPercent: number;
  pingMs?: number | null;
  historyMs: number[];
}

export function estimateGameHudNotchWidth(cfg: GameHudConfig, dndActive = false): number {
  let w = dndActive ? 62 : 30;
  if (cfg.showFps) w += 96;
  if (cfg.showGpu) w += 114;
  if (cfg.showVram) w += 72;
  if (cfg.showCpu) w += 66;
  if (cfg.showRam) w += 74;
  if (cfg.showPing) w += 60;
  if (cfg.showGraph) w += 56;
  return Math.max(220, Math.min(640, w));
}

interface KiboGameStatsHudProps {
  stats: GameTelemetryData;
  config: GameHudConfig;
  gameName?: string | null;
  dndActive?: boolean;
  mode: 'notch' | 'corner';
}

export const KiboGameStatsHud: React.FC<KiboGameStatsHudProps> = ({
  stats,
  config,
  dndActive = false,
  mode,
}) => {
  const hudStyle = config.style || 'ghost';
  const isGhost = hudStyle === 'ghost';
  const isStack = hudStyle === 'stack' && mode === 'corner';

  const tempColor =
    stats.gpuTempC == null
      ? 'rgba(244, 244, 245, 0.72)'
      : stats.gpuTempC >= 86
      ? '#FB7185'
      : stats.gpuTempC >= 78
      ? '#FBBF24'
      : 'rgba(244, 244, 245, 0.76)';

  const pingColor =
    stats.pingMs == null
      ? 'rgba(244, 244, 245, 0.5)'
      : stats.pingMs >= 120
      ? '#FB7185'
      : stats.pingMs >= 75
      ? '#FBBF24'
      : '#E4E4E7';

  // Build crisp minimalist SVG sparkline path from recent frametimes (ms)
  const sparkPoints = (() => {
    const hist = stats.historyMs && stats.historyMs.length > 1 ? stats.historyMs : [8.3, 8.3];
    const maxVal = Math.max(24.0, ...hist);
    const minVal = Math.min(3.0, ...hist);
    const span = Math.max(1, maxVal - minVal);
    const w = 40;
    const h = 11;
    return hist
      .map((val, idx) => {
        const x = (idx / Math.max(1, hist.length - 1)) * w;
        const norm = (val - minVal) / span;
        const y = h - Math.max(1, Math.min(h - 1, norm * (h - 2) + 1));
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' ');
  })();

  const textShadow = isGhost
    ? '0 1px 3px rgba(0, 0, 0, 0.92), 0 0 10px rgba(0, 0, 0, 0.65)'
    : 'none';

  const monoNum: React.CSSProperties = {
    fontFamily: "var(--kibo-font-mono, 'JetBrains Mono', monospace)",
    fontVariantNumeric: 'tabular-nums',
    fontWeight: 700,
    fontSize: 12.5,
    color: 'rgba(250, 250, 250, 0.96)',
    letterSpacing: '-0.02em',
    textShadow,
    lineHeight: 1,
  };

  const labelStyle: React.CSSProperties = {
    fontFamily: "var(--kibo-font-mono, 'JetBrains Mono', monospace)",
    fontSize: 10,
    fontWeight: 600,
    color: 'rgba(244, 244, 245, 0.56)',
    letterSpacing: '0.04em',
    textTransform: 'uppercase',
    textShadow,
    lineHeight: 1,
  };

  const dotSep = (
    <span
      style={{
        width: isGhost ? 2.5 : 1,
        height: isGhost ? 2.5 : 12,
        borderRadius: isGhost ? '50%' : 1,
        background: isGhost ? 'rgba(255, 255, 255, 0.28)' : 'rgba(255, 255, 255, 0.12)',
        flexShrink: 0,
      }}
    />
  );

  // Compact vertical micro-stack (Top-Left or Top-Right corner - ultra low horizontal footprint)
  if (isStack) {
    const isRight = config.layout === 'top-right';
    const rows: Array<{ label: string; value: React.ReactNode }> = [];
    if (config.showFps) {
      rows.push({
        label: 'FPS',
        value: (
          <span style={{ ...monoNum, color: '#FFFFFF', fontWeight: 800, fontSize: 14 }}>
            {stats.fps > 0 ? stats.fps : '--'}
          </span>
        ),
      });
    }
    if (config.showGpu) {
      rows.push({
        label: 'GPU',
        value: (
          <span style={{ display: 'inline-flex', alignItems: 'baseline', gap: 5 }}>
            <span style={monoNum}>{stats.gpuPercent}%</span>
            {stats.gpuTempC != null && (
              <span style={{ ...monoNum, fontSize: 11.5, color: tempColor }}>{stats.gpuTempC}°</span>
            )}
          </span>
        ),
      });
    }
    if (config.showVram) {
      rows.push({ label: 'VRM', value: <span style={monoNum}>{stats.vramUsedGb}G</span> });
    }
    if (config.showCpu) {
      rows.push({ label: 'CPU', value: <span style={monoNum}>{stats.cpuPercent}%</span> });
    }
    if (config.showRam) {
      rows.push({ label: 'RAM', value: <span style={monoNum}>{stats.ramUsedGb}G</span> });
    }
    if (config.showPing) {
      rows.push({
        label: 'NET',
        value: (
          <span style={{ ...monoNum, color: pingColor }}>
            {stats.pingMs != null ? `${stats.pingMs}ms` : '--'}
          </span>
        ),
      });
    }

    return (
      <div
        style={{
          position: 'fixed',
          top: 10,
          left: isRight ? undefined : 12,
          right: isRight ? 12 : undefined,
          zIndex: 45,
          pointerEvents: 'none',
          userSelect: 'none',
          display: 'flex',
          flexDirection: 'column',
          gap: 5,
          minWidth: 126,
          padding: '8px 11px',
          borderRadius: 9,
          background: 'rgba(8, 9, 12, 0.58)',
          border: '1px solid rgba(255, 255, 255, 0.08)',
          boxShadow: '0 6px 20px rgba(0, 0, 0, 0.34)',
        }}
      >
        {rows.map((r) => (
          <div
            key={r.label}
            style={{
              display: 'flex',
              alignItems: 'baseline',
              justifyContent: 'space-between',
              gap: 12,
            }}
          >
            <span style={labelStyle}>{r.label}</span>
            {r.value}
          </div>
        ))}
        {dndActive && (
          <div
            style={{
              marginTop: 1,
              paddingTop: 4,
              borderTop: '1px solid rgba(255, 255, 255, 0.08)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
            }}
          >
            <span style={{ ...labelStyle, color: 'rgba(251, 191, 36, 0.85)' }}>DND</span>
            <span
              style={{
                width: 6,
                height: 6,
                borderRadius: '50%',
                background: '#FBBF24',
                opacity: 0.9,
              }}
            />
          </div>
        )}
      </div>
    );
  }

  // Horizontal ultra-minimal metrics strip (Ghost or Stealth)
  const items: React.ReactNode[] = [];

  if (config.showFps) {
    items.push(
      <div key="fps" style={{ display: 'inline-flex', alignItems: 'baseline', gap: 4, flexShrink: 0 }}>
        <span style={{ ...monoNum, color: '#FFFFFF', fontSize: 14, fontWeight: 800 }}>
          {stats.fps > 0 ? stats.fps : '--'}
        </span>
        <span style={labelStyle}>FPS</span>
      </div>
    );
  }

  if (config.showGpu) {
    items.push(
      <div key="gpu" style={{ display: 'inline-flex', alignItems: 'baseline', gap: 4, flexShrink: 0 }}>
        <span style={labelStyle}>GPU</span>
        <span style={monoNum}>{stats.gpuPercent}%</span>
        {stats.gpuTempC != null && (
          <span style={{ ...monoNum, fontSize: 11.5, color: tempColor }}>{stats.gpuTempC}°</span>
        )}
      </div>
    );
  }

  if (config.showVram) {
    items.push(
      <div key="vram" style={{ display: 'inline-flex', alignItems: 'baseline', gap: 4, flexShrink: 0 }}>
        <span style={labelStyle}>VRM</span>
        <span style={monoNum}>{stats.vramUsedGb}G</span>
      </div>
    );
  }

  if (config.showCpu) {
    items.push(
      <div key="cpu" style={{ display: 'inline-flex', alignItems: 'baseline', gap: 4, flexShrink: 0 }}>
        <span style={labelStyle}>CPU</span>
        <span style={monoNum}>{stats.cpuPercent}%</span>
      </div>
    );
  }

  if (config.showRam) {
    items.push(
      <div key="ram" style={{ display: 'inline-flex', alignItems: 'baseline', gap: 4, flexShrink: 0 }}>
        <span style={labelStyle}>RAM</span>
        <span style={monoNum}>{stats.ramUsedGb}G</span>
      </div>
    );
  }

  if (config.showPing) {
    items.push(
      <div key="ping" style={{ display: 'inline-flex', alignItems: 'baseline', gap: 3, flexShrink: 0 }}>
        <span style={{ ...monoNum, color: pingColor }}>
          {stats.pingMs != null ? `${stats.pingMs}` : '--'}
        </span>
        <span style={labelStyle}>MS</span>
      </div>
    );
  }

  if (config.showGraph && stats.fps > 0) {
    items.push(
      <svg
        key="graph"
        width="40"
        height="11"
        viewBox="0 0 40 11"
        style={{ flexShrink: 0, overflow: 'visible', opacity: 0.72 }}
        aria-hidden="true"
      >
        <polyline
          fill="none"
          stroke="rgba(244, 244, 245, 0.78)"
          strokeWidth="1.25"
          strokeLinecap="round"
          strokeLinejoin="round"
          points={sparkPoints}
        />
      </svg>
    );
  }

  if (dndActive) {
    items.push(
      <div
        key="dnd"
        title="Auto-DND Active"
        style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0 }}
      >
        <span
          style={{
            width: 5,
            height: 5,
            borderRadius: '50%',
            background: '#FBBF24',
            opacity: 0.85,
          }}
        />
        <span style={{ ...labelStyle, color: 'rgba(251, 191, 36, 0.82)' }}>DND</span>
      </div>
    );
  }

  const metricsRow = (
    <>
      {items.map((node, i) => (
        <React.Fragment key={i}>
          {i > 0 && dotSep}
          {node}
        </React.Fragment>
      ))}
    </>
  );

  if (mode === 'notch') {
    return (
      <div
        style={{
          width: '100%',
          height: '100%',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 8,
          padding: '0 12px',
          boxSizing: 'border-box',
          pointerEvents: 'none',
          userSelect: 'none',
        }}
      >
        {metricsRow}
      </div>
    );
  }

  // Standalone Corner Telemetry Strip (Top-Right or Top-Left, strictly click-through!)
  const isRight = config.layout === 'top-right';
  return (
    <div
      style={{
        position: 'fixed',
        top: 10,
        left: isRight ? undefined : 14,
        right: isRight ? 14 : undefined,
        zIndex: 45,
        pointerEvents: 'none',
        userSelect: 'none',
        display: 'inline-flex',
        alignItems: 'center',
        gap: isGhost ? 9 : 10,
        height: isGhost ? 28 : 30,
        padding: isGhost ? '0 12px' : '0 13px',
        borderRadius: isGhost ? 8 : 9,
        background: isGhost ? 'rgba(8, 9, 12, 0.42)' : 'rgba(10, 11, 14, 0.86)',
        border: isGhost
          ? '1px solid rgba(255, 255, 255, 0.08)'
          : '1px solid rgba(255, 255, 255, 0.11)',
        boxShadow: isGhost ? '0 4px 16px rgba(0, 0, 0, 0.24)' : '0 6px 20px rgba(0, 0, 0, 0.4)',
      }}
    >
      {metricsRow}
    </div>
  );
};
