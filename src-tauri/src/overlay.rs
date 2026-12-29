//! 游戏画面上的路线与商店提醒（`docs/adr/0071`、`docs/adr/0254`）。
//!
//! 用户 2026-12-03：「准备阶段，点击当回合的飞行怪卡片上的路线按钮，就直接在游戏画面上搞一个
//! 透明的覆盖层，用标定的数据将路线直接显示在游戏画面上」。
//!
//! 这一层只做三件事，**不读游戏内存、不挂钩子、不注入**：
//!   ① 找到游戏窗口的客户区（`Arknights.exe` 的主窗口）；
//!   ② 把 `hud-overlay` 窗摆到那块矩形上（物理像素，DPI 无关）；
//!   ③ 把当前路线与在售目标一起转给覆盖层窗（`route-overlay` 事件）。
//!
//! 找不到游戏窗口时仅路线可退回主显示器。窗口点击穿透，盖在游戏上但不吃鼠标。

use std::sync::Mutex;

use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize};

const OVERLAY_LABEL: &str = "hud-overlay";
const GAME_EXE: &str = "Arknights";

/// 覆盖层窗口的物理矩形（左上角 + 尺寸）
#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize)]
pub struct RectOut {
    x: i32,
    y: i32,
    width: i32,
    height: i32,
}

#[derive(Clone, Default, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayState {
    visible: bool,
    payload: Option<Value>,
    shop: Vec<Value>,
    rect: Option<RectOut>,
}

/// 两层共用同一份快照，避免只关一层时把另一层一起隐藏。
static LAST: Mutex<OverlayState> = Mutex::new(OverlayState {
    visible: false,
    payload: None,
    shop: Vec::new(),
    rect: None,
});

enum Change {
    Route(Option<Value>),
    Shop(Vec<Value>),
    Follow,
    Clear,
}

impl OverlayState {
    fn update(&mut self, change: Change, rect: Option<RectOut>) {
        let shop_update = matches!(change, Change::Shop(_));
        match change {
            Change::Route(payload) => self.payload = payload,
            Change::Shop(items) => self.shop = items,
            Change::Follow => {}
            Change::Clear => {
                self.payload = None;
                self.shop.clear();
            }
        }
        self.visible = self.payload.is_some() || !self.shop.is_empty();
        if !self.visible {
            self.rect = None;
        } else if shop_update || self.shop.is_empty() {
            // 提示可见时只接受实际游戏客户区，路线的主屏回退不能带走提示。
            self.rect = rect.or(self.rect);
        }
    }
}

fn overlay_win(app: &AppHandle) -> Option<tauri::WebviewWindow> {
    app.get_webview_window(OVERLAY_LABEL)
}

/// 启动时把覆盖层藏好（它在 `tauri.conf.json` 里就是 `visible: false`，这里再兜一次）。
pub fn setup(app: &AppHandle) {
    if let Some(w) = overlay_win(app) {
        let _ = w.hide();
    }
}

/// 找游戏窗口的客户区（物理像素）。找不到 = `None`。
fn game_client_rect() -> Option<(RectOut, isize)> {
    let ((x, y, width, height), hwnd) = game_window()?;
    Some((RectOut { x, y, width, height }, hwnd))
}

/// 游戏主窗口的 `(客户区屏幕矩形, 窗口句柄)`。截图（ADR-0124）也要用，所以单独抽出来。
#[cfg(windows)]
pub(crate) fn game_window() -> Option<((i32, i32, i32, i32), isize)> {
    use windows_sys::Win32::Foundation::{HWND, LPARAM, POINT, RECT};
    use windows_sys::Win32::Graphics::Gdi::ClientToScreen;
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetClientRect, GetWindowRect, GetWindowThreadProcessId, IsWindowVisible,
    };

    struct Ctx {
        pid: u32,
        best: HWND,
        area: i64,
    }

    unsafe extern "system" fn each(h: HWND, l: LPARAM) -> windows_sys::Win32::Foundation::BOOL {
        let ctx = &mut *(l as *mut Ctx);
        let mut owner = 0u32;
        GetWindowThreadProcessId(h, &mut owner);
        if owner == ctx.pid && IsWindowVisible(h) != 0 {
            let mut r = RECT { left: 0, top: 0, right: 0, bottom: 0 };
            if GetWindowRect(h, &mut r) != 0 {
                let a = ((r.right - r.left) as i64) * ((r.bottom - r.top) as i64);
                if a > ctx.area {
                    ctx.area = a;
                    ctx.best = h;
                }
            }
        }
        1
    }

    // 进程名 → pid（TOOLHELP 快照；对提权进程也只要能枚举到就行）
    let pid = unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE {
            return None;
        }
        let mut e: PROCESSENTRY32W = std::mem::zeroed();
        e.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut found = None;
        if Process32FirstW(snap, &mut e) != 0 {
            loop {
                let name: String = e
                    .szExeFile
                    .iter()
                    .take_while(|c| **c != 0)
                    .map(|c| *c as u8 as char)
                    .collect();
                if name.eq_ignore_ascii_case(&format!("{GAME_EXE}.exe")) {
                    found = Some(e.th32ProcessID);
                    break;
                }
                if Process32NextW(snap, &mut e) == 0 {
                    break;
                }
            }
        }
        windows_sys::Win32::Foundation::CloseHandle(snap);
        found?
    };

    unsafe {
        let mut ctx = Ctx { pid, best: std::ptr::null_mut(), area: 0 };
        EnumWindows(Some(each), &mut ctx as *mut Ctx as LPARAM);
        if ctx.best.is_null() {
            return None;
        }
        let mut rc = RECT { left: 0, top: 0, right: 0, bottom: 0 };
        if GetClientRect(ctx.best, &mut rc) == 0 {
            return None;
        }
        let mut origin = POINT { x: 0, y: 0 };
        if ClientToScreen(ctx.best, &mut origin) == 0 {
            return None;
        }
        let w = rc.right - rc.left;
        let h = rc.bottom - rc.top;
        if w <= 0 || h <= 0 {
            return None;
        }
        Some(((origin.x, origin.y, w, h), ctx.best as isize))
    }
}

