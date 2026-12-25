use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use image::{ImageBuffer, Rgb};
use serde::{Deserialize, Serialize};
use std::ffi::OsStr;
use std::io::Cursor;
use std::os::windows::ffi::OsStrExt;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use once_cell::sync::Lazy;
use windows::core::{Interface, PCWSTR, PWSTR};
use windows::Win32::Foundation::{CloseHandle, BOOL, HWND, LPARAM, POINT, RECT, S_OK, WPARAM};
use windows::Win32::Graphics::Direct3D::{
    D3D_DRIVER_TYPE_UNKNOWN, D3D_FEATURE_LEVEL_11_0,
};
use windows::Win32::Graphics::Direct3D11::{
    D3D11CreateDevice, ID3D11Device, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_SDK_VERSION,
};
use windows::Win32::Graphics::Dwm::{
    DwmGetCompositionTimingInfo, DwmGetWindowAttribute, DWMWA_CLOAKED, DWM_TIMING_INFO,
};
use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory1, IDXGIAdapter, IDXGIFactory1, IDXGIOutput1, IDXGIOutputDuplication,
    DXGI_ERROR_ACCESS_LOST, DXGI_ERROR_WAIT_TIMEOUT, DXGI_OUTDUPL_FRAME_INFO,
};
use windows::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC, GetDIBits,
    GetMonitorInfoW, MonitorFromWindow, ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER,
    BI_RGB, DIB_RGB_COLORS, MONITORINFO, MONITOR_DEFAULTTONEAREST, SRCCOPY,
};
use windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume;
use windows::Win32::Media::Audio::{
    eMultimedia, eRender, AudioSessionStateActive, IAudioSessionControl2, IAudioSessionManager2,
    IMMDeviceEnumerator, ISimpleAudioVolume, MMDeviceEnumerator,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CLSCTX_ALL, COINIT_MULTITHREADED,
};
use windows::Win32::System::Power::SetSuspendState;
use windows::Win32::System::Registry::{
    RegCloseKey, RegDeleteValueW, RegOpenKeyExW, RegQueryValueExW, RegSetValueExW,
    HKEY_CURRENT_USER, KEY_READ, KEY_WRITE, REG_DWORD, REG_SZ,
};
use windows::Win32::System::Shutdown::LockWorkStation;
use windows::Win32::System::Threading::{
    AttachThreadInput, GetCurrentThreadId, OpenProcess, QueryFullProcessImageNameW,
    PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT,
    KEYEVENTF_KEYUP, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP,
    MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK,
    MOUSEEVENTF_WHEEL, MOUSEINPUT, VIRTUAL_KEY, VK_CONTROL, VK_LWIN, VK_MEDIA_NEXT_TRACK,
    VK_MEDIA_PLAY_PAUSE, VK_MEDIA_PREV_TRACK, VK_MENU, VK_RETURN, VK_RWIN, VK_SHIFT,
};
use windows::Win32::UI::Shell::{
    SHQueryUserNotificationState, ShellExecuteW, QUNS_PRESENTATION_MODE,
    QUNS_RUNNING_D3D_FULL_SCREEN,
};
use windows::Win32::UI::WindowsAndMessaging::{
    BringWindowToTop, EnumWindows, GetClassNameW, GetCursorPos, GetForegroundWindow,
    GetSystemMetrics, GetWindowLongW, GetWindowRect, GetWindowTextW, GetWindowThreadProcessId,
    IsIconic, IsWindow, IsWindowVisible, PostMessageW, SetCursorPos, SetForegroundWindow,
    SetWindowPos, ShowWindow, SystemParametersInfoW, GWL_EXSTYLE, GWL_STYLE, HWND_NOTOPMOST,
    HWND_TOPMOST, SC_CLOSE, SC_MAXIMIZE, SC_MINIMIZE, SC_RESTORE, SM_CXSCREEN, SM_CXVIRTUALSCREEN,
    SM_CYSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SPIF_SENDCHANGE,
    SPIF_UPDATEINIFILE, SPI_SETDESKWALLPAPER, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
    SWP_NOZORDER, SWP_SHOWWINDOW, SW_MAXIMIZE, SW_MINIMIZE, SW_RESTORE, SW_SHOW, SW_SHOWNORMAL,
    SW_SHOWNOACTIVATE, WM_CLOSE, WM_SYSCOMMAND, WS_CAPTION, WS_EX_TOOLWINDOW,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ForegroundInfo {
    pub title: String,
    pub proc_name: String,
    pub class_name: String,
    pub fullscreen: bool,
    pub hwnd_raw: isize,
}

fn to_wide(s: &str) -> Vec<u16> {
    OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
}

pub fn get_cursor_pos() -> (i32, i32) {
    unsafe {
        let mut pt = POINT::default();
        if GetCursorPos(&mut pt).is_ok() {
            (pt.x, pt.y)
        } else {
            (0, 0)
        }
    }
}

pub fn get_primary_screen_size() -> (i32, i32) {
    unsafe {
        let w = GetSystemMetrics(SM_CXSCREEN).max(800);
        let h = GetSystemMetrics(SM_CYSCREEN).max(600);
        (w, h)
    }
}

/// 100% read-only Windows DWM composition timing snapshot (zero hooks, zero DLL injection, anti-cheat safe).
/// Returns (frames_completed, refresh_hz, frame_period_ms).
pub fn sample_dwm_timing() -> Option<(u64, f64, f64)> {
    unsafe {
        let mut info = DWM_TIMING_INFO {
            cbSize: std::mem::size_of::<DWM_TIMING_INFO>() as u32,
            ..Default::default()
        };
        if DwmGetCompositionTimingInfo(HWND::default(), &mut info).is_ok() {
            let hz = if info.rateRefresh.uiDenominator > 0 {
                (info.rateRefresh.uiNumerator as f64) / (info.rateRefresh.uiDenominator as f64)
            } else {
                60.0
            };
            let hz_clamped = hz.clamp(30.0, 540.0);
            let period_ms = 1000.0 / hz_clamped;
            let count = info.cFrameDisplayed.max(info.cFrameConfirmed).max(info.cFrameComplete);
            Some((count, hz_clamped, period_ms))
        } else {
            None
        }
    }
}

#[derive(Debug, Clone)]
pub struct DxgiFpsSample {
    pub fps: i32,
    pub low_1_fps: i32,
    pub frametime_ms: f64,
    pub fresh: bool,
}

static DXGI_FPS_STARTED: AtomicBool = AtomicBool::new(false);
static DXGI_LAST_TOUCH_MS: AtomicU64 = AtomicU64::new(0);
static DXGI_FPS_LATEST: Lazy<Mutex<Option<(DxgiFpsSample, Instant)>>> =
    Lazy::new(|| Mutex::new(None));

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn is_primary_display_igpu() -> bool {
    unsafe { primary_display_is_igpu() }
}

unsafe fn primary_display_is_igpu() -> bool {
    // Use Win32 GDI EnumDisplayDevicesW (NEVER virtualized by DirectX UserGpuPreferences!)
    // so a stale GpuPreference=1; entry can NEVER trick Kibo into thinking a dGPU desktop is an iGPU.
    use windows::Win32::Graphics::Gdi::{
        EnumDisplayDevicesW, DISPLAY_DEVICEW, DISPLAY_DEVICE_ATTACHED_TO_DESKTOP,
        DISPLAY_DEVICE_PRIMARY_DEVICE,
    };

    let mut primary_str: Option<String> = None;
    let mut fallback_str: Option<String> = None;

    for idx in 0..16u32 {
        let mut dd = DISPLAY_DEVICEW {
            cb: std::mem::size_of::<DISPLAY_DEVICEW>() as u32,
            ..Default::default()
        };
        if !EnumDisplayDevicesW(PCWSTR::null(), idx, &mut dd, 0).as_bool() {
            break;
        }
        if (dd.StateFlags & DISPLAY_DEVICE_ATTACHED_TO_DESKTOP) == 0 {
            continue;
        }
        let dev_str = String::from_utf16_lossy(&dd.DeviceString)
            .trim_end_matches('\0')
            .to_lowercase();
        if (dd.StateFlags & DISPLAY_DEVICE_PRIMARY_DEVICE) != 0 {
            primary_str = Some(dev_str);
            break;
        }
        if fallback_str.is_none() {
            fallback_str = Some(dev_str);
        }
    }

    if let Some(name) = primary_str.or(fallback_str) {
        if name.contains("nvidia")
            || name.contains("geforce")
            || name.contains("rtx")
            || name.contains("gtx")
            || name.contains("quadro")
            || name.contains("radeon rx")
            || name.contains("arc a")
            || name.contains("arc b")
        {
            return false;
        }
        if name.contains("intel")
            || name.contains("uhd")
            || name.contains("iris")
            || name.contains("amd radeon(tm) graphics")
            || name.contains("amd radeon graphics")
            || name.contains("vega")
        {
            return true;
        }
    }
    false
}

unsafe fn create_primary_output_duplication() -> Option<(ID3D11Device, IDXGIOutputDuplication)> {
    let factory: IDXGIFactory1 = CreateDXGIFactory1().ok()?;
    // Target the monitor containing the foreground window first, then try every other desktop output
    let fg = GetForegroundWindow();
    let target_pt = if !fg.0.is_null() {
        let mut rc = RECT::default();
        if GetWindowRect(fg, &mut rc).is_ok() {
            ((rc.left + rc.right) / 2, (rc.top + rc.bottom) / 2)
        } else {
            (0, 0)
        }
    } else {
        (0, 0)
    };

    let mut preferred: Vec<(IDXGIAdapter, IDXGIOutput1)> = Vec::new();
    let mut others: Vec<(IDXGIAdapter, IDXGIOutput1)> = Vec::new();

    for adapter_idx in 0..8 {
        let Ok(adapter1) = factory.EnumAdapters1(adapter_idx) else {
            break;
        };
        let Ok(adapter) = adapter1.cast::<IDXGIAdapter>() else {
            continue;
        };
        for out_idx in 0..8 {
            let Ok(output) = adapter1.EnumOutputs(out_idx) else {
                break;
            };
            let Ok(desc) = output.GetDesc() else {
                continue;
            };
            if !desc.AttachedToDesktop.as_bool() {
                continue;
            }
            let Ok(output1) = output.cast::<IDXGIOutput1>() else {
                continue;
            };
            let r = desc.DesktopCoordinates;
            if target_pt.0 >= r.left
                && target_pt.0 < r.right
                && target_pt.1 >= r.top
                && target_pt.1 < r.bottom
            {
                preferred.push((adapter.clone(), output1));
            } else {
                others.push((adapter.clone(), output1));
            }
        }
    }

    preferred.extend(others);
    let feature_levels = [D3D_FEATURE_LEVEL_11_0];
    for (adapter, output1) in preferred {
        let mut device: Option<ID3D11Device> = None;
        if D3D11CreateDevice(
            &adapter,
            D3D_DRIVER_TYPE_UNKNOWN,
            None,
            D3D11_CREATE_DEVICE_BGRA_SUPPORT,
            Some(&feature_levels),
            D3D11_SDK_VERSION,
            Some(&mut device),
            None,
            None,
        )
        .is_ok()
        {
            if let Some(device) = device {
                if let Ok(dupl) = output1.DuplicateOutput(&device) {
                    return Some((device, dupl));
                }
            }
        }
    }
    None
}

/// Immediately drops any active DXGI Output Duplication session so Windows stays in Hardware
/// Independent Flip / DirectFlip with 0% GPU Copy overhead when Game HUD FPS is off or hidden.
pub fn stop_live_dxgi_fps() {
    DXGI_LAST_TOUCH_MS.store(0, Ordering::Relaxed);
    if let Ok(mut slot) = DXGI_FPS_LATEST.lock() {
        *slot = None;
    }
}

/// Official, non-admin, 100% anti-cheat safe DXGI Output Duplication FPS counter.
/// Measures real presented frames (including DirectFlip / Independent Flip / MPO games like Fortnite)
/// without reading a single pixel, and auto-sleeps with 0% overhead whenever the Game HUD is idle.
pub fn sample_live_dxgi_fps() -> Option<DxgiFpsSample> {
    DXGI_LAST_TOUCH_MS.store(now_epoch_ms(), Ordering::Relaxed);

    if !DXGI_FPS_STARTED.swap(true, Ordering::SeqCst) {
        std::thread::spawn(|| {
            let mut dupl_state: Option<(ID3D11Device, IDXGIOutputDuplication)> = None;
            let mut events: Vec<(Instant, u32, f64)> = Vec::with_capacity(256);
            let mut last_present_time: i64 = 0;
            let mut last_present_instant = Instant::now();
            let mut last_publish = Instant::now();

            loop {
                let last_touch = DXGI_LAST_TOUCH_MS.load(Ordering::Relaxed);
                let idle_ms = now_epoch_ms().saturating_sub(last_touch);
                if idle_ms > 3500 {
                    // HUD is off / not gaming: release DXGI resources completely for 0% overhead
                    if dupl_state.is_some() {
                        dupl_state = None;
                        events.clear();
                        last_present_time = 0;
                    }
                    std::thread::sleep(Duration::from_millis(450));
                    continue;
                }

                if dupl_state.is_none() {
                    dupl_state = unsafe { create_primary_output_duplication() };
                    last_present_time = 0;
                    last_present_instant = Instant::now();
                    events.clear();
                    if dupl_state.is_none() {
                        std::thread::sleep(Duration::from_millis(500));
                        continue;
                    }
                }

                let mut need_reset = false;
                if let Some((_, ref dupl)) = dupl_state {
                    let mut frame_info = DXGI_OUTDUPL_FRAME_INFO::default();
                    let mut desktop_res = None;
                    let res = unsafe { dupl.AcquireNextFrame(110, &mut frame_info, &mut desktop_res) };
                    match res {
                        Ok(()) => {
                            let now = Instant::now();
                            // Drop COM resource handle immediately without touching or copying any pixels
                            drop(desktop_res);
                            unsafe {
                                let _ = dupl.ReleaseFrame();
                            }

                            let has_new_present = (frame_info.LastPresentTime != 0
                                && frame_info.LastPresentTime != last_present_time)
                                || frame_info.AccumulatedFrames > 0;
                            if has_new_present {
                                let count = frame_info.AccumulatedFrames.max(1).min(60);
                                let dt_ms = if last_present_time != 0 {
                                    (now.duration_since(last_present_instant).as_secs_f64() * 1000.0)
                                        / (count as f64)
                                } else {
                                    0.0
                                };
                                if frame_info.LastPresentTime != 0 {
                                    last_present_time = frame_info.LastPresentTime;
                                } else {
                                    last_present_time = last_present_time.wrapping_add(1);
                                }
                                last_present_instant = now;
                                events.push((now, count, dt_ms));
                            }
                        }
                        Err(e) if e.code() == DXGI_ERROR_WAIT_TIMEOUT => {
                            // No new frame presented in the last 110ms
                            std::thread::sleep(Duration::from_millis(4));
                        }
                        Err(e) if e.code() == DXGI_ERROR_ACCESS_LOST => {
                            need_reset = true;
                        }
                        Err(_) => {
                            need_reset = true;
                        }
                    }
                }

                if need_reset {
                    dupl_state = None;
                    std::thread::sleep(Duration::from_millis(350));
                    continue;
                }

                let now = Instant::now();
                events.retain(|(ts, _, _)| now.duration_since(*ts) <= Duration::from_millis(1200));

                if last_publish.elapsed() >= Duration::from_millis(250) {
                    last_publish = now;
                    let total_frames: u32 = events.iter().map(|(_, c, _)| *c).sum();
                    if total_frames >= 2 {
                        let span_secs = events
                            .first()
                            .map(|(first_ts, _, _)| {
                                now.duration_since(*first_ts).as_secs_f64().clamp(0.25, 1.2)
                            })
                            .unwrap_or(1.0);
                        let raw_fps = ((total_frames as f64) / span_secs).clamp(1.0, 999.0);
                        let fps_i = raw_fps.round() as i32;
                        let ft_ms = ((1000.0 / raw_fps) * 10.0).round() / 10.0;

                        let mut valid_dts: Vec<f64> = events
                            .iter()
                            .map(|(_, _, dt)| *dt)
                            .filter(|dt| *dt > 0.5 && *dt < 250.0)
                            .collect();
                        let low_1 = if !valid_dts.is_empty() {
                            valid_dts.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
                            let p99_idx = ((valid_dts.len() as f64) * 0.99).floor() as usize;
                            let worst_ms = valid_dts[p99_idx.min(valid_dts.len() - 1)].max(1.0);
                            (1000.0 / worst_ms).round().clamp(1.0, raw_fps) as i32
                        } else {
                            fps_i
                        };

                        if let Ok(mut slot) = DXGI_FPS_LATEST.lock() {
                            *slot = Some((
                                DxgiFpsSample {
                                    fps: fps_i,
                                    low_1_fps: low_1,
                                    frametime_ms: ft_ms,
                                    fresh: true,
                                },
                                now,
                            ));
                        }
                    } else if total_frames <= 1 {
                        if let Ok(mut slot) = DXGI_FPS_LATEST.lock() {
                            // Mark idle if no real animation/game frames in > 1.2s
                            if let Some((ref mut sample, ts)) = *slot {
                                if now.duration_since(ts) > Duration::from_secs(2) {
                                    sample.fresh = false;
                                }
                            }
                        }
                    }
                }
            }
        });
    }

    DXGI_FPS_LATEST.lock().ok().and_then(|g| {
        g.as_ref().and_then(|(sample, ts)| {
            if ts.elapsed() <= Duration::from_secs(3) && sample.fresh {
                Some(sample.clone())
            } else {
                None
            }
        })
    })
}

pub fn get_foreground_info() -> ForegroundInfo {
    unsafe {
        let hwnd: HWND = GetForegroundWindow();
        if hwnd.0.is_null() {
            return ForegroundInfo {
                title: String::new(),
                proc_name: String::new(),
                class_name: String::new(),
                fullscreen: false,
                hwnd_raw: 0,
            };
        }

        let mut title_buf = [0u16; 512];
        let t_len = GetWindowTextW(hwnd, &mut title_buf);
        let title = if t_len > 0 {
            String::from_utf16_lossy(&title_buf[..t_len as usize])
        } else {
            String::new()
        };

        let mut cls_buf = [0u16; 128];
        let c_len = GetClassNameW(hwnd, &mut cls_buf);
        let class_name = if c_len > 0 {
            String::from_utf16_lossy(&cls_buf[..c_len as usize])
        } else {
            String::new()
        };

        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        let mut proc_name = String::new();
        if pid > 0 {
            if let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) {
                let mut path_buf = [0u16; 512];
                let mut size = path_buf.len() as u32;
                if QueryFullProcessImageNameW(
                    handle,
                    PROCESS_NAME_WIN32,
                    PWSTR(path_buf.as_mut_ptr()),
                    &mut size,
                )
                .is_ok()
                {
                    let full = String::from_utf16_lossy(&path_buf[..size as usize]);
                    if let Some(stem) = Path::new(&full).file_stem().and_then(|s| s.to_str()) {
                        proc_name = stem.to_string();
                    }
                }
                let _ = CloseHandle(handle);
            }
        }

        let fullscreen = is_true_fullscreen(hwnd, &proc_name, &class_name);

        ForegroundInfo {
            title,
            proc_name,
            class_name,
            fullscreen,
            hwnd_raw: hwnd.0 as isize,
        }
    }
}

