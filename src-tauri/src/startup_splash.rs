//! 启动画面：在 WebView 加载完成前由原生窗口直接绘制，避免主窗口空白或加载提示闪烁。

use std::mem::size_of;
use std::ptr::null_mut;

use windows_sys::Win32::{
    Foundation::{COLORREF, HWND, LPARAM, LRESULT, RECT, WPARAM},
    Graphics::Gdi::{
        BeginPaint, CreateFontW, CreateRoundRectRgn, CreateSolidBrush, DeleteObject, DrawTextW,
        EndPaint, FillRect, SelectObject, SetBkMode, SetTextColor, SetWindowRgn, UpdateWindow,
        HGDIOBJ, PAINTSTRUCT, CLEARTYPE_QUALITY, CLIP_DEFAULT_PRECIS, DEFAULT_CHARSET,
        DEFAULT_PITCH, DT_CENTER, DT_SINGLELINE, DT_VCENTER, FW_SEMIBOLD, OUT_DEFAULT_PRECIS,
        TRANSPARENT,
    },
    System::LibraryLoader::GetModuleHandleW,
    UI::{
        HiDpi::{GetDpiForSystem, GetDpiForWindow},
        WindowsAndMessaging::{
            CreateWindowExW, DefWindowProcW, DestroyWindow, GetClientRect, GetSystemMetrics,
            IsWindow, LoadCursorW, RegisterClassExW, ShowWindow, CS_HREDRAW,
            CS_VREDRAW, IDC_ARROW, SM_CXSCREEN, SM_CYSCREEN, SW_SHOWNOACTIVATE, WM_CLOSE,
            WM_ERASEBKGND, WM_PAINT, WNDCLASSEXW, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
            WS_EX_TOPMOST, WS_POPUP, WS_VISIBLE,
        },
    },
};

const CLASS_NAME: &[u16] = &[
    b'V' as u16, b'S' as u16, b'S' as u16, b'p' as u16, b'l' as u16, b'a' as u16, b's' as u16,
    b'h' as u16, b'W' as u16, b'i' as u16, b'n' as u16, b'd' as u16, b'o' as u16, b'w' as u16,
    0,
];

const BG: COLORREF = 0x0016_0F0C;
const SURFACE: COLORREF = 0x005C_3625;
const BORDER: COLORREF = 0x0048_352A;
const TEXT_PRIMARY: COLORREF = 0x00F6_EDE8;
const TEXT_SECONDARY: COLORREF = 0x00CE_B19E;
const ACCENT: COLORREF = 0x00FF_C3A8;

fn wide(text: &str) -> Vec<u16> { text.encode_utf16().chain(Some(0)).collect() }

fn scaled(value: f64, dpi: u32) -> i32 { (value * dpi as f64 / 96.0).round() as i32 }

/// 创建并显示启动窗口，返回窗口句柄（isize），供 `close` 关闭。
pub fn show() -> Result<isize, String> {
    unsafe {
        let dpi = match GetDpiForSystem() {
            0 => 96,
            value => value,
        };
        let instance = GetModuleHandleW(null_mut());
        let background = CreateSolidBrush(BG);
        let class = WNDCLASSEXW {
            cbSize: size_of::<WNDCLASSEXW>() as u32,
            style: CS_HREDRAW | CS_VREDRAW,
            lpfnWndProc: Some(splash_window_proc),
            cbClsExtra: 0,
            cbWndExtra: 0,
            hInstance: instance,
            hIcon: null_mut(),
            hCursor: LoadCursorW(null_mut(), IDC_ARROW),
            hbrBackground: background,
            lpszMenuName: null_mut(),
            lpszClassName: CLASS_NAME.as_ptr(),
            hIconSm: null_mut(),
        };
        RegisterClassExW(&class);

        let width = scaled(340.0, dpi);
        let height = scaled(152.0, dpi);
        let screen_width = GetSystemMetrics(SM_CXSCREEN);
        let screen_height = GetSystemMetrics(SM_CYSCREEN);
        let x = (screen_width - width) / 2;
        let y = (screen_height - height) / 2;
        let title = wide("VisualStream");
        let hwnd = CreateWindowExW(
            WS_EX_TOOLWINDOW | WS_EX_TOPMOST | WS_EX_NOACTIVATE,
            CLASS_NAME.as_ptr(),
            title.as_ptr(),
            WS_POPUP | WS_VISIBLE,
            x,
            y,
            width,
            height,
            null_mut(),
            null_mut(),
            instance,
            null_mut(),
        );
        if hwnd.is_null() {
            return Err("无法创建启动窗口".into());
        }
        let radius = scaled(12.0, dpi);
        let region = CreateRoundRectRgn(0, 0, width + 1, height + 1, radius * 2, radius * 2);
        if !region.is_null() {
            SetWindowRgn(hwnd, region, 1);
        }
        ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        UpdateWindow(hwnd);
        Ok(hwnd as isize)
    }
}

pub fn close(hwnd: isize) {
    unsafe {
        let hwnd = hwnd as HWND;
        if !hwnd.is_null() && IsWindow(hwnd) != 0 {
            DestroyWindow(hwnd);
        }
    }
}