#[cfg(not(windows))]
pub(crate) fn game_window() -> Option<((i32, i32, i32, i32), isize)> {
    None
}

/// 只有路线允许找不到游戏时退回主显示器。
fn target_rect(app: &AppHandle) -> Option<RectOut> {
    if let Some((r, _)) = game_client_rect() {
        return Some(r);
    }
    let mon = app.primary_monitor().ok().flatten()?;
    let pos = mon.position();
    let size = mon.size();
    Some(RectOut {
        x: pos.x,
        y: pos.y,
        width: size.width as i32,
        height: size.height as i32,
    })
}

/// 先摆好再显示，避免从屏幕中间闪过。
fn place(win: &tauri::WebviewWindow, rect: Option<RectOut>, show: bool) -> tauri::Result<()> {
    if let Some(r) = rect {
        win.set_position(PhysicalPosition::new(r.x, r.y))?;
        win.set_size(PhysicalSize::new(r.width as u32, r.height as u32))?;
    }
    if show {
        win.set_ignore_cursor_events(true)?;
        win.set_always_on_top(true)?;
        win.show()?;
    }
    Ok(())
}

/// 只在内容、位置或可见性变化时更新。调用窗口 API 前释放快照锁。
fn apply(app: &AppHandle, change: Change, rect: Option<RectOut>) -> Result<OverlayState, String> {
    let (previous, next) = {
        let mut state = LAST.lock().map_err(|e| e.to_string())?;
        let previous = state.clone();
        state.update(change, rect);
        if *state == previous {
            return Ok(previous);
        }
        (previous, state.clone())
    };
    if !next.visible {
        if let Some(win) = overlay_win(app) {
            let _ = win.hide();
        }
    } else if !previous.visible || previous.rect != next.rect {
        let result = overlay_win(app)
            .ok_or_else(|| "覆盖层窗口不存在".to_owned())
            .and_then(|win| place(&win, next.rect, !previous.visible).map_err(|e| e.to_string()));
        if let Err(error) = result {
            // 失败后下一拍可重试，已被隐藏或替换的快照不回滚。
            let mut state = LAST.lock().map_err(|e| e.to_string())?;
            if *state == next {
                *state = previous;
            }
            return Err(error);
        }
    }
    // 纯移动只需窗口的 resize 事件，不把跟随线程里的旧内容发回去。
    if previous.payload != next.payload || previous.shop != next.shop {
        let _ = app.emit_to(OVERLAY_LABEL, "route-overlay", route_overlay_state());
    }
    Ok(next)
}

/// HUD 隐藏 / 退出时清空两层。
pub fn hide_now(app: &AppHandle) {
    let _ = apply(app, Change::Clear, None);
}

/// 把路线铺到游戏画面上。
#[tauri::command]
pub fn show_route_overlay(app: AppHandle, payload: Value) -> Result<OverlayState, String> {
    let rect = target_rect(&app);
    // 一行诊断：首测「线没画在棋盘上」时，先看它盖的是哪块屏、画的是哪张场地
    let key = payload.get("stageKey").and_then(|v| v.as_str()).unwrap_or("?");
    let where_ = rect
        .map(|r| format!("{},{} {}x{}", r.x, r.y, r.width, r.height))
        .unwrap_or_else(|| "未取到窗口".into());
    crate::log_line(&app, &format!("[overlay] show {key} rect={where_}"));
    apply(&app, Change::Route(Some(payload)), rect)
}

/// 仅收起路线，商店提醒不变。
#[tauri::command]
pub fn hide_route_overlay(app: AppHandle) -> Result<OverlayState, String> {
    apply(&app, Change::Route(None), None)
}

/// 全屏按所在显示器的完整矩形判断，副屏原点可以为负。
#[cfg(windows)]
fn shop_display(hwnd: isize) -> (bool, Option<RectOut>) {
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, IsIconic};
    unsafe {
        let hwnd = hwnd as HWND;
        let foreground = GetForegroundWindow() == hwnd && IsIconic(hwnd) == 0;
        let monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
        let mut info: MONITORINFO = std::mem::zeroed();
        info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
        if monitor.is_null() || GetMonitorInfoW(monitor, &mut info) == 0 {
            return (foreground, None);
        }
        let m = info.rcMonitor;
        let rect = RectOut {
            x: m.left,
            y: m.top,
            width: m.right - m.left,
            height: m.bottom - m.top,
        };
        (foreground, Some(rect))
    }
}