unsafe fn is_true_fullscreen(hwnd: HWND, proc_name: &str, class_name: &str) -> bool {
    let p_lower = proc_name.to_lowercase();
    if matches!(
        p_lower.as_str(),
        "explorer"
            | "kibo"
            | "electron"
            | "searchhost"
            | "shellexperiencehost"
            | "startmenuexperiencehost"
            | "applicationframehost"
    ) {
        return false;
    }

    if matches!(
        class_name,
        "Progman"
            | "WorkerW"
            | "Shell_TrayWnd"
            | "Shell_SecondaryTrayWnd"
            | "NotifyIconOverflowWindow"
            | "TaskListThumbnailWnd"
            | "MultitaskingViewFrame"
            | "Windows.UI.Core.CoreWindow"
            | "ForegroundStaging"
            | "XamlExplorerHostIslandWindow"
    ) {
        return false;
    }

    let mut rect = RECT::default();
    if GetWindowRect(hwnd, &mut rect).is_err() {
        return false;
    }

    let hmon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
    let mut mi = MONITORINFO {
        cbSize: std::mem::size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    if !GetMonitorInfoW(hmon, &mut mi).as_bool() {
        return false;
    }

    let covers_monitor = rect.left <= mi.rcMonitor.left
        && rect.top <= mi.rcMonitor.top
        && rect.right >= mi.rcMonitor.right
        && rect.bottom >= mi.rcMonitor.bottom;
    if !covers_monitor {
        return false;
    }

    let style = GetWindowLongW(hwnd, GWL_STYLE) as u32;
    let has_caption = (style & WS_CAPTION.0) == WS_CAPTION.0;
    let quns_fs = SHQueryUserNotificationState()
        .map(|s| s == QUNS_RUNNING_D3D_FULL_SCREEN || s == QUNS_PRESENTATION_MODE)
        .unwrap_or(false);

    (!has_caption) || quns_fs
}

pub fn is_vk_down(vk: i32) -> bool {
    unsafe { (GetAsyncKeyState(vk) as u16 & 0x8000) != 0 }
}

/// Returns true if the foreground window is a PC game (known game binary or exclusive D3D fullscreen app).
/// Completely read-only Win32 query (zero injection, zero hooks, 100% anti-cheat safe).
pub fn is_game_foreground(info: &ForegroundInfo) -> bool {
    let p = info.proc_name.to_lowercase();
    if p.is_empty() {
        return false;
    }

    // Never classify browsers, editors, shell, or productivity tools as games
    if matches!(
        p.as_str(),
        "explorer"
            | "kibo"
            | "electron"
            | "chrome"
            | "msedge"
            | "firefox"
            | "brave"
            | "opera"
            | "vivaldi"
            | "arc"
            | "code"
            | "cursor"
            | "devenv"
            | "idea64"
            | "webstorm64"
            | "pycharm64"
            | "spotify"
            | "discord"
            | "slack"
            | "notion"
            | "figma"
            | "vlc"
            | "mpv"
            | "obs64"
            | "windowsterminal"
            | "powershell"
            | "pwsh"
            | "cmd"
            | "taskmgr"
            | "applicationframehost"
    ) {
        return false;
    }

    // Known popular PC games & engines
    let known_game_tokens = [
        "valorant",
        "cs2",
        "csgo",
        "fortnite",
        "sekiro",
        "tekken",
        "roblox",
        "league of legends",
        "r5apex",
        "overwatch",
        "rainbowsix",
        "gta5",
        "gtav",
        "rdr2",
        "eldenring",
        "minecraft",
        "dota2",
        "tslgame",
        "cod",
        "warzone",
        "osu!",
        "genshinimpact",
        "starrail",
        "cyberpunk2077",
        "bg3",
        "helldivers",
        "marvel",
        "deadlock",
        "rocketleague",
        "eafc",
        "fc24",
        "fc25",
        "fc26",
        "muck",
        "ghostoftsushima",
        "gow",
        "godofwar",
        "aimlab",
        "heartopia",
        "wewerehere",
        "froggy",
        "witcher3",
        "pubg",
        "destiny2",
        "warframe",
        "palworld",
        "lethal company",
        "among us",
        "stardew",
        "hollow_knight",
        "hades",
        "win64-shipping",
    ];
    if known_game_tokens.iter().any(|tok| p.contains(tok)) {
        return true;
    }

    // Check D3D exclusive fullscreen notification state or borderless fullscreen non-productivity app
    let quns_d3d = unsafe {
        SHQueryUserNotificationState()
            .map(|s| s == QUNS_RUNNING_D3D_FULL_SCREEN)
            .unwrap_or(false)
    };
    quns_d3d || info.fullscreen
}

/// Checks if any OTHER key (outside the configured hotkey combo) is currently pressed,
/// preventing multi-key shortcuts like Ctrl+Shift+T, Ctrl+Shift+V, or Ctrl+Shift+W from falsely firing Kibo.
pub fn is_any_extra_key_down(combo: &str) -> bool {
    let parts: Vec<String> = combo
        .split('+')
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty())
        .collect();

    let wants_win = parts.iter().any(|p| matches!(p.as_str(), "win" | "super" | "meta"));
    let wants_alt = parts.iter().any(|p| p == "alt");
    let wants_ctrl = parts.iter().any(|p| matches!(p.as_str(), "ctrl" | "control"));
    let wants_shift = parts.iter().any(|p| p == "shift");
    let wants_space = parts.iter().any(|p| p == "space");

    if !wants_win && (is_vk_down(VK_LWIN.0 as i32) || is_vk_down(VK_RWIN.0 as i32)) {
        return true;
    }
    if !wants_alt && is_vk_down(VK_MENU.0 as i32) {
        return true;
    }
    if !wants_ctrl && is_vk_down(VK_CONTROL.0 as i32) {
        return true;
    }
    if !wants_shift && is_vk_down(VK_SHIFT.0 as i32) {
        return true;
    }
    if !wants_space && is_vk_down(0x20) {
        return true;
    }

    let allowed_chars: Vec<i32> = parts
        .iter()
        .filter(|p| p.len() == 1)
        .map(|p| p.as_bytes()[0].to_ascii_uppercase() as i32)
        .collect();

    // Check A-Z, 0-9
    for vk in 0x30..=0x39 {
        if !allowed_chars.contains(&vk) && is_vk_down(vk) {
            return true;
        }
    }
    for vk in 0x41..=0x5A {
        if !allowed_chars.contains(&vk) && is_vk_down(vk) {
            return true;
        }
    }
    // Check common navigation/editing/function keys (Tab, Enter, Esc, Backspace, Delete, Arrows, F1-F12)
    let extra_vks = [
        0x08, 0x09, 0x0D, 0x1B, 0x25, 0x26, 0x27, 0x28, 0x2E, 0x70, 0x71, 0x72, 0x73, 0x74, 0x75,
        0x76, 0x77, 0x78, 0x79, 0x7A, 0x7B,
    ];
    for vk in extra_vks {
        if is_vk_down(vk) {
            return true;
        }
    }
    false
}

pub fn check_hotkey_combo(combo: &str) -> bool {
    let parts: Vec<String> = combo
        .split('+')
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    if parts.is_empty() {
        return false;
    }
    for part in parts {
        let down = match part.as_str() {
            "win" | "super" | "meta" => is_vk_down(VK_LWIN.0 as i32) || is_vk_down(VK_RWIN.0 as i32),
            "alt" => is_vk_down(VK_MENU.0 as i32),
            "ctrl" | "control" => is_vk_down(VK_CONTROL.0 as i32),
            "shift" => is_vk_down(VK_SHIFT.0 as i32),
            "space" => is_vk_down(0x20),
            s if s.len() == 1 => {
                let ch = s.as_bytes()[0].to_ascii_uppercase() as i32;
                is_vk_down(ch)
            }
            _ => false,
        };
        if !down {
            return false;
        }
    }
    true
}

