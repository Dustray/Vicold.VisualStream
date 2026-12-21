//! 窗口大小、位置与最大化状态记忆。
//!
//! 状态保存在应用配置目录的 `window-state.json` 中。只保存非最大化、非最小化时的
//! 正常窗口边界；启动时若保存的位置不在任何现有显示器可见范围内，则保留尺寸并在
//! 主显示器工作区居中。

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Monitor, PhysicalPosition, PhysicalSize, WebviewWindow, WindowEvent};

/// 与 `tauri.conf.json` 中的 `minWidth` / `minHeight` 保持一致。
const MIN_WIDTH: u32 = 1040;
const MIN_HEIGHT: u32 = 700;
const MAX_WIDTH: u32 = 16384;
const MAX_HEIGHT: u32 = 16384;
const STATE_FILE: &str = "window-state.json";
/// 判定已保存窗口仍在当前显示器可见范围内所需的最小重叠区域。
const MIN_VISIBLE_WIDTH: i32 = 120;
const MIN_VISIBLE_HEIGHT: i32 = 48;

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize)]
struct WindowState {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    maximized: bool,
}

pub struct WindowMemory {
    state: Mutex<WindowState>,
    pending: AtomicBool,
}

/// 读取并恢复上次窗口状态，然后开始监听移动与缩放事件。
pub fn initialize(app: &AppHandle, window: &WebviewWindow) {
    let restored = load(app)
        .filter(|state| state.width > 0 && state.height > 0 && state.width <= MAX_WIDTH && state.height <= MAX_HEIGHT)
        .and_then(|state| apply(window, state))
        .or_else(|| current_state(window));
    let state = restored.unwrap_or(WindowState {
        width: 1600,
        height: 1000,
        x: 0,
        y: 0,
        maximized: false,
    });
    app.manage(WindowMemory {
        state: Mutex::new(state),
        pending: AtomicBool::new(false),
    });

    let handle = app.clone();
    let listener_window = window.clone();
    window.on_window_event(move |event| handle_event(&handle, &listener_window, event));
}

fn apply(window: &WebviewWindow, saved: WindowState) -> Option<WindowState> {
    let width = saved.width.clamp(MIN_WIDTH, MAX_WIDTH);
    let height = saved.height.clamp(MIN_HEIGHT, MAX_HEIGHT);
    let size = PhysicalSize::new(width, height);
    let mut position = PhysicalPosition::new(saved.x, saved.y);
    if !position_visible(window, position, size) {
        position = centered_position(window, size).unwrap_or(position);
    }
    let _ = window.set_size(size);
    let _ = window.set_position(position);
    if saved.maximized {
        let _ = window.maximize();
    }
    Some(WindowState {
        x: position.x,
        y: position.y,
        width,
        height,
        maximized: saved.maximized,
    })
}

fn current_state(window: &WebviewWindow) -> Option<WindowState> {
    let size = window.inner_size().ok()?;
    if size.width == 0 || size.height == 0 {
        return None;
    }
    let position = window.outer_position().ok()?;
    Some(WindowState {
        x: position.x,
        y: position.y,
        width: size.width,
        height: size.height,
        maximized: window.is_maximized().unwrap_or(false),
    })
}

fn position_visible(window: &WebviewWindow, position: PhysicalPosition<i32>, size: PhysicalSize<u32>) -> bool {
    let monitors = match window.available_monitors() {
        Ok(monitors) if !monitors.is_empty() => monitors,
        _ => return true,
    };
    let left = position.x;
    let top = position.y;
    let right = left.saturating_add(size.width as i32);
    let bottom = top.saturating_add(size.height as i32);
    monitors.iter().any(|monitor| {
        let area = monitor.work_area();
        let area_left = area.position.x;
        let area_top = area.position.y;
        let area_right = area_left.saturating_add(area.size.width as i32);
        let area_bottom = area_top.saturating_add(area.size.height as i32);
        let overlap_width = right.min(area_right) - left.max(area_left);
        let overlap_height = bottom.min(area_bottom) - top.max(area_top);
        overlap_width >= MIN_VISIBLE_WIDTH.min(size.width as i32)
            && overlap_height >= MIN_VISIBLE_HEIGHT.min(size.height as i32)
    })
}

