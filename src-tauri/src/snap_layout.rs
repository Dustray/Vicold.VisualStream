//! Windows 11 贴靠布局支持。
//!
//! WebView2 作为子窗口覆盖整个客户区，父窗口的 `WM_NCHITTEST` 无法命中网页里的最大化按钮。
//! 这里在最大化按钮正上方创建一个透明的原生子窗口，由它返回 `HTMAXBUTTON`，
//! 让系统弹出贴靠布局；同时把悬停状态回报给前端，并接管点击切换最大化/还原。

use std::ffi::c_void;
use std::mem::size_of;
use std::ptr::null_mut;

use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use windows_sys::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM},
    System::LibraryLoader::GetModuleHandleW,
    UI::{
        HiDpi::GetDpiForWindow,
        Input::KeyboardAndMouse::{TrackMouseEvent, TME_LEAVE, TME_NONCLIENT, TRACKMOUSEEVENT},
        Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
        WindowsAndMessaging::{
            CreateWindowExW, DefWindowProcW, DestroyWindow, GetClientRect, GetPropW,
            GetWindowLongPtrW, IsWindow, IsZoomed, LoadCursorW, RegisterClassExW, RemovePropW,
            SendMessageW, SetCursor, SetPropW, SetWindowLongPtrW, SetWindowPos, CREATESTRUCTW,
            GWLP_USERDATA, HTMAXBUTTON, IDC_ARROW, SC_MAXIMIZE, SC_RESTORE, SWP_NOACTIVATE,
            SWP_SHOWWINDOW, WM_DPICHANGED, WM_NCCREATE, WM_NCDESTROY, WM_NCHITTEST,
            WM_NCLBUTTONDOWN, WM_NCLBUTTONUP, WM_NCMOUSELEAVE, WM_SETCURSOR, WM_SIZE,
            WM_SYSCOMMAND, WNDCLASSEXW, WS_CHILD, WS_CLIPSIBLINGS, WS_VISIBLE,
        },
    },
};

const OVERLAY_CLASS: &[u16] = &[
    b'V' as u16, b'S' as u16, b'S' as u16, b'n' as u16, b'a' as u16, b'p' as u16, b'O' as u16,
    b'v' as u16, b'e' as u16, b'r' as u16, b'l' as u16, b'a' as u16, b'y' as u16, 0,
];
const CHILD_PROP: &[u16] = &[
    b'V' as u16, b'S' as u16, b'S' as u16, b'n' as u16, b'a' as u16, b'p' as u16, b'C' as u16,
    b'h' as u16, b'i' as u16, b'l' as u16, b'd' as u16, 0,
];

const SUBCLASS_ID: usize = 0x5653_534E_4150;

/// 与 `src/style.css` 中 `.app-header` 高度及 `WindowControls.vue` 按钮宽度保持一致（CSS 像素）。
const HEADER_HEIGHT: f64 = 40.0;
const MAXIMIZE_BUTTON_WIDTH: f64 = 46.0;
const CLOSE_BUTTON_WIDTH: f64 = 46.0;

const SNAP_ENTER: &str = "visualstream://snap/mouseenter";
const SNAP_LEAVE: &str = "visualstream://snap/mouseleave";

struct OverlayState {
    parent: HWND,
    hovering: bool,
    app: AppHandle,
    label: String,
}

pub fn install(window: &WebviewWindow) -> Result<(), String> {
    let raw = window.hwnd().map_err(|error| format!("无法获取窗口句柄：{error}"))?;
    let parent = raw.0 as isize;
    let app = window.app_handle().clone();
    let label = window.label().to_owned();
    window
        .run_on_main_thread(move || {
            if let Err(error) = unsafe { install_on_main(parent as HWND, app, label) } {
                eprintln!("初始化窗口贴靠布局失败：{error}");
            }
        })
        .map_err(|error| format!("无法调度窗口贴靠布局初始化：{error}"))
}

unsafe fn install_on_main(parent: HWND, app: AppHandle, label: String) -> Result<(), String> {
    if IsWindow(parent) == 0 {
        return Err("主窗口句柄无效".into());
    }
    let instance = GetModuleHandleW(null_mut());
    let class = WNDCLASSEXW {
        cbSize: size_of::<WNDCLASSEXW>() as u32,
        style: 0,
        lpfnWndProc: Some(overlay_window_proc),
        cbClsExtra: 0,
        cbWndExtra: 0,
        hInstance: instance,
        hIcon: null_mut(),
        hCursor: LoadCursorW(null_mut(), IDC_ARROW),
        hbrBackground: null_mut(),
        lpszMenuName: null_mut(),
        lpszClassName: OVERLAY_CLASS.as_ptr(),
        hIconSm: null_mut(),
    };
    RegisterClassExW(&class);

    let state = Box::into_raw(Box::new(OverlayState { parent, hovering: false, app, label }));
    let child = CreateWindowExW(
        0,
        OVERLAY_CLASS.as_ptr(),
        null_mut(),
        WS_CHILD | WS_VISIBLE | WS_CLIPSIBLINGS,
        0,
        0,
        0,
        0,
        parent,
        null_mut(),
        instance,
        state as *const c_void,
    );
    if child.is_null() {
        drop(Box::from_raw(state));
        return Err("无法创建最大化按钮命中区域".into());
    }
    SetPropW(parent, CHILD_PROP.as_ptr(), child as _);
    position_overlay(parent, child);
    if SetWindowSubclass(parent, Some(parent_subclass_proc), SUBCLASS_ID, 0) == 0 {
        DestroyWindow(child);
        return Err("无法监听窗口尺寸变化".into());
    }
    Ok(())
}