fn with_audio_endpoint<T, F: FnOnce(&IAudioEndpointVolume) -> Result<T, String>>(f: F) -> Result<T, String> {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        let enumerator: IMMDeviceEnumerator =
            CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).map_err(|e| e.to_string())?;
        let device = enumerator
            .GetDefaultAudioEndpoint(eRender, eMultimedia)
            .map_err(|e| e.to_string())?;
        let vol: IAudioEndpointVolume = device
            .Activate(CLSCTX_ALL, None)
            .map_err(|e| e.to_string())?;
        f(&vol)
    }
}

pub fn get_system_volume_and_mute() -> (i32, bool) {
    with_audio_endpoint(|vol| unsafe {
        let scalar = vol.GetMasterVolumeLevelScalar().map_err(|e| e.to_string())?;
        let muted = vol.GetMute().map_err(|e| e.to_string())?.as_bool();
        Ok(((scalar * 100.0).round() as i32, muted))
    })
    .unwrap_or((50, false))
}

pub fn set_system_volume(level: i32) -> Result<i32, String> {
    let clamped = level.clamp(0, 100);
    with_audio_endpoint(|vol| unsafe {
        vol.SetMasterVolumeLevelScalar(clamped as f32 / 100.0, std::ptr::null())
            .map_err(|e| e.to_string())?;
        if clamped > 0 {
            let _ = vol.SetMute(BOOL(0), std::ptr::null());
        }
        Ok(clamped)
    })
}

pub fn set_system_mute(mute: bool) -> Result<bool, String> {
    with_audio_endpoint(|vol| unsafe {
        vol.SetMute(BOOL(if mute { 1 } else { 0 }), std::ptr::null())
            .map_err(|e| e.to_string())?;
        Ok(mute)
    })
}

/// Reliably elevates or demotes a Windows HWND via Win32 SetWindowPos(HWND_TOPMOST / HWND_NOTOPMOST).
pub fn force_window_topmost(hwnd_raw: isize, topmost: bool) {
    if hwnd_raw == 0 {
        return;
    }
    unsafe {
        let hwnd = HWND(hwnd_raw as *mut std::ffi::c_void);
        let z_after = if topmost { HWND_TOPMOST } else { HWND_NOTOPMOST };
        let _ = SetWindowPos(
            hwnd,
            z_after,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
        );
    }
}

/// Shows a previously hidden overlay HWND topmost WITHOUT stealing keyboard focus from the active app.
pub fn show_window_no_activate(hwnd_raw: isize) {
    if hwnd_raw == 0 {
        return;
    }
    unsafe {
        let hwnd = HWND(hwnd_raw as *mut std::ffi::c_void);
        let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        let _ = SetWindowPos(
            hwnd,
            HWND_TOPMOST,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW,
        );
    }
}

/// Atomically updates window position AND size in a single Win32 SetWindowPos call so the overlay
/// never flashes shifted to the left/right edge between separate move and resize operations.
pub fn set_window_rect_atomic(hwnd_raw: isize, x: i32, y: i32, w: i32, h: i32) {
    if hwnd_raw == 0 {
        return;
    }
    unsafe {
        let hwnd = HWND(hwnd_raw as *mut std::ffi::c_void);
        let _ = SetWindowPos(
            hwnd,
            HWND::default(),
            x,
            y,
            w,
            h,
            SWP_NOZORDER | SWP_NOACTIVATE,
        );
    }
}

fn process_name_for_pid(pid: u32) -> String {
    if pid == 0 {
        return String::new();
    }
    unsafe {
        if let Ok(hproc) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) {
            let mut path_buf = [0u16; 512];
            let mut path_len = path_buf.len() as u32;
            let name = if QueryFullProcessImageNameW(
                hproc,
                PROCESS_NAME_WIN32,
                PWSTR(path_buf.as_mut_ptr()),
                &mut path_len,
            )
            .is_ok()
            {
                let full = String::from_utf16_lossy(&path_buf[..path_len as usize]);
                Path::new(&full)
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or("")
                    .to_lowercase()
            } else {
                String::new()
            };
            let _ = CloseHandle(hproc);
            name
        } else {
            String::new()
        }
    }
}

fn build_media_app_tokens(source_hint: &str) -> Vec<String> {
    let low = source_hint.trim().to_lowercase();
    let mut tokens: Vec<String> = Vec::new();
    if low.contains("spotify") {
        tokens.push("spotify".into());
    } else if low.contains("chrome") {
        tokens.push("chrome".into());
    } else if low.contains("msedge") || low.contains("edge") {
        tokens.push("msedge".into());
        tokens.push("edge".into());
    } else if low.contains("brave") {
        tokens.push("brave".into());
    } else if low.contains("firefox") {
        tokens.push("firefox".into());
    } else if low.contains("opera") {
        tokens.push("opera".into());
    } else if low.contains("vivaldi") {
        tokens.push("vivaldi".into());
    } else if low.contains("arc") {
        tokens.push("arc".into());
    } else if low.contains("vlc") {
        tokens.push("vlc".into());
    } else if low.contains("mpv") {
        tokens.push("mpv".into());
    } else if low.contains("zune") || low.contains("media.player") || low.contains("wmplayer") {
        tokens.push("microsoft.media.player".into());
        tokens.push("music.ui".into());
        tokens.push("wmplayer".into());
    } else if low.contains("apple") || low.contains("itunes") {
        tokens.push("applemusic".into());
        tokens.push("itunes".into());
    } else if low.contains("tidal") {
        tokens.push("tidal".into());
    } else if low.contains("foobar") {
        tokens.push("foobar2000".into());
    } else if low.contains("musicbee") {
        tokens.push("musicbee".into());
    } else if low.contains("netflix") {
        tokens.push("netflix".into());
        tokens.push("wwahost".into());
        tokens.push("msedge".into());
        tokens.push("chrome".into());
    } else if !low.is_empty() && low != "media player" {
        let stem = low
            .split(|c: char| c == '!' || c == '\\' || c == '/' || c == ' ' || c == '.')
            .find(|seg| seg.len() >= 3 && *seg != "exe" && *seg != "com")
            .unwrap_or(&low);
        tokens.push(stem.to_string());
    }
    tokens
}

fn pretty_app_label(proc_low: &str) -> String {
    match proc_low {
        "spotify" => "Spotify".into(),
        "chrome" => "Chrome".into(),
        "msedge" => "Edge".into(),
        "brave" => "Brave".into(),
        "firefox" => "Firefox".into(),
        "opera" => "Opera".into(),
        "vivaldi" => "Vivaldi".into(),
        "arc" => "Arc".into(),
        "vlc" => "VLC".into(),
        "applemusic" => "Apple Music".into(),
        "itunes" => "iTunes".into(),
        "tidal" => "TIDAL".into(),
        other if !other.is_empty() => {
            let mut c = other.chars();
            match c.next() {
                None => "Media".into(),
                Some(f) => f.to_uppercase().collect::<String>() + c.as_str(),
            }
        }
        _ => "Media".into(),
    }
}

fn find_matching_media_sessions(source_hint: &str) -> Vec<(ISimpleAudioVolume, String, bool)> {
    let tokens = build_media_app_tokens(source_hint);
    let mut name_matches: Vec<(ISimpleAudioVolume, String, bool)> = Vec::new();
    let mut active_fallback: Vec<(ISimpleAudioVolume, String, String)> = Vec::new();

    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        let Ok(enumerator): Result<IMMDeviceEnumerator, _> =
            CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)
        else {
            return Vec::new();
        };
        let Ok(device) = enumerator.GetDefaultAudioEndpoint(eRender, eMultimedia) else {
            return Vec::new();
        };
        let Ok(mgr): Result<IAudioSessionManager2, _> = device.Activate(CLSCTX_ALL, None) else {
            return Vec::new();
        };
        let Ok(session_enum) = mgr.GetSessionEnumerator() else {
            return Vec::new();
        };
        let Ok(count) = session_enum.GetCount() else {
            return Vec::new();
        };

        for idx in 0..count {
            let Ok(ctrl) = session_enum.GetSession(idx) else {
                continue;
            };
            let Ok(ctrl2) = ctrl.cast::<IAudioSessionControl2>() else {
                continue;
            };
            if ctrl2.IsSystemSoundsSession() == S_OK {
                continue;
            }
            let pid = ctrl2.GetProcessId().unwrap_or(0);
            if pid == 0 {
                continue;
            }
            let proc_name = process_name_for_pid(pid);
            if proc_name.is_empty() || proc_name == "kibo" {
                continue;
            }
            let is_active = ctrl.GetState().map(|s| s == AudioSessionStateActive).unwrap_or(false);
            let Ok(vol) = ctrl.cast::<ISimpleAudioVolume>() else {
                continue;
            };

            let matched_hint = !tokens.is_empty()
                && tokens.iter().any(|tok| proc_name.contains(tok.as_str()));

            if matched_hint {
                name_matches.push((vol, pretty_app_label(&proc_name), is_active));
            } else if is_active
                && !matches!(
                    proc_name.as_str(),
                    "discord" | "teams" | "ms-teams" | "zoom" | "slack" | "obs64"
                )
            {
                active_fallback.push((vol, pretty_app_label(&proc_name), proc_name));
            }
        }
    }

    if !name_matches.is_empty() {
        name_matches
    } else if let Some((_, _, first_proc)) = active_fallback.first() {
        let target_proc = first_proc.clone();
        active_fallback
            .into_iter()
            .filter(|(_, _, p)| *p == target_proc)
            .map(|(vol, label, _)| (vol, label, true))
            .collect()
    } else {
        Vec::new()
    }
}

/// Reads the per-application volume & mute state for the currently playing media app (Spotify, Chrome, Edge, etc.).
pub fn get_app_media_volume(source_hint: &str) -> Option<(i32, bool, String)> {
    let sessions = find_matching_media_sessions(source_hint);
    let chosen = sessions
        .iter()
        .find(|(_, _, active)| *active)
        .or_else(|| sessions.first())?;
    unsafe {
        let scalar = chosen.0.GetMasterVolume().ok()?;
        let muted = chosen.0.GetMute().ok()?.as_bool();
        Some(((scalar * 100.0).round() as i32, muted, chosen.1.clone()))
    }
}

/// Sets per-application volume ONLY on the playing media app (leaves games, Discord, and system volume untouched).
pub fn set_app_media_volume(source_hint: &str, level: i32) -> Result<(i32, String), String> {
    let clamped = level.clamp(0, 100);
    let sessions = find_matching_media_sessions(source_hint);
    if sessions.is_empty() {
        return Err("No active media audio session found".into());
    }
    let label = sessions[0].1.clone();
    unsafe {
        for (vol, _, _) in &sessions {
            let _ = vol.SetMasterVolume(clamped as f32 / 100.0, std::ptr::null());
            if clamped > 0 {
                let _ = vol.SetMute(BOOL(0), std::ptr::null());
            }
        }
    }
    Ok((clamped, label))
}

/// Sets per-application mute ONLY on the playing media app.
pub fn set_app_media_mute(source_hint: &str, mute: bool) -> Result<(bool, String), String> {
    let sessions = find_matching_media_sessions(source_hint);
    if sessions.is_empty() {
        return Err("No active media audio session found".into());
    }
    let label = sessions[0].1.clone();
    unsafe {
        for (vol, _, _) in &sessions {
            let _ = vol.SetMute(BOOL(if mute { 1 } else { 0 }), std::ptr::null());
        }
    }
    Ok((mute, label))
}

fn send_vk_tap(vk: VIRTUAL_KEY) {
    unsafe {
        let inputs = [
            INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: vk,
                        ..Default::default()
                    },
                },
            },
            INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: vk,
                        dwFlags: KEYEVENTF_KEYUP,
                        ..Default::default()
                    },
                },
            },
        ];
        SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
    }
}

pub fn send_media_key(action: &str) {
    match action.to_lowercase().as_str() {
        "playpause" | "play" | "pause" | "toggle" => send_vk_tap(VK_MEDIA_PLAY_PAUSE),
        "next" => send_vk_tap(VK_MEDIA_NEXT_TRACK),
        "prev" | "previous" => send_vk_tap(VK_MEDIA_PREV_TRACK),
        _ => {}
    }
}

pub fn send_ctrl_key(vk_code: u16) {
    unsafe {
        let vk = VIRTUAL_KEY(vk_code);
        let inputs = [
            INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: VK_CONTROL,
                        ..Default::default()
                    },
                },
            },
            INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: vk,
                        ..Default::default()
                    },
                },
            },
            INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: vk,
                        dwFlags: KEYEVENTF_KEYUP,
                        ..Default::default()
                    },
                },
            },
            INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: VK_CONTROL,
                        dwFlags: KEYEVENTF_KEYUP,
                        ..Default::default()
                    },
                },
            },
        ];
        SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
    }
}

pub fn send_ctrl_v(press_enter: bool) {
    unsafe {
        let vk_v = VIRTUAL_KEY(0x56);
        let inputs = [
            INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: VK_CONTROL,
                        ..Default::default()
                    },
                },
            },
            INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: vk_v,
                        ..Default::default()
                    },
                },
            },
            INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: vk_v,
                        dwFlags: KEYEVENTF_KEYUP,
                        ..Default::default()
                    },
                },
            },
            INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: VK_CONTROL,
                        dwFlags: KEYEVENTF_KEYUP,
                        ..Default::default()
                    },
                },
            },
        ];
        SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
        if press_enter {
            std::thread::sleep(std::time::Duration::from_millis(55));
            send_vk_tap(VK_RETURN);
        }
    }
}