fn centered_position(window: &WebviewWindow, size: PhysicalSize<u32>) -> Option<PhysicalPosition<i32>> {
    let monitor: Monitor = window.primary_monitor().ok().flatten()?;
    let area = monitor.work_area();
    let x = area.position.x + ((area.size.width as i32 - size.width as i32).max(0)) / 2;
    let y = area.position.y + ((area.size.height as i32 - size.height as i32).max(0)) / 2;
    Some(PhysicalPosition::new(x, y))
}

fn refresh(window: &WebviewWindow, state: &mut WindowState) -> bool {
    let minimized = window.is_minimized().unwrap_or(false);
    if minimized {
        return false;
    }
    let mut changed = false;
    let maximized = window.is_maximized().unwrap_or(false);
    if state.maximized != maximized {
        state.maximized = maximized;
        changed = true;
    }
    if !maximized {
        if let Ok(size) = window.inner_size() {
            if size.width > 0 && size.height > 0 && (state.width != size.width || state.height != size.height) {
                state.width = size.width;
                state.height = size.height;
                changed = true;
            }
        }
        if let Ok(position) = window.outer_position() {
            if state.x != position.x || state.y != position.y {
                state.x = position.x;
                state.y = position.y;
                changed = true;
            }
        }
    }
    changed
}

fn handle_event(app: &AppHandle, window: &WebviewWindow, event: &WindowEvent) {
    match event {
        WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
            let Some(memory) = app.try_state::<WindowMemory>() else { return };
            let Ok(mut state) = memory.state.lock() else { return };
            if refresh(window, &mut state) {
                drop(state);
                schedule_save(app);
            }
        }
        WindowEvent::CloseRequested { .. } => {
            let Some(memory) = app.try_state::<WindowMemory>() else { return };
            let Ok(mut state) = memory.state.lock() else { return };
            refresh(window, &mut state);
            let snapshot = *state;
            drop(state);
            if let Err(error) = write_state(app, &snapshot) {
                eprintln!("保存窗口状态失败：{error}");
            }
        }
        WindowEvent::Destroyed => save_now(app),
        _ => {}
    }
}

fn schedule_save(app: &AppHandle) {
    let Some(memory) = app.try_state::<WindowMemory>() else { return };
    if memory.pending.swap(true, Ordering::SeqCst) {
        return;
    }
    let handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(350));
        let Some(memory) = handle.try_state::<WindowMemory>() else { return };
        memory.pending.store(false, Ordering::SeqCst);
        let Ok(state) = memory.state.lock() else { return };
        if let Err(error) = write_state(&handle, &state) {
            eprintln!("保存窗口状态失败：{error}");
        }
    });
}

fn save_now(app: &AppHandle) {
    let Some(memory) = app.try_state::<WindowMemory>() else { return };
    let Ok(state) = memory.state.lock() else { return };
    if let Err(error) = write_state(app, &state) {
        eprintln!("保存窗口状态失败：{error}");
    }
}

fn state_path(app: &AppHandle) -> Result<PathBuf, String> {
    let directory = app
        .path()
        .app_config_dir()
        .map_err(|error| format!("无法定位配置目录：{error}"))?;
    fs::create_dir_all(&directory).map_err(|error| format!("无法创建配置目录：{error}"))?;
    Ok(directory.join(STATE_FILE))
}

fn load(app: &AppHandle) -> Option<WindowState> {
    let path = state_path(app).ok()?;
    let text = fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

fn write_state(app: &AppHandle, state: &WindowState) -> Result<(), String> {
    let path = state_path(app)?;
    let temporary = path.with_extension("json.tmp");
    let contents = serde_json::to_string_pretty(state).map_err(|error| format!("无法序列化窗口状态：{error}"))?;
    fs::write(&temporary, contents).map_err(|error| format!("无法写入窗口状态：{error}"))?;
    if fs::rename(&temporary, &path).is_err() {
        let _ = fs::remove_file(&path);
        fs::rename(&temporary, &path).map_err(|error| format!("无法保存窗口状态：{error}"))?;
    }
    Ok(())
}