fn scaled(value: f64, dpi: u32) -> i32 { (value * dpi as f64 / 96.0).round() as i32 }

unsafe fn position_overlay(parent: HWND, child: HWND) {
    let mut rect: RECT = std::mem::zeroed();
    if GetClientRect(parent, &mut rect) == 0 {
        return;
    }
    let dpi = match GetDpiForWindow(parent) {
        0 => 96,
        value => value,
    };
    let button_width = scaled(MAXIMIZE_BUTTON_WIDTH, dpi);
    let close_width = scaled(CLOSE_BUTTON_WIDTH, dpi);
    let height = scaled(HEADER_HEIGHT, dpi);
    let width = rect.right - rect.left;
    let x = (width - close_width - button_width).max(0);
    SetWindowPos(child, null_mut(), x, 0, button_width, height, SWP_NOACTIVATE | SWP_SHOWWINDOW);
}

unsafe fn toggle_maximize(parent: HWND) {
    let command = if IsZoomed(parent) != 0 { SC_RESTORE } else { SC_MAXIMIZE };
    SendMessageW(parent, WM_SYSCOMMAND, command as WPARAM, 0);
}

fn notify_hover(state: &mut OverlayState, hovering: bool) {
    if state.hovering == hovering {
        return;
    }
    state.hovering = hovering;
    let _ = state.app.emit_to(state.label.as_str(), if hovering { SNAP_ENTER } else { SNAP_LEAVE }, ());
}

unsafe extern "system" fn overlay_window_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match msg {
        WM_NCCREATE => {
            let create = lparam as *const CREATESTRUCTW;
            if !create.is_null() {
                let state = (*create).lpCreateParams as *mut OverlayState;
                SetWindowLongPtrW(hwnd, GWLP_USERDATA, state as isize);
            }
            return DefWindowProcW(hwnd, msg, wparam, lparam);
        }
        WM_NCDESTROY => {
            let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut OverlayState;
            if !ptr.is_null() {
                let mut state = Box::from_raw(ptr);
                notify_hover(&mut state, false);
                SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
            }
            return DefWindowProcW(hwnd, msg, wparam, lparam);
        }
        WM_NCHITTEST => {
            let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut OverlayState;
            if !ptr.is_null() {
                let state = &mut *ptr;
                if !state.hovering {
                    notify_hover(state, true);
                    let mut track = TRACKMOUSEEVENT {
                        cbSize: size_of::<TRACKMOUSEEVENT>() as u32,
                        dwFlags: TME_LEAVE | TME_NONCLIENT,
                        hwndTrack: hwnd,
                        dwHoverTime: 0,
                    };
                    TrackMouseEvent(&mut track);
                }
                return HTMAXBUTTON as LRESULT;
            }
        }
        WM_NCMOUSELEAVE => {
            let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut OverlayState;
            if !ptr.is_null() {
                notify_hover(&mut *ptr, false);
            }
            return DefWindowProcW(hwnd, msg, wparam, lparam);
        }
        WM_NCLBUTTONDOWN => {
            if wparam == HTMAXBUTTON as usize {
                let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *const OverlayState;
                if !ptr.is_null() {
                    toggle_maximize((*ptr).parent);
                }
                return 0;
            }
        }
        WM_NCLBUTTONUP if wparam == HTMAXBUTTON as usize => return 0,
        WM_SETCURSOR => {
            SetCursor(LoadCursorW(null_mut(), IDC_ARROW));
            return 1;
        }
        _ => {}
    }
    DefWindowProcW(hwnd, msg, wparam, lparam)
}

unsafe extern "system" fn parent_subclass_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _subclass_id: usize,
    _ref_data: usize,
) -> LRESULT {
    match msg {
        WM_SIZE => {
            let result = DefSubclassProc(hwnd, msg, wparam, lparam);
            let child = GetPropW(hwnd, CHILD_PROP.as_ptr()) as HWND;
            if !child.is_null() {
                position_overlay(hwnd, child);
            }
            return result;
        }
        WM_DPICHANGED => {
            let result = DefSubclassProc(hwnd, msg, wparam, lparam);
            let child = GetPropW(hwnd, CHILD_PROP.as_ptr()) as HWND;
            if !child.is_null() {
                position_overlay(hwnd, child);
            }
            return result;
        }
        WM_NCDESTROY => {
            let child = RemovePropW(hwnd, CHILD_PROP.as_ptr()) as HWND;
            if !child.is_null() {
                DestroyWindow(child);
            }
            RemoveWindowSubclass(hwnd, Some(parent_subclass_proc), SUBCLASS_ID);
            return DefSubclassProc(hwnd, msg, wparam, lparam);
        }
        _ => {}
    }
    DefSubclassProc(hwnd, msg, wparam, lparam)
}