/// Moves the pointer via real SendInput(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK)
/// so WinUI 3 / DirectInk (Windows 11 Paint), Chromium, Electron, and canvases receive genuine pointer-move events.
fn send_mouse_move_abs(x: i32, y: i32) {
    unsafe {
        let mut vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
        let mut vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
        let mut vw = GetSystemMetrics(SM_CXVIRTUALSCREEN);
        let mut vh = GetSystemMetrics(SM_CYVIRTUALSCREEN);
        if vw <= 1 || vh <= 1 {
            vx = 0;
            vy = 0;
            vw = GetSystemMetrics(SM_CXSCREEN).max(2);
            vh = GetSystemMetrics(SM_CYSCREEN).max(2);
        }
        let abs_x = (((x - vx) as f64) * 65535.0 / ((vw - 1).max(1) as f64)).round() as i32;
        let abs_y = (((y - vy) as f64) * 65535.0 / ((vh - 1).max(1) as f64)).round() as i32;
        let mv = INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx: abs_x,
                    dy: abs_y,
                    dwFlags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                    ..Default::default()
                },
            },
        };
        SendInput(&[mv], std::mem::size_of::<INPUT>() as i32);
    }
}

pub fn mouse_move(x: i32, y: i32) {
    send_mouse_move_abs(x, y);
}

pub fn mouse_scroll(x: Option<i32>, y: Option<i32>, delta_clicks: i32) {
    unsafe {
        if let (Some(cx), Some(cy)) = (x, y) {
            let _ = SetCursorPos(cx, cy);
        }
        let wheel_delta = delta_clicks.clamp(-12, 12) * 120;
        let input = INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    mouseData: wheel_delta as u32,
                    dwFlags: MOUSEEVENTF_WHEEL,
                    ..Default::default()
                },
            },
        };
        SendInput(&[input], std::mem::size_of::<INPUT>() as i32);
    }
}

fn parse_vk_token(tok: &str) -> Option<u16> {
    let t = tok.trim().to_lowercase();
    match t.as_str() {
        "ctrl" | "control" => Some(0x11),
        "alt" | "option" | "menu" => Some(0x12),
        "shift" => Some(0x10),
        "win" | "super" | "meta" | "cmd" | "command" => Some(0x5B),
        "enter" | "return" => Some(0x0D),
        "esc" | "escape" => Some(0x1B),
        "tab" => Some(0x09),
        "space" | "spacebar" => Some(0x20),
        "backspace" | "back" => Some(0x08),
        "delete" | "del" => Some(0x2E),
        "up" | "arrowup" => Some(0x26),
        "down" | "arrowdown" => Some(0x28),
        "left" | "arrowleft" => Some(0x25),
        "right" | "arrowright" => Some(0x27),
        "home" => Some(0x24),
        "end" => Some(0x23),
        "pageup" | "pgup" => Some(0x21),
        "pagedown" | "pgdn" => Some(0x22),
        "f1" => Some(0x70),
        "f2" => Some(0x71),
        "f3" => Some(0x72),
        "f4" => Some(0x73),
        "f5" => Some(0x74),
        "f6" => Some(0x75),
        "f7" => Some(0x76),
        "f8" => Some(0x77),
        "f9" => Some(0x78),
        "f10" => Some(0x79),
        "f11" => Some(0x7A),
        "f12" => Some(0x7B),
        s if s.len() == 1 => {
            let b = s.as_bytes()[0].to_ascii_uppercase();
            if b.is_ascii_alphanumeric() {
                Some(b as u16)
            } else {
                None
            }
        }
        _ => None,
    }
}

pub fn press_shortcut(combo: &str) -> bool {
    let low = combo.trim().to_lowercase();
    // Hard safety guard: never send Alt+F4 when Kibo itself has focus!
    if low.contains("alt") && low.contains("f4") {
        let fg = get_foreground_info();
        if fg.proc_name.eq_ignore_ascii_case("kibo") {
            return false;
        }
    }
    let vks: Vec<u16> = combo
        .split('+')
        .filter_map(parse_vk_token)
        .collect();
    if vks.is_empty() {
        return false;
    }
    unsafe {
        let mut downs: Vec<INPUT> = Vec::with_capacity(vks.len());
        for &vk in &vks {
            downs.push(INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: VIRTUAL_KEY(vk),
                        ..Default::default()
                    },
                },
            });
        }
        SendInput(&downs, std::mem::size_of::<INPUT>() as i32);
        std::thread::sleep(Duration::from_millis(30));

        let mut ups: Vec<INPUT> = Vec::with_capacity(vks.len());
        for &vk in vks.iter().rev() {
            ups.push(INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: VIRTUAL_KEY(vk),
                        dwFlags: KEYEVENTF_KEYUP,
                        ..Default::default()
                    },
                },
            });
        }
        SendInput(&ups, std::mem::size_of::<INPUT>() as i32);
    }
    true
}

pub fn is_shell_or_desktop_window(proc_name: &str, class_name: &str) -> bool {
    let pl = proc_name.trim().to_lowercase();
    if matches!(
        pl.as_str(),
        "kibo"
            | "searchhost"
            | "startmenuexperiencehost"
            | "shellexperiencehost"
            | "textinputhost"
            | "lockapp"
            | "dwm"
    ) {
        return true;
    }
    if matches!(
        class_name,
        "Progman"
            | "WorkerW"
            | "Shell_TrayWnd"
            | "Shell_SecondaryTrayWnd"
            | "NotifyIconOverflowWindow"
            | "Windows.UI.Core.CoreWindow"
    ) && matches!(pl.as_str(), "explorer" | "searchhost" | "shellexperiencehost" | "startmenuexperiencehost" | "")
    {
        return true;
    }
    if pl == "explorer" && class_name != "CabinetWClass" {
        return true;
    }
    false
}

fn is_window_cloaked(hwnd: HWND) -> bool {
    unsafe {
        let mut cloaked: u32 = 0;
        let hr = DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            &mut cloaked as *mut u32 as *mut std::ffi::c_void,
            std::mem::size_of::<u32>() as u32,
        );
        hr.is_ok() && cloaked != 0
    }
}

fn is_window_still_open(hwnd: HWND) -> bool {
    unsafe {
        IsWindow(hwnd).as_bool() && IsWindowVisible(hwnd).as_bool() && !is_window_cloaked(hwnd)
    }
}

fn normalize_app_aliases(query: &str) -> Vec<String> {
    let q = query
        .trim()
        .to_lowercase()
        .replace("the ", "")
        .replace(" window", "")
        .replace(" app", "")
        .replace(" application", "")
        .replace(" dialog", "")
        .replace(" popup", "")
        .trim()
        .to_string();
    let mut tokens = vec![q.clone()];
    match q.as_str() {
        "task manager" | "taskmanager" | "taskmgr" => {
            tokens.push("taskmgr".into());
            tokens.push("task manager".into());
        }
        "vs code" | "vscode" | "visual studio code" => {
            tokens.push("code".into());
            tokens.push("visual studio code".into());
        }
        "google chrome" | "chrome" | "chrome profile picker" | "who's using chrome" => {
            tokens.push("chrome".into());
            tokens.push("google chrome".into());
        }
        "microsoft edge" | "edge" => {
            tokens.push("msedge".into());
            tokens.push("edge".into());
        }
        "brave" | "brave browser" => tokens.push("brave".into()),
        "firefox" | "mozilla firefox" => tokens.push("firefox".into()),
        "opera" | "opera gx" => tokens.push("opera".into()),
        "file explorer" | "explorer" | "files" => tokens.push("explorer".into()),
        "whatsapp" | "whats app" => tokens.push("whatsapp".into()),
        "telegram" => tokens.push("telegram".into()),
        "discord" => tokens.push("discord".into()),
        "spotify" => tokens.push("spotify".into()),
        "notepad" => tokens.push("notepad".into()),
        "paint" | "ms paint" | "mspaint" => {
            tokens.push("mspaint".into());
            tokens.push("paint".into());
        }
        "calculator" | "calc" => {
            tokens.push("calculator".into());
            tokens.push("calculatorapp".into());
        }
        "settings" | "windows settings" => {
            tokens.push("settings".into());
            tokens.push("systemsettings".into());
        }
        "terminal" | "windows terminal" | "powershell" | "cmd" | "command prompt" => {
            tokens.push("windowsterminal".into());
            tokens.push("powershell".into());
            tokens.push("cmd".into());
            tokens.push("terminal".into());
        }
        "steam" => tokens.push("steam".into()),
        "epic" | "epic games" | "epic games launcher" => {
            tokens.push("epicgameslauncher".into());
            tokens.push("epic games".into());
        }
        "obs" | "obs studio" => {
            tokens.push("obs64".into());
            tokens.push("obs".into());
        }
        "figma" => tokens.push("figma".into()),
        "antigravity" => tokens.push("antigravity".into()),
        _ => {
            // Also include meaningful individual words (e.g. "google chrome profile" -> "chrome")
            for w in q.split(|c: char| !c.is_alphanumeric()) {
                if w.len() >= 4
                    && !matches!(
                        w,
                        "close" | "open" | "this" | "that" | "please" | "profile" | "picker" | "screen"
                    )
                {
                    tokens.push(w.to_string());
                }
            }
        }
    }
    tokens
}

struct EnumWinEntry {
    hwnd: isize,
    pid: u32,
    title: String,
    proc_name: String,
    minimized: bool,
}

fn list_visible_windows() -> Vec<EnumWinEntry> {
    unsafe extern "system" fn enum_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
        if !IsWindowVisible(hwnd).as_bool() || is_window_cloaked(hwnd) {
            return BOOL(1);
        }
        let ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        if (ex_style & WS_EX_TOOLWINDOW.0) != 0 {
            return BOOL(1);
        }
        let mut rect = RECT::default();
        if GetWindowRect(hwnd, &mut rect).is_ok() {
            let w = rect.right - rect.left;
            let h = rect.bottom - rect.top;
            if !IsIconic(hwnd).as_bool() && (w < 40 || h < 40) {
                return BOOL(1);
            }
        }
        let mut title_buf = [0u16; 256];
        let tlen = GetWindowTextW(hwnd, &mut title_buf);
        if tlen <= 0 {
            return BOOL(1);
        }
        let title = String::from_utf16_lossy(&title_buf[..tlen as usize]).trim().to_string();
        if title.is_empty() {
            return BOOL(1);
        }
        let mut class_buf = [0u16; 128];
        let clen = GetClassNameW(hwnd, &mut class_buf);
        let class_name = if clen > 0 {
            String::from_utf16_lossy(&class_buf[..clen as usize])
        } else {
            String::new()
        };
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        let proc_name = process_name_for_pid(pid);
        if is_shell_or_desktop_window(&proc_name, &class_name) {
            return BOOL(1);
        }
        let minimized = IsIconic(hwnd).as_bool();
        let list = &mut *(lparam.0 as *mut Vec<EnumWinEntry>);
        list.push(EnumWinEntry {
            hwnd: hwnd.0 as isize,
            pid,
            title,
            proc_name,
            minimized,
        });
        BOOL(1)
    }

    let mut entries: Vec<EnumWinEntry> = Vec::new();
    unsafe {
        let _ = EnumWindows(Some(enum_cb), LPARAM(&mut entries as *mut _ as isize));
    }
    entries
}

/// Returns the front-most visible (non-minimized, non-shell, non-Kibo) desktop application HWND.
pub fn get_top_visible_app_hwnd() -> isize {
    let wins = list_visible_windows();
    wins.iter()
        .find(|w| !w.minimized)
        .or_else(|| wins.first())
        .map(|w| w.hwnd)
        .unwrap_or(0)
}

/// Launches an executable, shortcut (.lnk), URL, URI protocol, or document via native Win32 ShellExecuteW.
/// Returns true ONLY when Windows actually accepts and launches the target (> 32).
pub fn shell_open(target: &str) -> bool {
    let trimmed = target.trim();
    if trimmed.is_empty() {
        return false;
    }
    let verb = to_wide("open");
    let file = to_wide(trimmed);
    unsafe {
        let hinst = ShellExecuteW(
            HWND::default(),
            PCWSTR(verb.as_ptr()),
            PCWSTR(file.as_ptr()),
            PCWSTR::null(),
            PCWSTR::null(),
            SW_SHOWNORMAL,
        );
        (hinst.0 as isize) > 32
    }
}

/// Reliably restores and raises a window above all others on Windows 11, bypassing background
/// foreground-lock throttling via AttachThreadInput + BringWindowToTop + topmost Z-order bump.
fn force_bring_window_to_front(hwnd: HWND) {
    unsafe {
        if IsIconic(hwnd).as_bool() {
            let _ = ShowWindow(hwnd, SW_RESTORE);
        } else {
            let _ = ShowWindow(hwnd, SW_SHOW);
        }

        let cur_tid = GetCurrentThreadId();
        let fg_hwnd = GetForegroundWindow();
        let fg_tid = if !fg_hwnd.0.is_null() {
            GetWindowThreadProcessId(fg_hwnd, None)
        } else {
            0
        };
        let target_tid = GetWindowThreadProcessId(hwnd, None);

        let attached_fg = fg_tid != 0 && fg_tid != cur_tid && AttachThreadInput(cur_tid, fg_tid, true).as_bool();
        let attached_tgt =
            target_tid != 0 && target_tid != cur_tid && target_tid != fg_tid && AttachThreadInput(cur_tid, target_tid, true).as_bool();

        let _ = BringWindowToTop(hwnd);
        let _ = SetForegroundWindow(hwnd);

        // If Windows still held foreground lock, momentarily lift Z-order so the window pops visibly to front
        if GetForegroundWindow() != hwnd {
            let _ = SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE);
            let _ = SetWindowPos(hwnd, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE);
            let _ = SetForegroundWindow(hwnd);
        }

        if attached_tgt {
            let _ = AttachThreadInput(cur_tid, target_tid, false);
        }
        if attached_fg {
            let _ = AttachThreadInput(cur_tid, fg_tid, false);
        }
    }
}

