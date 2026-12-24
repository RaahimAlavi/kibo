// src/lib/tauriBridge.ts
// Maps the existing window.kiboAPI interface seamlessly onto native Tauri v2 Rust commands & events.
import { invoke } from '@tauri-apps/api/core';
import { listen, UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';

export function isTauriRuntime(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean((window as any).__TAURI_INTERNALS__ || (window as any).__TAURI__)
  );
}

function makeEventSub<T = any>(eventName: string) {
  return (callback: (payload: T) => void) => {
    let unlisten: UnlistenFn | null = null;
    let disposed = false;
    listen<T>(eventName, (event) => {
      if (!disposed) callback(event.payload);
    })
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {});

    return () => {
      disposed = true;
      if (unlisten) {
        try {
          unlisten();
        } catch (_) {}
      }
    };
  };
}

export function initTauriBridge(): void {
  if (!isTauriRuntime()) return;
  if ((window as any).kiboAPI) return; // Keep Electron preload if present

  const api = {
    // Window State & Native Win32 Hitbox Control
    setWindowMode: (mode: string, height?: number) => {
      invoke('set_window_mode', { mode, height }).catch(() => {});
    },
    setWindowBounds: (arg1: any, arg2?: number) => {
      const width = typeof arg1 === 'object' && arg1 !== null ? arg1.width : arg1;
      const height = typeof arg1 === 'object' && arg1 !== null ? arg1.height : arg2;
      invoke('set_window_bounds', { width: Number(width) || 190, height: Number(height) || 18 }).catch(() => {});
    },
    setAppWindowRect: (rect: any) => {
      invoke('set_app_window_rect', { rect: rect || null }).catch(() => {});
    },
    setRoamingTargetRect: (rectOrRects: any) => {
      const rects = !rectOrRects ? null : Array.isArray(rectOrRects) ? rectOrRects : [rectOrRects];
      invoke('set_roaming_target_rect', { rects }).catch(() => {});
    },
    setRoamingActive: (_active: boolean) => {},
    setAgentDockActive: (active: any, isHovered?: boolean) => {
      const payload =
        typeof active === 'object' && active !== null
          ? { active: Boolean(active.active), isHovered: Boolean(active.isHovered) }
          : { active: Boolean(active), isHovered: Boolean(isHovered) };
      invoke('set_agent_dock_active', payload).catch(() => {});
    },
    setOverlaySurface: (fullscreen: boolean, lowMemory: boolean, surfaceMode?: 'tucked' | 'notch' | 'fullscreen') => {
      invoke('set_overlay_surface', { fullscreen, lowMemory, surfaceMode }).catch(() => {});
    },
    setExpanded: (_expanded: boolean, _height?: number) => {},
    minimize: () => {
      invoke('minimize_main_window').catch(() => {
        getCurrentWindow().minimize().catch(() => {});
      });
    },
    close: () => {
      getCurrentWindow().close().catch(() => {});
    },
    setShowTaskbar: (show: boolean) => invoke('set_show_taskbar', { show: Boolean(show) }),
    setAlwaysOnTop: (flag: boolean) => invoke('set_always_on_top', { flag: Boolean(flag) }),

    // Dedicated Settings Window & Sync
    openSettingsWindow: (section?: string) => invoke('open_settings_window', { section: section || 'Account' }),
    closeSettingsWindow: () => invoke('close_settings_window'),
    triggerReplayOnboarding: () => invoke('trigger_replay_onboarding'),
    getStoredSettings: () => invoke('get_stored_settings'),
    saveStoredSettings: (patch: Record<string, any>) => invoke('save_stored_settings', { patch }),

    // ElevenLabs Native Async Rust Fetch TTS (returns Uint8Array directly)
    elevenlabsSpeak: async (opts: any) => {
      const bytes = await invoke<number[] | Uint8Array | null>('elevenlabs_speak', { opts: opts || {} });
      if (!bytes) return null;
      if (bytes instanceof Uint8Array) return bytes;
      if (Array.isArray(bytes) && bytes.length > 0) return new Uint8Array(bytes);
      return null;
    },
    elevenlabsCheckStatus: () => invoke('elevenlabs_check_status'),
    elevenlabsGetUsage: (apiKey?: string) =>
      invoke('elevenlabs_get_usage', { apiKey: apiKey || null }),

    // Native WinRT Media & Audio Controls
    getNowPlaying: () => invoke('get_now_playing'),
    mediaControl: (action: string) => invoke('media_control', { action }),
    seekMedia: (seconds: number) => invoke('seek_media', { seconds: Math.max(0, Math.round(seconds || 0)) }),
    getControlsState: () => invoke('get_controls_state'),
    setVolume: (level: number) => invoke('set_volume', { level: Math.round(level) }),
    setMute: (mute: boolean) => invoke('set_mute', { mute: Boolean(mute) }),
    getMediaAppVolume: (sourceHint?: string) =>
      invoke('get_media_app_volume', { sourceHint: sourceHint || '' }),
    setMediaAppVolume: (sourceHint: string, level: number) =>
      invoke('set_media_app_volume', { sourceHint: sourceHint || '', level: Math.round(level) }),
    setMediaAppMute: (sourceHint: string, mute: boolean) =>
      invoke('set_media_app_mute', { sourceHint: sourceHint || '', mute: Boolean(mute) }),
    toggleSystemDarkMode: (targetDark: boolean) => invoke('toggle_system_dark_mode', { targetDark: Boolean(targetDark) }),
    toggleWifi: async () => ({ success: false }),
    getWifiNetworks: async () => [],
    toggleBluetooth: async () => ({ success: false }),
    getBluetoothDevices: async () => [],
    toggleNightLight: async () => ({ success: false }),

    // Native Telemetry, Game Stats HUD, Clipboard & Screen Vision
    getSystemStats: () => invoke('get_system_stats'),
    getGameStats: (useDxgiFps?: boolean, includeGpu?: boolean, includePing?: boolean) =>
      invoke('get_game_stats', {
        useDxgiFps: typeof useDxgiFps === 'boolean' ? useDxgiFps : true,
        includeGpu: typeof includeGpu === 'boolean' ? includeGpu : true,
        includePing: typeof includePing === 'boolean' ? includePing : true,
      }),
    isOptimusLaptop: () => invoke<boolean>('is_optimus_laptop'),
    setGameHudPassthrough: (enabled: boolean) =>
      invoke('set_game_hud_passthrough', { enabled: Boolean(enabled) }),
    setGameStealthHidden: (hidden: boolean) =>
      invoke('set_game_stealth_hidden', { hidden: Boolean(hidden) }),
    runSpeedTest: () => invoke('run_speed_test'),
    getClipboardHistory: () => invoke('get_clipboard_history'),
    deleteClipboardItem: (id: number) => invoke('delete_clipboard_item', { id }),
    togglePinClipboardItem: (id: number) => invoke('toggle_pin_clipboard_item', { id }),
    clearClipboardHistory: () => invoke('clear_clipboard_history'),
    readClipboardText: () => invoke<string>('read_clipboard_text'),
    writeClipboardText: (text: string) => invoke<boolean>('write_clipboard_text', { text: String(text || '') }),
    readClipboardImage: async () => null,
    writeClipboardImage: () => false,
    captureScreen: () => invoke('capture_screen'),
    captureLiveFrame: (lastHash?: string | null, force = false) =>
      invoke('capture_live_frame', { lastHash: lastHash || null, force: Boolean(force) }),
    getLiveCursorPos: () => invoke<{ x: number; y: number }>('get_live_cursor_pos'),
    setLiveModeActive: (active: boolean, trackCursor = false) =>
      invoke('set_live_mode_active', { active: Boolean(active), trackCursor: Boolean(trackCursor) }),
    captureGlassBackdrop: (width = 860, height = 480) =>
      invoke('capture_glass_backdrop', { width, height }),

    // Native Desktop Actions & File Conversion
    openApp: (appName: string) => invoke('open_app', { appName }),
    closeApp: (appName: string) => invoke('close_app', { appName }),
    switchWindow: (appName: string) => invoke('switch_window', { appName }),
    manageWindow: (appName: string, action: string) => invoke('manage_window', { appName, action }),
    getInstalledApps: () => invoke('get_installed_apps'),
    openUrl: (url: string) => invoke('open_url', { url }),
    typeText: (text: string) => invoke('type_text', { text }),
    setLassoActive: (active: boolean) => invoke('set_lasso_active', { active: Boolean(active) }),
    scanUIElements: () => invoke('scan_ui_elements'),
    executeUIAction: (payload: any) => invoke('execute_ui_action', payload || {}),
    drawScreenStrokes: (strokes: Array<Array<[number, number]>>) =>
      invoke('draw_screen_strokes', { strokes }),
    showItemInFolder: (filePath: string) => invoke('show_item_in_folder', { filePath }),
    filterExistingFiles: (filePaths: string[]) => invoke<string[]>('filter_existing_files', { filePaths }),
    convertFile: (payload: any) => invoke('convert_file', { payload: payload || {} }),
    pickFileForConvert: () => invoke('pick_file_for_convert'),
    pickSkillMdFile: () => invoke('pick_skill_md_file'),
    pickWallpaperFiles: () => invoke('pick_wallpaper_files'),
    setWallpaper: (imagePath: string) => invoke('set_wallpaper', { imagePath }),
    getWallpaperDataUrl: (urlOrPath: string) => invoke('get_wallpaper_data_url', { urlOrPath }),
    getCurrentWallpaperTheme: async () => null,
    getStartupSetting: () => invoke<boolean>('get_startup_setting'),
    setStartupSetting: (enabled: boolean) => invoke<boolean>('set_startup_setting', { enabled: Boolean(enabled) }),
    updateTrayColor: async () => ({ success: true }),
    powerAction: (action: string) => invoke('power_action', { action }),
    getShortcuts: () => invoke('get_shortcuts'),
    updateShortcuts: (shortcuts: any) => invoke('update_shortcuts', { shortcuts }),
    getActivePageContext: () => invoke('get_active_page_context'),
    playSpotify: (query: string, targetType?: string) => invoke('play_spotify', { query, targetType }),
    openGeneratedPage: (htmlContent: string, existingFilePath?: string) =>
      invoke('open_generated_page', { htmlContent, existingFilePath }),
    quitApp: () => invoke('quit_app'),
    getFilePath: (file: any) => file?.path || '',

    // Economy / Integrations safe no-op or REST shims
    syncEmbersState: async () => ({ success: true }),
    setEmbersCount: () => {},
    syncWattsState: async () => ({ success: true }),
    setWattsCount: () => {},
    exportChromeExtension: (opts?: { revealInExplorer?: boolean }) =>
      invoke('export_chrome_extension', { revealInExplorer: Boolean(opts?.revealInExplorer) }),
    openChromeExtensionsPage: () => invoke('open_chrome_extensions_page'),
    startExtensionDrag: () => {},
    inspectWebsiteDesign: async () => ({ success: false }),
    syncToNotion: async () => ({ success: false }),
    composioGetStatus: (customKey?: string) =>
      invoke('composio_get_status', { customKey: customKey || null }),
    composioConnectApp: (toolkitSlug: string, customKey?: string) =>
      invoke('composio_connect_app', { toolkitSlug, customKey: customKey || null }),
    composioGetConnectedAccounts: (customKey?: string) =>
      invoke('composio_get_connected_accounts', { customKey: customKey || null }),
    composioDisconnectAccount: (accountId: string, customKey?: string) =>
      invoke('composio_disconnect_account', { accountId, customKey: customKey || null }),
    composioExecuteTool: (payload: {
      toolSlug: string;
      toolkitSlug: string;
      arguments?: Record<string, any>;
      customKey?: string;
    }) =>
      invoke('composio_execute_tool', {
        toolSlug: payload.toolSlug,
        toolkitSlug: payload.toolkitSlug,
        arguments: payload.arguments || {},
        customKey: payload.customKey || null,
      }),
    composioGetCalendarEvents: (opts?: { customKey?: string; timeMin?: string; timeMax?: string }) =>
      invoke('composio_get_calendar_events', {
        customKey: opts?.customKey || null,
        timeMin: opts?.timeMin || null,
        timeMax: opts?.timeMax || null,
      }),
    composioSendEmail: (payload: {
      recipient: string;
      subject: string;
      body: string;
      mode?: 'send' | 'draft';
      customKey?: string;
    }) =>
      invoke('composio_send_email', {
        recipient: payload.recipient,
        subject: payload.subject,
        body: payload.body,
        mode: payload.mode || 'send',
        customKey: payload.customKey || null,
      }),
    composioReadEmails: (opts?: { query?: string; maxResults?: number; customKey?: string }) =>
      invoke('composio_read_emails', {
        query: opts?.query || null,
        maxResults: opts?.maxResults || 5,
        customKey: opts?.customKey || null,
      }),
    composioSendMessage: (payload: {
      platform: 'slack' | 'discord' | 'discordbot' | string;
      target: string;
      serverName?: string;
      message: string;
      customKey?: string;
    }) =>
      invoke('composio_send_message', {
        platform: payload.platform,
        target: payload.target,
        serverName: payload.serverName || null,
        message: payload.message,
        customKey: payload.customKey || null,
      }),
    composioCreateCalendarEvent: (payload: {
      summary: string;
      startTime: string;
      endTime?: string;
      description?: string;
      attendees?: string[];
      customKey?: string;
    }) =>
      invoke('composio_create_calendar_event', {
        summary: payload.summary,
        startTime: payload.startTime,
        endTime: payload.endTime || null,
        description: payload.description || null,
        attendees: payload.attendees || null,
        customKey: payload.customKey || null,
      }),

    // Event Subscriptions (Tauri native events)
    onHotkeyEvent: makeEventSub<string>('hotkey-event'),
    onTriggerLasso: makeEventSub('trigger-lasso'),
    onTriggerDictation: makeEventSub('trigger-dictation'),
    onExpandIsland: makeEventSub('expand-island'),
    onTriggerAsk: makeEventSub('trigger-ask'),
    onOpenSettings: makeEventSub<string>('open-settings'),
    onOpenCompanionTab: makeEventSub<string>('open-companion-tab'),
    onResetOnboarding: makeEventSub('reset-onboarding'),
    onTaskbarSettingChanged: makeEventSub<boolean>('taskbar-setting-changed'),
    onClipboardItemAdded: makeEventSub('clipboard-item-added'),
    onDesktopClickedOutside: makeEventSub('desktop-clicked-outside'),
    onIntegrationNotification: makeEventSub('integration-notification'),
    onRoamingDismiss: makeEventSub('roaming-dismiss'),
    onContextAppDetected: makeEventSub<string | null>('context-app-detected'),
    onFullscreenChanged: makeEventSub<boolean>('context-fullscreen-changed'),
    onCinemaPeek: makeEventSub<boolean>('cinema-peek'),
    onSettingsSynced: makeEventSub<Record<string, any>>('settings-synced'),
    onSettingsNavigate: makeEventSub<string>('settings-navigate'),
    onGamingShieldState: makeEventSub<{ active: boolean; gameName?: string | null }>('gaming-shield-state'),
    onLiveKill: makeEventSub<string>('kibo-live-kill'),
    onLiveCursor: makeEventSub<{ x: number; y: number }>('kibo-live-cursor'),
    onSystemVolumeChanged: makeEventSub<{ volume: number; muted: boolean }>('system-volume-changed'),
    onFileDrag: makeEventSub<{
      kind: 'enter' | 'over' | 'leave' | 'drop';
      filePath?: string;
      fileName?: string;
      ext?: string;
      sizeBytes?: number;
      textContent?: string | null;
    }>('kibo-file-drag'),
    onClaimDailyEmber: makeEventSub('claim-daily-ember'),
    onGrantCreatorEmbers: makeEventSub<number>('grant-creator-embers'),
    onClaimDailyWatt: makeEventSub('claim-daily-ember'),
    onGrantCreatorWatts: makeEventSub<number>('grant-creator-embers'),
  };

  (window as any).kiboAPI = api;
}