fn shop_pause(client: Option<RectOut>, monitor: Option<RectOut>) -> Option<String> {
    let Some(r) = client else {
        return Some("游戏内提醒暂停 · 未找到游戏窗口".into());
    };
    if (r.width, r.height) == (1920, 1080) || Some(r) == monitor {
        return None;
    }
    Some(format!(
        "游戏内提醒暂停 · {}×{}，需 1920×1080 或无边框全屏",
        r.width, r.height
    ))
}

/// null 停用；空数组仍检查尺寸，实况窗可在没有命中时展示暂停原因。
#[tauri::command]
pub fn set_shop_overlay(
    app: AppHandle,
    items: Option<Vec<Value>>,
) -> Result<Option<String>, String> {
    let mut pause = None;
    let mut rect = None;
    let mut targets = Vec::new();
    if let Some(items) = items {
        let game = game_client_rect();
        #[cfg(windows)]
        let (foreground, monitor) = game.map(|(_, hwnd)| shop_display(hwnd)).unwrap_or_default();
        #[cfg(not(windows))]
        let (foreground, monitor) = (false, None);
        let client = game.map(|(r, _)| r);
        pause = shop_pause(client, monitor);
        if foreground
            && pause.is_none()
            && !items.is_empty()
            && crate::hud::live_wanted()
            && crate::hud::live_visible_now(&app)
        {
            targets = items;
            rect = client;
        }
    }
    apply(&app, Change::Shop(targets), rect)?;
    Ok(pause)
}

/// 覆盖层当前状态（窗口挂载时补一次快照）。
#[tauri::command]
pub fn route_overlay_state() -> OverlayState {
    LAST.lock().map(|s| s.clone()).unwrap_or_default()
}

/// 游戏窗口被拖走 / 改分辨率时跟着走：只在覆盖层可见时每 1 s 对一次几何。
///
/// 不跟的话，窗口化玩游戏时把游戏拖到副屏，路线会留在原来的位置 —— 那时玩家只会觉得
/// 「它画错了」，不会想到是没跟窗口。
pub fn start_watch(app: AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_millis(1000));
        // 提示可见时实况窗每秒重新核对游戏客户区，由它负责跟随。
        if !LAST.lock().is_ok_and(|s| s.visible && s.shop.is_empty()) {
            continue;
        }
        let _ = apply(&app, Change::Follow, target_rect(&app));
    });
}

/// 诊断用：覆盖层当前盖住哪块屏（物理像素），null = 连主显示器都读不到。
#[tauri::command]
pub fn route_overlay_rect(app: AppHandle) -> Option<RectOut> {
    target_rect(&app)
}

#[cfg(test)]
mod tests {
    use super::*;

    const SIDE: RectOut = RectOut { x: -2560, y: -240, width: 2560, height: 1440 };
    const WINDOW: RectOut = RectOut { x: 20, y: 40, width: 1920, height: 1080 };

    #[test]
    fn shop_accepts_1080p_or_the_exact_monitor_bounds() {
        assert!(shop_pause(Some(WINDOW), None).is_none());
        assert!(shop_pause(Some(SIDE), Some(SIDE)).is_none());
        assert!(shop_pause(Some(RectOut { x: 0, ..SIDE }), Some(SIDE)).is_some());
        let small = RectOut { width: 1600, height: 900, ..WINDOW };
        assert!(shop_pause(Some(small), Some(SIDE)).unwrap().contains("1600×900"));
        assert!(shop_pause(None, None).unwrap().contains("未找到游戏窗口"));
    }

    #[test]
    fn route_and_shop_can_close_independently() {
        let mut state = OverlayState::default();
        let route = Some(serde_json::json!({"stageKey": "m01"}));
        let items = vec![serde_json::json!({"name": "卡达", "price": 0})];
        state.update(Change::Shop(items.clone()), Some(SIDE));
        state.update(Change::Route(route.clone()), Some(WINDOW));
        state.update(Change::Follow, Some(WINDOW));
        assert_eq!(state.rect, Some(SIDE));
        state.update(Change::Route(None), None);
        assert!(state.visible && state.payload.is_none());
        assert_eq!(state.shop, items);
        state.update(Change::Route(route.clone()), Some(SIDE));
        state.update(Change::Shop(Vec::new()), None);
        assert!(state.visible && state.shop.is_empty());
        assert_eq!(state.payload, route);
        state.update(Change::Follow, Some(WINDOW));
        assert_eq!(state.rect, Some(WINDOW));
        state.update(Change::Shop(items), Some(SIDE));
        state.update(Change::Clear, None);
        state.update(Change::Follow, Some(WINDOW));
        assert!(!state.visible && state.payload.is_none() && state.shop.is_empty());
        assert_eq!(state.rect, None);
    }
}