/// Brings a visible non-Kibo desktop window matching `query` (by app name or title) to the foreground.
pub fn focus_window_by_name(query: &str) -> Result<String, String> {
    let tokens = normalize_app_aliases(query);
    if tokens.iter().all(|t| t.is_empty()) {
        return Err("Missing app or window name".into());
    }
    let wins = list_visible_windows();
    let matched = wins.into_iter().find(|w| {
        let pl = w.proc_name.to_lowercase();
        let tl = w.title.to_lowercase();
        tokens
            .iter()
            .any(|tok| !tok.is_empty() && (pl == *tok || pl.contains(tok) || tl.contains(tok)))
    });

    let Some(target) = matched else {
        return Err(format!("No open window found matching \"{}\"", query));
    };

    let hwnd = HWND(target.hwnd as *mut std::ffi::c_void);
    force_bring_window_to_front(hwnd);
    Ok(target.title)
}

/// Reliably minimizes, maximizes, restores, or minimizes-all real desktop windows (never touches Kibo/shell)
/// and verifies that minimize actually took effect.
pub fn manage_window_state(query: &str, action: &str, fallback_hwnd: isize) -> Result<String, String> {
    let act = action.trim().to_lowercase();
    let q = query.trim().to_lowercase();
    let wins = list_visible_windows();

    let is_all = act == "minimize_all"
        || (act == "minimize" && matches!(q.as_str(), "all" | "everything" | "all windows" | "desktop"));

    if is_all {
        let mut count = 0usize;
        for w in wins.iter().filter(|w| !w.minimized) {
            let hwnd = HWND(w.hwnd as *mut std::ffi::c_void);
            unsafe {
                let _ = ShowWindow(hwnd, SW_MINIMIZE);
                if !IsIconic(hwnd).as_bool() {
                    let _ = PostMessageW(hwnd, WM_SYSCOMMAND, WPARAM(SC_MINIMIZE as usize), LPARAM(0));
                }
            }
            count += 1;
        }
        if count == 0 {
            return Err("No open windows to minimize.".into());
        }
        return Ok(format!("{} windows", count));
    }

    let is_active_alias = q.is_empty()
        || matches!(
            q.as_str(),
            "active"
                | "active window"
                | "current"
                | "current window"
                | "current app"
                | "this"
                | "this window"
                | "this app"
                | "it"
                | "that"
                | "that window"
                | "window"
                | "front"
                | "front window"
                | "focused"
                | "focused window"
        );

    let targets: Vec<&EnumWinEntry> = if is_active_alias {
        let fg = get_foreground_info();
        if fg.hwnd_raw != 0 && !is_shell_or_desktop_window(&fg.proc_name, &fg.class_name) {
            if let Some(entry) = wins.iter().find(|w| w.hwnd == fg.hwnd_raw) {
                vec![entry]
            } else {
                wins.iter().find(|w| !w.minimized).into_iter().collect()
            }
        } else if fallback_hwnd != 0 {
            if let Some(entry) = wins.iter().find(|w| w.hwnd == fallback_hwnd && !w.minimized) {
                vec![entry]
            } else {
                wins.iter().find(|w| !w.minimized).into_iter().collect()
            }
        } else {
            wins.iter().find(|w| !w.minimized).into_iter().collect()
        }
    } else {
        let tokens = normalize_app_aliases(query);
        wins.iter()
            .filter(|w| {
                let pl = w.proc_name.to_lowercase();
                let tl = w.title.to_lowercase();
                tokens
                    .iter()
                    .any(|tok| !tok.is_empty() && (pl == *tok || pl.contains(tok) || tl.contains(tok)))
            })
            .collect()
    };

    if targets.is_empty() {
        return Err(format!(
            "Could not find an open window matching \"{}\".",
            if query.trim().is_empty() { "active" } else { query }
        ));
    }

    let first_title = targets[0].title.clone();

    match act.as_str() {
        "minimize" => {
            for w in &targets {
                let hwnd = HWND(w.hwnd as *mut std::ffi::c_void);
                unsafe {
                    let _ = ShowWindow(hwnd, SW_MINIMIZE);
                    let _ = PostMessageW(hwnd, WM_SYSCOMMAND, WPARAM(SC_MINIMIZE as usize), LPARAM(0));
                }
            }
            for _ in 0..6 {
                std::thread::sleep(Duration::from_millis(45));
                let any_visible_unminimized = targets.iter().any(|w| {
                    let hwnd = HWND(w.hwnd as *mut std::ffi::c_void);
                    unsafe {
                        IsWindow(hwnd).as_bool()
                            && IsWindowVisible(hwnd).as_bool()
                            && !IsIconic(hwnd).as_bool()
                    }
                });
                if !any_visible_unminimized {
                    return Ok(first_title);
                }
            }
            Err(format!(
                "Windows blocked minimizing \"{}\" (it may require Administrator permissions).",
                first_title
            ))
        }
        "maximize" => {
            let hwnd = HWND(targets[0].hwnd as *mut std::ffi::c_void);
            force_bring_window_to_front(hwnd);
            unsafe {
                let _ = ShowWindow(hwnd, SW_MAXIMIZE);
                let _ = PostMessageW(hwnd, WM_SYSCOMMAND, WPARAM(SC_MAXIMIZE as usize), LPARAM(0));
            }
            Ok(first_title)
        }
        "restore" | "unmaximize" => {
            let hwnd = HWND(targets[0].hwnd as *mut std::ffi::c_void);
            unsafe {
                let _ = ShowWindow(hwnd, SW_RESTORE);
                let _ = PostMessageW(hwnd, WM_SYSCOMMAND, WPARAM(SC_RESTORE as usize), LPARAM(0));
            }
            force_bring_window_to_front(hwnd);
            Ok(first_title)
        }
        _ => Err(format!("Unsupported window action \"{}\"", action)),
    }
}

fn close_matched_windows_verified(targets: &[EnumWinEntry]) -> Result<String, String> {
    if targets.is_empty() {
        return Err("No matching open window to close".into());
    }
    let first_title = targets[0].title.clone();

    // Step 1: Polite Win32 close via SC_CLOSE (exact same message as clicking the titlebar [X])
    for w in targets {
        unsafe {
            let hwnd = HWND(w.hwnd as *mut std::ffi::c_void);
            let _ = PostMessageW(hwnd, WM_SYSCOMMAND, WPARAM(SC_CLOSE as usize), LPARAM(0));
        }
    }

    // Step 2: Poll up to 200ms; if still open, send WM_CLOSE and poll another 250ms
    for _ in 0..4 {
        std::thread::sleep(Duration::from_millis(50));
        if !targets.iter().any(|w| is_window_still_open(HWND(w.hwnd as *mut std::ffi::c_void))) {
            return Ok(first_title);
        }
    }

    for w in targets {
        let hwnd = HWND(w.hwnd as *mut std::ffi::c_void);
        if is_window_still_open(hwnd) {
            unsafe {
                let _ = PostMessageW(hwnd, WM_CLOSE, WPARAM(0), LPARAM(0));
            }
        }
    }

    for _ in 0..5 {
        std::thread::sleep(Duration::from_millis(50));
        if !targets.iter().any(|w| is_window_still_open(HWND(w.hwnd as *mut std::ffi::c_void))) {
            return Ok(first_title);
        }
    }

    // Step 3: Still visibly open -> escalate cleanly by exact PID (never killing explorer/kibo/UWP host)
    let mut killed_pids: Vec<u32> = Vec::new();
    for w in targets {
        let hwnd = HWND(w.hwnd as *mut std::ffi::c_void);
        if !is_window_still_open(hwnd) {
            continue;
        }
        let pl = w.proc_name.to_lowercase();
        if w.pid == 0
            || killed_pids.contains(&w.pid)
            || matches!(
                pl.as_str(),
                "explorer"
                    | "kibo"
                    | "applicationframehost"
                    | "csrss"
                    | "wininit"
                    | "services"
                    | "lsass"
                    | "dwm"
                    | "svchost"
                    | "system"
            )
        {
            continue;
        }
        killed_pids.push(w.pid);
        use std::os::windows::process::CommandExt;
        let _ = std::process::Command::new("taskkill")
            .args(["/F", "/PID", &w.pid.to_string()])
            .creation_flags(0x08000000)
            .output();
    }

    // Step 4: Final truth check - NEVER claim success if the window is still on screen!
    std::thread::sleep(Duration::from_millis(160));
    let still_open_win = targets.iter().find(|w| {
        let hwnd = HWND(w.hwnd as *mut std::ffi::c_void);
        is_window_still_open(hwnd)
    });

    if let Some(stubborn) = still_open_win {
        return Err(format!(
            "Windows blocked closing \"{}\" (it may require Administrator permissions or have an unsaved prompt).",
            stubborn.title
        ));
    }

    Ok(first_title)
}

/// Safely closes a matching non-Kibo desktop window and VERIFIES it actually disappeared.
pub fn close_window_or_app(query: &str, fallback_hwnd: isize) -> Result<String, String> {
    let q = query.trim().to_lowercase();
    if matches!(
        q.as_str(),
        "kibo" | "csrss" | "wininit" | "services" | "lsass" | "dwm" | "svchost" | "system"
    ) {
        return Err("Refused to close protected system process".into());
    }

    let wins = list_visible_windows();

    let is_active_alias = q.is_empty()
        || matches!(
            q.as_str(),
            "active"
                | "active window"
                | "current"
                | "current window"
                | "current app"
                | "this"
                | "this window"
                | "this app"
                | "it"
                | "that"
                | "that window"
                | "window"
                | "front"
                | "front window"
                | "focused"
                | "focused window"
                | "popup"
                | "dialog"
        );

    if is_active_alias {
        // 1. Live foreground window if it is a real non-shell app
        let fg = get_foreground_info();
        if fg.hwnd_raw != 0 && !is_shell_or_desktop_window(&fg.proc_name, &fg.class_name) {
            if let Some(entry) = wins.iter().find(|w| w.hwnd == fg.hwnd_raw) {
                return close_matched_windows_verified(std::slice::from_ref(entry));
            }
        }
        // 2. Last tracked non-Kibo/non-shell window if still open
        if fallback_hwnd != 0 {
            if let Some(entry) = wins.iter().find(|w| w.hwnd == fallback_hwnd && !w.minimized) {
                return close_matched_windows_verified(std::slice::from_ref(entry));
            }
        }
        // 3. Top-most visible non-minimized window in Z-order (what user is visibly looking at!)
        if let Some(top) = wins.iter().find(|w| !w.minimized) {
            return close_matched_windows_verified(std::slice::from_ref(top));
        }
        return Err("No open application window found to close.".into());
    }

    let tokens = normalize_app_aliases(query);
    let matches_list: Vec<EnumWinEntry> = wins
        .into_iter()
        .filter(|w| {
            let pl = w.proc_name.to_lowercase();
            let tl = w.title.to_lowercase();
            tokens
                .iter()
                .any(|tok| !tok.is_empty() && (pl == *tok || pl.contains(tok) || tl.contains(tok)))
        })
        .collect();

    if matches_list.is_empty() {
        return Err(format!("Could not find an open window matching \"{}\".", query));
    }

    close_matched_windows_verified(&matches_list)
}

/// Smoothly drags the mouse with Left Button held across a path of physical screen coordinates
/// (for drawing in Paint/Figma/whiteboards, selecting text, or dragging sliders/files).
/// Checks `should_abort` between steps and ALWAYS guarantees Left Button Up on exit.
pub fn mouse_drag_path<F>(points: &[(i32, i32)], step_delay_ms: u64, mut should_abort: F) -> bool
where
    F: FnMut(i32, i32) -> bool,
{
    if points.len() < 2 {
        return false;
    }
    unsafe {
        let (sx, sy) = points[0];
        send_mouse_move_abs(sx, sy);
        std::thread::sleep(Duration::from_millis(24));

        let down = INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dwFlags: MOUSEEVENTF_LEFTDOWN,
                    ..Default::default()
                },
            },
        };
        SendInput(&[down], std::mem::size_of::<INPUT>() as i32);
        std::thread::sleep(Duration::from_millis(22));

        let mut aborted = false;
        let mut cur_x = sx;
        let mut cur_y = sy;

        'outer: for seg in points.windows(2) {
            let (x0, y0) = seg[0];
            let (x1, y1) = seg[1];
            let dx = (x1 - x0) as f64;
            let dy = (y1 - y0) as f64;
            let dist = (dx * dx + dy * dy).sqrt();
            let steps = ((dist / 7.0).ceil() as i32).clamp(1, 140);

            for s in 1..=steps {
                if should_abort(cur_x, cur_y) {
                    aborted = true;
                    break 'outer;
                }
                let t = (s as f64) / (steps as f64);
                let nx = (x0 as f64 + dx * t).round() as i32;
                let ny = (y0 as f64 + dy * t).round() as i32;
                send_mouse_move_abs(nx, ny);
                cur_x = nx;
                cur_y = ny;
                if step_delay_ms > 0 {
                    std::thread::sleep(Duration::from_millis(step_delay_ms));
                }
            }
            if points.len() <= 10 {
                // Brief settle on polygon corners so Win11 Paint keeps crisp 90-degree vertices
                std::thread::sleep(Duration::from_millis(14));
            }
        }

        // ALWAYS release left mouse button cleanly even if aborted
        let up = INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dwFlags: MOUSEEVENTF_LEFTUP,
                    ..Default::default()
                },
            },
        };
        SendInput(&[up], std::mem::size_of::<INPUT>() as i32);
        std::thread::sleep(Duration::from_millis(18));
        !aborted
    }
}