unsafe fn paint(hwnd: HWND) {
    let mut paint: PAINTSTRUCT = std::mem::zeroed();
    let hdc = BeginPaint(hwnd, &mut paint);
    let mut rect: RECT = std::mem::zeroed();
    GetClientRect(hwnd, &mut rect);
    let width = rect.right - rect.left;
    let height = rect.bottom - rect.top;
    let dpi = match GetDpiForWindow(hwnd) {
        0 => 96,
        value => value,
    };

    let background = CreateSolidBrush(BG);
    FillRect(hdc, &rect, background);
    DeleteObject(background as HGDIOBJ);

    // 细边框
    let border = CreateSolidBrush(BORDER);
    let thickness = scaled(1.0, dpi).max(1);
    let borders = [
        RECT { left: 0, top: 0, right: width, bottom: thickness },
        RECT { left: 0, top: height - thickness, right: width, bottom: height },
        RECT { left: 0, top: 0, right: thickness, bottom: height },
        RECT { left: width - thickness, top: 0, right: width, bottom: height },
    ];
    for line in &borders {
        FillRect(hdc, line, border);
    }
    DeleteObject(border as HGDIOBJ);

    // 品牌方块
    let mark = scaled(38.0, dpi);
    let mark_rect = RECT {
        left: (width - mark) / 2,
        top: scaled(24.0, dpi),
        right: (width + mark) / 2,
        bottom: scaled(24.0, dpi) + mark,
    };
    let surface = CreateSolidBrush(SURFACE);
    FillRect(hdc, &mark_rect, surface);
    DeleteObject(surface as HGDIOBJ);
    let mark_border = CreateSolidBrush(BORDER);
    let mark_line = scaled(1.0, dpi).max(1);
    let mark_edges = [
        RECT { left: mark_rect.left, top: mark_rect.top, right: mark_rect.right, bottom: mark_rect.top + mark_line },
        RECT { left: mark_rect.left, top: mark_rect.bottom - mark_line, right: mark_rect.right, bottom: mark_rect.bottom },
        RECT { left: mark_rect.left, top: mark_rect.top, right: mark_rect.left + mark_line, bottom: mark_rect.bottom },
        RECT { left: mark_rect.right - mark_line, top: mark_rect.top, right: mark_rect.right, bottom: mark_rect.bottom },
    ];
    for line in &mark_edges {
        FillRect(hdc, line, mark_border);
    }
    DeleteObject(mark_border as HGDIOBJ);

    SetBkMode(hdc, TRANSPARENT as i32);

    let logo_font = CreateFontW(
        -scaled(20.0, dpi),
        0,
        0,
        0,
        FW_SEMIBOLD as i32,
        0,
        0,
        0,
        DEFAULT_CHARSET as u32,
        OUT_DEFAULT_PRECIS as u32,
        CLIP_DEFAULT_PRECIS as u32,
        CLEARTYPE_QUALITY as u32,
        DEFAULT_PITCH as u32,
        wide("Segoe UI").as_ptr(),
    );
    let old = SelectObject(hdc, logo_font as HGDIOBJ);
    SetTextColor(hdc, ACCENT);
    let mut logo_rect = mark_rect;
    DrawTextW(hdc, wide("V").as_ptr(), -1, &mut logo_rect, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
    SelectObject(hdc, old);
    DeleteObject(logo_font as HGDIOBJ);

    let title_font = CreateFontW(
        -scaled(18.0, dpi),
        0,
        0,
        0,
        FW_SEMIBOLD as i32,
        0,
        0,
        0,
        DEFAULT_CHARSET as u32,
        OUT_DEFAULT_PRECIS as u32,
        CLIP_DEFAULT_PRECIS as u32,
        CLEARTYPE_QUALITY as u32,
        DEFAULT_PITCH as u32,
        wide("Segoe UI").as_ptr(),
    );
    let old = SelectObject(hdc, title_font as HGDIOBJ);
    SetTextColor(hdc, TEXT_PRIMARY);
    let mut title_rect = RECT {
        left: 0,
        top: scaled(70.0, dpi),
        right: width,
        bottom: scaled(98.0, dpi),
    };
    DrawTextW(hdc, wide("VisualStream").as_ptr(), -1, &mut title_rect, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
    SelectObject(hdc, old);
    DeleteObject(title_font as HGDIOBJ);

    let status_font = CreateFontW(
        -scaled(12.0, dpi),
        0,
        0,
        0,
        400,
        0,
        0,
        0,
        DEFAULT_CHARSET as u32,
        OUT_DEFAULT_PRECIS as u32,
        CLIP_DEFAULT_PRECIS as u32,
        CLEARTYPE_QUALITY as u32,
        DEFAULT_PITCH as u32,
        wide("Microsoft YaHei UI").as_ptr(),
    );
    let old = SelectObject(hdc, status_font as HGDIOBJ);
    SetTextColor(hdc, TEXT_SECONDARY);
    let mut status_rect = RECT {
        left: 0,
        top: scaled(102.0, dpi),
        right: width,
        bottom: scaled(124.0, dpi),
    };
    DrawTextW(hdc, wide("正在启动…").as_ptr(), -1, &mut status_rect, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
    SelectObject(hdc, old);
    DeleteObject(status_font as HGDIOBJ);

    EndPaint(hwnd, &paint);
}

unsafe extern "system" fn splash_window_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match msg {
        WM_PAINT => {
            paint(hwnd);
            0
        }
        WM_ERASEBKGND => 1,
        WM_CLOSE => {
            DestroyWindow(hwnd);
            0
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}