pub fn mouse_click(x: i32, y: i32, double_click: bool, right_click: bool) {
    unsafe {
        send_mouse_move_abs(x, y);
        // Let Windows deliver WM_MOUSEMOVE so Chromium/Electron/UWP hover & hit-tests activate reliably
        std::thread::sleep(Duration::from_millis(22));
        let (down_flag, up_flag) = if right_click {
            (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP)
        } else {
            (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP)
        };
        let click_once = || {
            let down = INPUT {
                r#type: INPUT_MOUSE,
                Anonymous: INPUT_0 {
                    mi: MOUSEINPUT {
                        dwFlags: down_flag,
                        ..Default::default()
                    },
                },
            };
            let up = INPUT {
                r#type: INPUT_MOUSE,
                Anonymous: INPUT_0 {
                    mi: MOUSEINPUT {
                        dwFlags: up_flag,
                        ..Default::default()
                    },
                },
            };
            SendInput(&[down], std::mem::size_of::<INPUT>() as i32);
            std::thread::sleep(Duration::from_millis(28));
            SendInput(&[up], std::mem::size_of::<INPUT>() as i32);
        };
        click_once();
        if double_click {
            std::thread::sleep(Duration::from_millis(65));
            click_once();
        }
    }
}

fn capture_primary_screen_bgra() -> Result<(Vec<u8>, i32, i32), String> {
    unsafe {
        let width = GetSystemMetrics(SM_CXSCREEN);
        let height = GetSystemMetrics(SM_CYSCREEN);
        if width <= 0 || height <= 0 {
            return Err("Invalid screen dimensions".into());
        }

        let hdc_screen = GetDC(HWND::default());
        if hdc_screen.is_invalid() {
            return Err("GetDC failed".into());
        }
        let hdc_mem = CreateCompatibleDC(hdc_screen);
        let hbm = CreateCompatibleBitmap(hdc_screen, width, height);
        let old_obj = SelectObject(hdc_mem, hbm);

        let blt_ok = BitBlt(hdc_mem, 0, 0, width, height, hdc_screen, 0, 0, SRCCOPY).is_ok();

        let mut bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width,
                biHeight: -height, // top-down DIB
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };

        let mut bgra = vec![0u8; (width * height * 4) as usize];
        let rows = if blt_ok {
            GetDIBits(
                hdc_mem,
                hbm,
                0,
                height as u32,
                Some(bgra.as_mut_ptr() as *mut _),
                &mut bmi,
                DIB_RGB_COLORS,
            )
        } else {
            0
        };

        SelectObject(hdc_mem, old_obj);
        let _ = DeleteObject(hbm);
        let _ = DeleteDC(hdc_mem);
        ReleaseDC(HWND::default(), hdc_screen);

        if rows == 0 {
            return Err("BitBlt/GetDIBits failed".into());
        }

        Ok((bgra, width, height))
    }
}

pub fn capture_primary_screen_jpeg_data_url() -> Result<String, String> {
    let (bgra, width, height) = capture_primary_screen_bgra()?;

    let mut rgb_bytes = Vec::with_capacity((width * height * 3) as usize);
    for chunk in bgra.chunks_exact(4) {
        rgb_bytes.push(chunk[2]);
        rgb_bytes.push(chunk[1]);
        rgb_bytes.push(chunk[0]);
    }

    let img: ImageBuffer<Rgb<u8>, Vec<u8>> =
        ImageBuffer::from_raw(width as u32, height as u32, rgb_bytes)
            .ok_or_else(|| "Failed to build RGB buffer".to_string())?;

    // Downscale wide displays slightly to keep vision payloads fast (<250 KB)
    let final_img = if width > 1440 {
        let new_h = ((height as f64) * (1440.0 / width as f64)).round() as u32;
        image::imageops::resize(&img, 1440, new_h, image::imageops::FilterType::Triangle)
    } else {
        img
    };

    let mut out = Cursor::new(Vec::new());
    let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 78);
    encoder
        .encode(
            final_img.as_raw(),
            final_img.width(),
            final_img.height(),
            image::ExtendedColorType::Rgb8,
        )
        .map_err(|e| e.to_string())?;

    Ok(format!(
        "data:image/jpeg;base64,{}",
        BASE64.encode(out.into_inner())
    ))
}

/// Ultra-fast (<8ms) 1024px live-stream screen frame capture with built-in 64-point perceptual
/// pixel-diff hashing so static screens skip JPEG encoding and save ~75% of live video tokens.
pub fn capture_live_frame_json(
    last_hash: Option<u64>,
    force: bool,
    dpi_scale: f64,
) -> serde_json::Value {
    let safe_scale = if dpi_scale.is_finite() && dpi_scale > 0.25 && dpi_scale <= 4.0 {
        dpi_scale
    } else {
        1.0
    };
    let fg = get_foreground_info();
    let (bgra, width, height) = match capture_primary_screen_bgra() {
        Ok(v) => v,
        Err(e) => return serde_json::json!({ "ok": false, "error": e }),
    };

    // Dense 24x16 (384-point) quantized perceptual hash across 6%..95% of height (skips Kibo's own top notch
    // so notch status updates never cause false Watch Mode loops, while catching thin strokes & small text edits!)
    let mut hash: u64 = 0xcbf29ce484222325;
    let w_usize = width as usize;
    let h_usize = height as usize;
    for gy in 0..16usize {
        let py = ((6 * h_usize) + (gy * 89 * h_usize) / 15) / 100;
        for gx in 0..24usize {
            let px = ((gx * 2 + 1) * w_usize) / 48;
            let idx = (py.min(h_usize.saturating_sub(1)) * w_usize + px.min(w_usize.saturating_sub(1))) * 4;
            if idx + 2 < bgra.len() {
                let b = (bgra[idx] >> 4) as u64;
                let g = (bgra[idx + 1] >> 4) as u64;
                let r = (bgra[idx + 2] >> 4) as u64;
                let packed = (r << 8) | (g << 4) | b;
                hash ^= packed;
                hash = hash.wrapping_mul(0x100000001b3);
            }
        }
    }

    let logical_w = ((width as f64) / safe_scale).round() as i32;
    let logical_h = ((height as f64) / safe_scale).round() as i32;
    let (raw_cx, raw_cy) = get_cursor_pos();
    let logical_cx = ((raw_cx as f64) / safe_scale).round() as i32;
    let logical_cy = ((raw_cy as f64) / safe_scale).round() as i32;

    if !force && last_hash == Some(hash) {
        return serde_json::json!({
            "ok": true,
            "unchanged": true,
            "hash": hash.to_string(),
            "screenWidth": logical_w,
            "screenHeight": logical_h,
            "cursorX": logical_cx,
            "cursorY": logical_cy,
            "fgApp": fg.proc_name,
            "fgTitle": fg.title,
        });
    }

    let mut rgb_bytes = Vec::with_capacity((width * height * 3) as usize);
    for chunk in bgra.chunks_exact(4) {
        rgb_bytes.push(chunk[2]);
        rgb_bytes.push(chunk[1]);
        rgb_bytes.push(chunk[0]);
    }

    let Some(img) = ImageBuffer::<Rgb<u8>, Vec<u8>>::from_raw(width as u32, height as u32, rgb_bytes)
    else {
        return serde_json::json!({ "ok": false, "error": "RGB buffer failed" });
    };

    // Crisp 1024px wide JPEG (q68) so small game text, letter blanks, code, and thin drawings stay sharp
    // while keeping Gemini Live's ~258 tokens/frame cost.
    let final_img = if width > 1024 {
        let new_h = ((height as f64) * (1024.0 / width as f64)).round().max(1.0) as u32;
        image::imageops::resize(&img, 1024, new_h, image::imageops::FilterType::Triangle)
    } else {
        img
    };

    let mut out = Cursor::new(Vec::new());
    let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 68);
    if let Err(e) = encoder.encode(
        final_img.as_raw(),
        final_img.width(),
        final_img.height(),
        image::ExtendedColorType::Rgb8,
    ) {
        return serde_json::json!({ "ok": false, "error": e.to_string() });
    }

    serde_json::json!({
        "ok": true,
        "unchanged": false,
        "base64": BASE64.encode(out.into_inner()),
        "hash": hash.to_string(),
        "width": final_img.width(),
        "height": final_img.height(),
        "screenWidth": logical_w,
        "screenHeight": logical_h,
        "cursorX": logical_cx,
        "cursorY": logical_cy,
        "fgApp": fg.proc_name,
        "fgTitle": fg.title,
    })
}

/// Ultra-fast (<4ms) capture of only the top-center desktop strip behind Kibo's notch,
/// downscaled & Gaussian-blurred natively in Rust to power genuine real-time frosted glass
/// inside curved Classic & Floating notch shapes (while remaining 100% visible in screenshots).
pub fn capture_notch_glass_backdrop(logical_w: i32, logical_h: i32, scale: f64) -> Result<String, String> {
    unsafe {
        let screen_w = GetSystemMetrics(SM_CXSCREEN);
        let screen_h = GetSystemMetrics(SM_CYSCREEN);
        if screen_w <= 0 || screen_h <= 0 {
            return Err("Invalid screen dimensions".into());
        }

        let cap_w = ((logical_w as f64) * scale).round().clamp(240.0, screen_w as f64) as i32;
        let cap_h = ((logical_h as f64) * scale).round().clamp(120.0, screen_h as f64) as i32;
        let src_x = ((screen_w - cap_w) / 2).max(0);

        let hdc_screen = GetDC(HWND::default());
        if hdc_screen.is_invalid() {
            return Err("GetDC failed".into());
        }
        let hdc_mem = CreateCompatibleDC(hdc_screen);
        let hbm = CreateCompatibleBitmap(hdc_screen, cap_w, cap_h);
        let old_obj = SelectObject(hdc_mem, hbm);

        let blt_ok = BitBlt(hdc_mem, 0, 0, cap_w, cap_h, hdc_screen, src_x, 0, SRCCOPY).is_ok();

        let mut bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: cap_w,
                biHeight: -cap_h,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };

        let mut bgra = vec![0u8; (cap_w * cap_h * 4) as usize];
        let rows = if blt_ok {
            GetDIBits(
                hdc_mem,
                hbm,
                0,
                cap_h as u32,
                Some(bgra.as_mut_ptr() as *mut _),
                &mut bmi,
                DIB_RGB_COLORS,
            )
        } else {
            0
        };

        SelectObject(hdc_mem, old_obj);
        let _ = DeleteObject(hbm);
        let _ = DeleteDC(hdc_mem);
        ReleaseDC(HWND::default(), hdc_screen);

        if rows == 0 {
            return Err("BitBlt/GetDIBits failed".into());
        }

        // Smoothly replace the tiny tucked-pill band at the very top center with clean pixels right below it
        // so the tucked notch never leaves a dark smudge inside the frosted glass when expanding.
        let clean_row_y = ((34.0 * scale).round() as usize).min((cap_h as usize).saturating_sub(1));
        let pill_half_w = ((115.0 * scale).round() as usize).min((cap_w as usize) / 2);
        let center_x = (cap_w as usize) / 2;
        let x_start = center_x.saturating_sub(pill_half_w);
        let x_end = (center_x + pill_half_w).min(cap_w as usize);
        let stride = (cap_w as usize) * 4;
        for y in 0..clean_row_y {
            let dst_off = y * stride;
            let src_off = clean_row_y * stride;
            for x in x_start..x_end {
                let di = dst_off + x * 4;
                let si = src_off + x * 4;
                bgra[di] = bgra[si];
                bgra[di + 1] = bgra[si + 1];
                bgra[di + 2] = bgra[si + 2];
                bgra[di + 3] = bgra[si + 3];
            }
        }

        let mut rgb_bytes = Vec::with_capacity((cap_w * cap_h * 3) as usize);
        for chunk in bgra.chunks_exact(4) {
            rgb_bytes.push(chunk[2]);
            rgb_bytes.push(chunk[1]);
            rgb_bytes.push(chunk[0]);
        }

        let img: ImageBuffer<Rgb<u8>, Vec<u8>> =
            ImageBuffer::from_raw(cap_w as u32, cap_h as u32, rgb_bytes)
                .ok_or_else(|| "Failed to build strip RGB buffer".to_string())?;

        // Downscale to compact 160px wide + creamy native Gaussian blur (7.2 sigma) so CSS needs zero blur filter
        // and Classic concave SVG clip-paths stay 100% razor-sharp!
        let small_w = 160u32;
        let small_h = (((cap_h as f64) * (small_w as f64 / cap_w as f64)).round() as u32).max(40);
        let small = image::imageops::resize(&img, small_w, small_h, image::imageops::FilterType::Triangle);
        let blurred = image::imageops::blur(&small, 7.2);

        let mut out = Cursor::new(Vec::new());
        let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 82);
        encoder
            .encode(
                blurred.as_raw(),
                blurred.width(),
                blurred.height(),
                image::ExtendedColorType::Rgb8,
            )
            .map_err(|e| e.to_string())?;

        Ok(format!(
            "data:image/jpeg;base64,{}",
            BASE64.encode(out.into_inner())
        ))
    }
}

pub fn set_desktop_wallpaper(image_path: &str) -> Result<(), String> {
    let wide = to_wide(image_path);
    unsafe {
        SystemParametersInfoW(
            SPI_SETDESKWALLPAPER,
            0,
            Some(wide.as_ptr() as *mut _),
            SPIF_UPDATEINIFILE | SPIF_SENDCHANGE,
        )
        .map_err(|e| e.to_string())
    }
}

pub fn get_dark_mode_enabled() -> bool {
    unsafe {
        let subkey = to_wide(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize");
        let val_name = to_wide("AppsUseLightTheme");
        let mut hkey = Default::default();
        if RegOpenKeyExW(HKEY_CURRENT_USER, PCWSTR(subkey.as_ptr()), 0, KEY_READ, &mut hkey).is_ok() {
            let mut data: u32 = 0;
            let mut size = std::mem::size_of::<u32>() as u32;
            let res = RegQueryValueExW(
                hkey,
                PCWSTR(val_name.as_ptr()),
                None,
                None,
                Some(&mut data as *mut u32 as *mut u8),
                Some(&mut size),
            );
            let _ = RegCloseKey(hkey);
            if res.is_ok() {
                return data == 0;
            }
        }
        true
    }
}

pub fn set_dark_mode_enabled(dark: bool) -> Result<(), String> {
    unsafe {
        let subkey = to_wide(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize");
        let mut hkey = Default::default();
        RegOpenKeyExW(HKEY_CURRENT_USER, PCWSTR(subkey.as_ptr()), 0, KEY_WRITE, &mut hkey)
            .ok()
            .map_err(|e| e.to_string())?;

        let val: u32 = if dark { 0 } else { 1 };
        let bytes = val.to_le_bytes();
        for name in ["AppsUseLightTheme", "SystemUsesLightTheme"] {
            let wname = to_wide(name);
            let _ = RegSetValueExW(hkey, PCWSTR(wname.as_ptr()), 0, REG_DWORD, Some(&bytes));
        }
        let _ = RegCloseKey(hkey);
        Ok(())
    }
}

/// Registers Kibo's own executable with Windows' documented Power Saving (iGPU) preference
/// if the user has not already configured a custom Graphics setting. On dual-GPU Optimus laptops
/// this keeps Kibo on the same integrated GPU as DWM, eliminating cross-GPU PCIe Copy overhead.
/// Matches Kibo's DirectX GPU preference to whichever GPU actually drives the primary monitor:
/// - On Hybrid Optimus laptops (primary display wired to iGPU): sets `GpuPreference=1;` so Kibo
///   shares DWM's iGPU and eliminates cross-GPU PCIe Copy overhead.
/// - On Desktops / MUX-switched laptops (primary display wired to dGPU like RTX 5060): clears any
///   stale `GpuPreference=1;` so Kibo shares DWM's dGPU directly AND DXGI Output Duplication FPS works!
/// Returns `true` if a stale `GpuPreference=1;` was just cleared so the caller can seamlessly relaunch once.
pub fn ensure_power_saving_gpu_preference() -> bool {
    unsafe {
        let Ok(exe) = std::env::current_exe() else {
            return false;
        };
        let is_igpu_primary = primary_display_is_igpu();
        let exe_str = exe.to_string_lossy().to_string();
        let subkey = to_wide(r"Software\Microsoft\DirectX\UserGpuPreferences");
        let val_name = to_wide(&exe_str);
        let mut hkey = Default::default();
        let mut cleared_stale = false;
        if RegOpenKeyExW(
            HKEY_CURRENT_USER,
            PCWSTR(subkey.as_ptr()),
            0,
            KEY_READ | KEY_WRITE,
            &mut hkey,
        )
        .is_ok()
        {
            let mut buf = [0u16; 64];
            let mut size: u32 = (buf.len() * 2) as u32;
            let existing = if RegQueryValueExW(
                hkey,
                PCWSTR(val_name.as_ptr()),
                None,
                None,
                Some(buf.as_mut_ptr() as *mut u8),
                Some(&mut size),
            )
            .is_ok()
                && size >= 2
            {
                let u16_len = ((size as usize) / 2).min(buf.len());
                let s = String::from_utf16_lossy(&buf[..u16_len]);
                Some(s.trim_end_matches('\0').to_string())
            } else {
                None
            };

            if is_igpu_primary {
                if existing.is_none() {
                    let pref = to_wide("GpuPreference=1;");
                    let bytes: &[u8] =
                        std::slice::from_raw_parts(pref.as_ptr() as *const u8, pref.len() * 2);
                    let _ = RegSetValueExW(hkey, PCWSTR(val_name.as_ptr()), 0, REG_SZ, Some(bytes));
                }
            } else if existing
                .as_deref()
                .map(|s| s.contains("GpuPreference=1"))
                .unwrap_or(false)
            {
                // Remove stale power-saving pin on dGPU-wired monitors so DXGI DuplicateOutput & DWM share the dGPU
                if RegDeleteValueW(hkey, PCWSTR(val_name.as_ptr())).is_ok() {
                    cleared_stale = true;
                }
            }
            let _ = RegCloseKey(hkey);
        }
        cleared_stale
    }
}

pub fn get_startup_enabled() -> bool {
    unsafe {
        let subkey = to_wide(r"Software\Microsoft\Windows\CurrentVersion\Run");
        let val_name = to_wide("Kibo");
        let mut hkey = Default::default();
        if RegOpenKeyExW(HKEY_CURRENT_USER, PCWSTR(subkey.as_ptr()), 0, KEY_READ, &mut hkey).is_ok() {
            let mut size: u32 = 0;
            let exists = RegQueryValueExW(
                hkey,
                PCWSTR(val_name.as_ptr()),
                None,
                None,
                None,
                Some(&mut size),
            )
            .is_ok();
            let _ = RegCloseKey(hkey);
            return exists && size > 0;
        }
        false
    }
}

pub fn set_startup_enabled(enabled: bool) -> bool {
    unsafe {
        let subkey = to_wide(r"Software\Microsoft\Windows\CurrentVersion\Run");
        let val_name = to_wide("Kibo");
        let mut hkey = Default::default();
        if RegOpenKeyExW(HKEY_CURRENT_USER, PCWSTR(subkey.as_ptr()), 0, KEY_WRITE, &mut hkey).is_ok() {
            if enabled {
                if let Ok(exe) = std::env::current_exe() {
                    let cmd = format!("\"{}\" --hidden", exe.display());
                    let wide = to_wide(&cmd);
                    let bytes: &[u8] =
                        std::slice::from_raw_parts(wide.as_ptr() as *const u8, wide.len() * 2);
                    let _ = RegSetValueExW(hkey, PCWSTR(val_name.as_ptr()), 0, REG_SZ, Some(bytes));
                }
            } else {
                let _ = RegDeleteValueW(hkey, PCWSTR(val_name.as_ptr()));
            }
            let _ = RegCloseKey(hkey);
        }
    }
    get_startup_enabled()
}

pub fn power_action(action: &str) -> Result<(), String> {
    match action.to_lowercase().as_str() {
        "lock" => unsafe { LockWorkStation().map_err(|e| e.to_string()) },
        "sleep" => unsafe {
            let _ = SetSuspendState(false, false, false);
            Ok(())
        },
        "shutdown" => {
            let _ = std::process::Command::new("shutdown")
                .args(["/s", "/t", "0"])
                .spawn();
            Ok(())
        }
        "restart" => {
            let _ = std::process::Command::new("shutdown")
                .args(["/r", "/t", "0"])
                .spawn();
            Ok(())
        }
        _ => Ok(()),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UIElementNode {
    pub id: usize,
    pub label: String,
    pub role: String,
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
    pub source: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenScanResult {
    pub ok: bool,
    pub elements: Vec<UIElementNode>,
    pub screen_text: String,
    pub uia_count: usize,
    pub ocr_count: usize,
    pub elapsed_ms: u64,
    pub screen_width: i32,
    pub screen_height: i32,
    pub scale_factor: f64,
}

#[derive(Debug, Clone)]
struct RawUiBox {
    label: String,
    role: String,
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
    is_uia: bool,
}

fn clean_ui_label(raw: &str, max_chars: usize) -> String {
    let mut out = String::with_capacity(raw.len().min(max_chars));
    let mut last_space = true;
    for ch in raw.chars() {
        if ch.is_control() || ch.is_whitespace() {
            if !last_space {
                out.push(' ');
                last_space = true;
            }
        } else {
            out.push(ch);
            last_space = false;
        }
        if out.chars().count() >= max_chars {
            break;
        }
    }
    out.trim().to_string()
}

fn scan_uia_elements(target_hwnd: isize, sw: i32, sh: i32) -> Vec<RawUiBox> {
    use std::collections::VecDeque;
    use windows::Win32::UI::Accessibility::{
        CUIAutomation, IUIAutomation, IUIAutomationElement, UIA_ButtonControlTypeId,
        UIA_CheckBoxControlTypeId, UIA_ComboBoxControlTypeId, UIA_DataItemControlTypeId,
        UIA_EditControlTypeId, UIA_HyperlinkControlTypeId, UIA_ListItemControlTypeId,
        UIA_MenuItemControlTypeId, UIA_RadioButtonControlTypeId, UIA_SliderControlTypeId,
        UIA_SplitButtonControlTypeId, UIA_TabItemControlTypeId, UIA_TextControlTypeId,
        UIA_TreeItemControlTypeId,
    };

    let start = Instant::now();
    let budget = Duration::from_millis(125);
    const MAX_VISITED: usize = 440;
    const MAX_DEPTH: u8 = 13;
    const MAX_ELEMENTS: usize = 130;
    const MAX_SIBLINGS_PER_NODE: usize = 55;

    let mut results: Vec<RawUiBox> = Vec::new();

    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);

        let automation: IUIAutomation = match CoCreateInstance(&CUIAutomation, None, CLSCTX_ALL) {
            Ok(a) => a,
            Err(_) => return results,
        };

        let root_el: Option<IUIAutomationElement> = if target_hwnd != 0
            && IsWindow(HWND(target_hwnd as *mut _)).as_bool()
        {
            automation
                .ElementFromHandle(HWND(target_hwnd as *mut _))
                .ok()
        } else {
            None
        }
        .or_else(|| automation.GetFocusedElement().ok())
        .or_else(|| automation.GetRootElement().ok());

        let root = match root_el {
            Some(r) => r,
            None => return results,
        };

        let walker = match automation.ControlViewWalker() {
            Ok(w) => w,
            Err(_) => return results,
        };

        let mut queue: VecDeque<(IUIAutomationElement, u8)> = VecDeque::new();
        queue.push_back((root, 0));
        let mut visited: usize = 0;

        while let Some((el, depth)) = queue.pop_front() {
            if visited >= MAX_VISITED || results.len() >= MAX_ELEMENTS || start.elapsed() >= budget
            {
                break;
            }
            visited += 1;

            if let Ok(ctrl_type) = el.CurrentControlType() {
                let role_opt: Option<(&'static str, bool)> = if ctrl_type == UIA_ButtonControlTypeId
                {
                    Some(("Button", true))
                } else if ctrl_type == UIA_EditControlTypeId {
                    Some(("Edit", true))
                } else if ctrl_type == UIA_HyperlinkControlTypeId {
                    Some(("Hyperlink", true))
                } else if ctrl_type == UIA_TabItemControlTypeId {
                    Some(("Tab", true))
                } else if ctrl_type == UIA_MenuItemControlTypeId {
                    Some(("MenuItem", true))
                } else if ctrl_type == UIA_ListItemControlTypeId {
                    Some(("ListItem", true))
                } else if ctrl_type == UIA_CheckBoxControlTypeId {
                    Some(("CheckBox", true))
                } else if ctrl_type == UIA_ComboBoxControlTypeId {
                    Some(("ComboBox", true))
                } else if ctrl_type == UIA_RadioButtonControlTypeId {
                    Some(("RadioButton", true))
                } else if ctrl_type == UIA_SliderControlTypeId {
                    Some(("Slider", true))
                } else if ctrl_type == UIA_SplitButtonControlTypeId {
                    Some(("Button", true))
                } else if ctrl_type == UIA_TreeItemControlTypeId {
                    Some(("TreeItem", true))
                } else if ctrl_type == UIA_DataItemControlTypeId {
                    Some(("DataItem", true))
                } else if ctrl_type == UIA_TextControlTypeId {
                    Some(("Text", false))
                } else {
                    None
                };

                if let Some((role_str, is_interactive)) = role_opt {
                    let offscreen = el
                        .CurrentIsOffscreen()
                        .map(|b| b.as_bool())
                        .unwrap_or(false);
                    let enabled = el.CurrentIsEnabled().map(|b| b.as_bool()).unwrap_or(true);

                    if !offscreen && enabled {
                        if let Ok(rect) = el.CurrentBoundingRectangle() {
                            let w = rect.right - rect.left;
                            let h = rect.bottom - rect.top;
                            let on_screen = rect.right > 0
                                && rect.bottom > 0
                                && rect.left < sw
                                && rect.top < sh;
                            let not_huge =
                                !(w > (sw * 92 / 100) && h > (sh * 85 / 100));

                            if w >= 8 && h >= 8 && on_screen && not_huge {
                                let raw_name = el
                                    .CurrentName()
                                    .map(|b| b.to_string())
                                    .unwrap_or_default();
                                let mut label = clean_ui_label(&raw_name, 80);
                                if label.is_empty() && role_str == "Edit" {
                                    label = "Text Input".to_string();
                                }

                                let valid_text_node = is_interactive
                                    || (label.chars().count() >= 2 && h <= 96 && w <= sw * 75 / 100);

                                if !label.is_empty() && valid_text_node {
                                    results.push(RawUiBox {
                                        label,
                                        role: role_str.to_string(),
                                        left: rect.left.max(0),
                                        top: rect.top.max(0),
                                        right: rect.right.min(sw),
                                        bottom: rect.bottom.min(sh),
                                        is_uia: true,
                                    });
                                }
                            }
                        }
                    }
                }
            }

            if depth < MAX_DEPTH {
                if let Ok(mut child) = walker.GetFirstChildElement(&el) {
                    let mut sib_count = 0usize;
                    loop {
                        queue.push_back((child.clone(), depth + 1));
                        sib_count += 1;
                        if sib_count >= MAX_SIBLINGS_PER_NODE || queue.len() >= MAX_VISITED * 2 {
                            break;
                        }
                        match walker.GetNextSiblingElement(&child) {
                            Ok(next) => child = next,
                            Err(_) => break,
                        }
                    }
                }
            }
        }
    }

    results
}

fn scan_screen_ocr_elements(sw: i32, sh: i32) -> (Vec<RawUiBox>, String) {
    let (raw_bgra, cap_w, cap_h) = match capture_primary_screen_bgra() {
        Ok(v) => v,
        Err(_) => return (Vec::new(), String::new()),
    };

    // Keep OCR fast and crisp by capping width at 1920px (no-op on 1080p/1366p displays)
    let (mut ocr_bgra, ocr_w, ocr_h) = if cap_w > 1920 {
        let target_w = 1920u32;
        let target_h = ((cap_h as f64) * (1920.0 / cap_w as f64)).round().max(1.0) as u32;
        if let Some(buf) =
            ImageBuffer::<image::Rgba<u8>, Vec<u8>>::from_raw(cap_w as u32, cap_h as u32, raw_bgra)
        {
            let resized =
                image::imageops::resize(&buf, target_w, target_h, image::imageops::FilterType::Triangle);
            (resized.into_raw(), target_w as i32, target_h as i32)
        } else {
            return (Vec::new(), String::new());
        }
    } else {
        (raw_bgra, cap_w, cap_h)
    };

    // Force opaque alpha so WinRT SoftwareBitmap retains every GDI pixel cleanly
    for px in ocr_bgra.chunks_exact_mut(4) {
        px[3] = 255;
    }

    let scale_x = (cap_w as f64) / (ocr_w.max(1) as f64);
    let scale_y = (cap_h as f64) / (ocr_h.max(1) as f64);

    run_ocr_on_bgra(&ocr_bgra, ocr_w, ocr_h, sw, sh, scale_x, scale_y)
}

fn run_ocr_on_bgra(
    ocr_bgra: &[u8],
    ocr_w: i32,
    ocr_h: i32,
    sw: i32,
    sh: i32,
    scale_x: f64,
    scale_y: f64,
) -> (Vec<RawUiBox>, String) {
    use windows::Graphics::Imaging::{BitmapAlphaMode, BitmapPixelFormat, SoftwareBitmap};
    use windows::Media::Ocr::OcrEngine;
    use windows::Storage::Streams::DataWriter;

    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
    }

    let writer = match DataWriter::new() {
        Ok(w) => w,
        Err(_) => return (Vec::new(), String::new()),
    };
    if writer.WriteBytes(ocr_bgra).is_err() {
        return (Vec::new(), String::new());
    }
    let ibuf = match writer.DetachBuffer() {
        Ok(b) => b,
        Err(_) => return (Vec::new(), String::new()),
    };
    let bmp = match SoftwareBitmap::CreateCopyWithAlphaFromBuffer(
        &ibuf,
        BitmapPixelFormat::Bgra8,
        ocr_w,
        ocr_h,
        BitmapAlphaMode::Premultiplied,
    )
    .or_else(|_| SoftwareBitmap::CreateCopyFromBuffer(&ibuf, BitmapPixelFormat::Bgra8, ocr_w, ocr_h))
    {
        Ok(b) => b,
        Err(_) => return (Vec::new(), String::new()),
    };

    let engine = OcrEngine::TryCreateFromUserProfileLanguages().ok().or_else(|| {
        let langs = OcrEngine::AvailableRecognizerLanguages().ok()?;
        let count = langs.Size().unwrap_or(0);
        let mut fallback_any = None;
        for i in 0..count {
            if let Ok(lang) = langs.GetAt(i) {
                let tag = lang
                    .LanguageTag()
                    .map(|t| t.to_string().to_lowercase())
                    .unwrap_or_default();
                if tag.starts_with("en") {
                    if let Ok(eng) = OcrEngine::TryCreateFromLanguage(&lang) {
                        return Some(eng);
                    }
                }
                if fallback_any.is_none() {
                    fallback_any = OcrEngine::TryCreateFromLanguage(&lang).ok();
                }
            }
        }
        fallback_any
    });

    let engine = match engine {
        Some(e) => e,
        None => return (Vec::new(), String::new()),
    };

    let res = match engine.RecognizeAsync(&bmp).and_then(|op| op.get()) {
        Ok(r) => r,
        Err(_) => return (Vec::new(), String::new()),
    };

    let mut boxes: Vec<RawUiBox> = Vec::new();
    let mut text_lines: Vec<(i32, i32, String)> = Vec::new();

    if let Ok(lines) = res.Lines() {
        let line_count = lines.Size().unwrap_or(0);
        for li in 0..line_count {
            let line = match lines.GetAt(li) {
                Ok(l) => l,
                Err(_) => continue,
            };

            let full_line = line
                .Text()
                .map(|t| clean_ui_label(&t.to_string(), 140))
                .unwrap_or_default();
            if full_line.is_empty() {
                continue;
            }

            let words = match line.Words() {
                Ok(w) => w,
                Err(_) => continue,
            };
            let word_count = words.Size().unwrap_or(0);
            if word_count == 0 {
                continue;
            }

            // Collect words and split horizontal nav bars / toolbars into separate clickable clusters
            struct WordBox {
                text: String,
                x: f64,
                y: f64,
                r: f64,
                b: f64,
                h: f64,
            }
            let mut wboxes: Vec<WordBox> = Vec::with_capacity(word_count as usize);
            let mut line_min_x = f64::MAX;
            let mut line_min_y = f64::MAX;

            for wi in 0..word_count {
                if let Ok(word) = words.GetAt(wi) {
                    let wt = word
                        .Text()
                        .map(|t| clean_ui_label(&t.to_string(), 60))
                        .unwrap_or_default();
                    if wt.is_empty() {
                        continue;
                    }
                    if let Ok(rc) = word.BoundingRect() {
                        let x = rc.X as f64;
                        let y = rc.Y as f64;
                        let w = rc.Width as f64;
                        let h = rc.Height as f64;
                        if w >= 2.0 && h >= 4.0 {
                            line_min_x = line_min_x.min(x);
                            line_min_y = line_min_y.min(y);
                            wboxes.push(WordBox {
                                text: wt,
                                x,
                                y,
                                r: x + w,
                                b: y + h,
                                h,
                            });
                        }
                    }
                }
            }

            if wboxes.is_empty() {
                continue;
            }

            let phys_line_y = (line_min_y * scale_y).round() as i32;
            let phys_line_x = (line_min_x * scale_x).round() as i32;
            if full_line.chars().any(|c| c.is_alphanumeric()) {
                text_lines.push((phys_line_y, phys_line_x, full_line));
            }

            let mut cluster_text = wboxes[0].text.clone();
            let mut c_left = wboxes[0].x;
            let mut c_top = wboxes[0].y;
            let mut c_right = wboxes[0].r;
            let mut c_bottom = wboxes[0].b;
            let mut c_h_sum = wboxes[0].h;
            let mut c_words = 1usize;

            let push_cluster =
                |label_raw: &str, l: f64, t: f64, r: f64, b: f64, out: &mut Vec<RawUiBox>| {
                    let label = clean_ui_label(label_raw, 80);
                    let alnum_count = label.chars().filter(|c| c.is_alphanumeric()).count();
                    if alnum_count < 2 {
                        return;
                    }
                    let pl = (l * scale_x).round().clamp(0.0, sw as f64) as i32;
                    let pt = (t * scale_y).round().clamp(0.0, sh as f64) as i32;
                    let pr = (r * scale_x).round().clamp(0.0, sw as f64) as i32;
                    let pb = (b * scale_y).round().clamp(0.0, sh as f64) as i32;
                    let pw = pr - pl;
                    let ph = pb - pt;
                    if pw >= 10 && ph >= 8 && pw < (sw * 85 / 100) {
                        out.push(RawUiBox {
                            label,
                            role: "OCRText".to_string(),
                            left: pl,
                            top: pt,
                            right: pr,
                            bottom: pb,
                            is_uia: false,
                        });
                    }
                };

            for wb in wboxes.iter().skip(1) {
                let avg_h = c_h_sum / (c_words as f64);
                let horiz_gap = (wb.x - c_right).max(c_left - wb.r);
                let split_thresh = (avg_h * 1.35).max(14.0);
                let same_cluster = horiz_gap <= split_thresh && c_words < 9;

                if same_cluster {
                    cluster_text.push(' ');
                    cluster_text.push_str(&wb.text);
                    c_left = c_left.min(wb.x);
                    c_top = c_top.min(wb.y);
                    c_right = c_right.max(wb.r);
                    c_bottom = c_bottom.max(wb.b);
                    c_h_sum += wb.h;
                    c_words += 1;
                } else {
                    push_cluster(&cluster_text, c_left, c_top, c_right, c_bottom, &mut boxes);
                    cluster_text = wb.text.clone();
                    c_left = wb.x;
                    c_top = wb.y;
                    c_right = wb.r;
                    c_bottom = wb.b;
                    c_h_sum = wb.h;
                    c_words = 1;
                }
            }
            push_cluster(&cluster_text, c_left, c_top, c_right, c_bottom, &mut boxes);
        }
    }

    // Sort readable text lines top-to-bottom, left-to-right for clean LLM screen context
    text_lines.sort_by_key(|(y, x, _)| (*y / 14, *x));
    let mut digest = String::new();
    let mut prev_norm = String::new();
    for (_, _, line) in text_lines {
        let norm = line.to_lowercase();
        if norm == prev_norm {
            continue;
        }
        prev_norm = norm;
        if !digest.is_empty() {
            digest.push('\n');
        }
        if digest.len() + line.len() > 1250 {
            let remaining = 1250usize.saturating_sub(digest.len());
            if remaining > 20 {
                digest.extend(line.chars().take(remaining));
            }
            break;
        }
        digest.push_str(&line);
    }

    (boxes, digest)
}

/// Hybrid on-device screen scanner: runs Windows UI Automation (interactive accessibility tree)
/// and Windows WinRT OCR (on-device screen text + word-cluster boxes) in parallel, merges &
/// deduplicates overlapping nodes, and converts physical coordinates to CSS logical pixels.
pub fn scan_screen_ui_and_ocr(target_hwnd: isize, dpi_scale: f64) -> ScreenScanResult {
    let t0 = Instant::now();
    let (sw, sh) = get_primary_screen_size();
    let safe_scale = if dpi_scale.is_finite() && dpi_scale > 0.25 && dpi_scale <= 4.0 {
        dpi_scale
    } else {
        1.0
    };

    let (uia_boxes, (ocr_boxes, screen_text)) = std::thread::scope(|s| {
        let uia_handle = s.spawn(|| scan_uia_elements(target_hwnd, sw, sh));
        let ocr_handle = s.spawn(|| scan_screen_ocr_elements(sw, sh));
        let uia_res = uia_handle.join().unwrap_or_default();
        let ocr_res = ocr_handle.join().unwrap_or_else(|_| (Vec::new(), String::new()));
        (uia_res, ocr_res)
    });

    let mut merged: Vec<RawUiBox> = Vec::with_capacity((uia_boxes.len() + ocr_boxes.len()).min(180));
    let mut uia_kept = 0usize;
    let mut ocr_kept = 0usize;

    // 1. Add UIA elements first (highest precision for native controls, inputs, tabs, menus)
    for b in uia_boxes {
        let b_cx = (b.left + b.right) / 2;
        let b_cy = (b.top + b.bottom) / 2;
        let b_low = b.label.to_lowercase();
        let dup = merged.iter().any(|m| {
            let m_cx = (m.left + m.right) / 2;
            let m_cy = (m.top + m.bottom) / 2;
            (b_cx - m_cx).abs() <= 14
                && (b_cy - m_cy).abs() <= 14
                && m.label.to_lowercase() == b_low
        });
        if !dup {
            merged.push(b);
            uia_kept += 1;
            if merged.len() >= 110 {
                break;
            }
        }
    }

    // 2. Append OCR word-clusters that aren't already covered by an overlapping UIA element
    for b in ocr_boxes {
        if merged.len() >= 165 {
            break;
        }
        let b_cx = (b.left + b.right) / 2;
        let b_cy = (b.top + b.bottom) / 2;
        let b_area = ((b.right - b.left).max(1) as i64) * ((b.bottom - b.top).max(1) as i64);
        let b_low = b.label.to_lowercase();

        let covered = merged.iter().any(|m| {
            if !m.is_uia {
                return false;
            }
            let center_inside =
                b_cx >= m.left - 4 && b_cx <= m.right + 4 && b_cy >= m.top - 4 && b_cy <= m.bottom + 4;
            let inter_w = (b.right.min(m.right) - b.left.max(m.left)).max(0) as i64;
            let inter_h = (b.bottom.min(m.bottom) - b.top.max(m.top)).max(0) as i64;
            let inter_area = inter_w * inter_h;
            let overlap_ratio = (inter_area as f64) / (b_area as f64);

            if !center_inside && overlap_ratio < 0.55 {
                return false;
            }
            let m_low = m.label.to_lowercase();
            m_low == b_low
                || m_low.contains(&b_low)
                || b_low.contains(&m_low)
                || (overlap_ratio > 0.72 && m.role != "Text")
        });

        if !covered {
            merged.push(b);
            ocr_kept += 1;
        }
    }

    let elements: Vec<UIElementNode> = merged
        .into_iter()
        .enumerate()
        .map(|(id, b)| {
            let phys_w = (b.right - b.left).max(8);
            let phys_h = (b.bottom - b.top).max(8);
            let phys_cx = b.left + phys_w / 2;
            let phys_cy = b.top + phys_h / 2;
            UIElementNode {
                id,
                label: b.label,
                role: b.role,
                x: ((phys_cx as f64) / safe_scale).round() as i32,
                y: ((phys_cy as f64) / safe_scale).round() as i32,
                w: ((phys_w as f64) / safe_scale).round().max(8.0) as i32,
                h: ((phys_h as f64) / safe_scale).round().max(8.0) as i32,
                source: if b.is_uia {
                    "uia".to_string()
                } else {
                    "ocr".to_string()
                },
            }
        })
        .collect();

    ScreenScanResult {
        ok: true,
        elements,
        screen_text,
        uia_count: uia_kept,
        ocr_count: ocr_kept,
        elapsed_ms: t0.elapsed().as_millis() as u64,
        screen_width: ((sw as f64) / safe_scale).round() as i32,
        screen_height: ((sh as f64) / safe_scale).round() as i32,
        scale_factor: safe_scale,
    }
}
