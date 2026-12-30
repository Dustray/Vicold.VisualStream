//! 原生 Trace Processor sidecar 进程管理。
//!
//! 每个解析来源对应一个独立的 trace_processor_shell 进程（`server http` 模式），
//! 前端通过 ws://127.0.0.1:<port>/websocket 使用与 WASM 相同的 TraceProcessorRpc 协议通信。
//! 进程句柄集中保存在管理器中，来源关闭或应用退出时统一回收。

use std::collections::HashMap;
use std::net::TcpListener;
use std::sync::Mutex;

use tauri::AppHandle;
use tauri::Manager;
use tauri_plugin_shell::process::CommandChild;
use tauri_plugin_shell::ShellExt;

mod ai;
mod trace_directory;
mod window_state;
#[cfg(windows)]
mod desktop;
#[cfg(windows)]
mod snap_layout;
#[cfg(windows)]
mod startup_splash;

struct StartupState {
    splash: Mutex<Option<isize>>,
}

struct NativeEngineState {
    children: Mutex<HashMap<u32, CommandChild>>,
}

/// 选择一个空闲的回环端口，供 trace_processor 的 HTTP/WebSocket 服务使用。
fn pick_free_port() -> Result<u16, String> {
    let listener =
        TcpListener::bind(("127.0.0.1", 0)).map_err(|error| format!("无法分配本地端口：{error}"))?;
    let port = listener
        .local_addr()
        .map_err(|error| format!("无法读取本地端口：{error}"))?
        .port();
    Ok(port)
}

#[tauri::command]
fn native_engine_start(app: AppHandle) -> Result<u16, String> {
    let state = app.state::<NativeEngineState>();
    // 双重检查保证句柄唯一：先取一个候选 id，插入后再确认。
    let port = pick_free_port()?;
    let sidecar = app
        .shell()
        .sidecar("trace_processor_shell")
        .map_err(|error| format!("未找到原生 Trace Processor：{error}"))?;
    let origin_list = "http://127.0.0.1:5173,http://127.0.0.1:5174,http://localhost:5173,http://localhost:5174,tauri://localhost,https://tauri.localhost,http://tauri.localhost";
    let child = sidecar
        .args([
            "server",
            "http",
            "--port",
            &port.to_string(),
            "--additional-cors-origins",
            origin_list,
        ])
        .spawn()
        .map_err(|error| format!("启动原生 Trace Processor 失败：{error}"))?
        .1;
    let id = u32::from(port);
    state
        .children
        .lock()
        .map_err(|error| format!("内部状态异常：{error}"))?
        .insert(id, child);
    Ok(port)
}

#[tauri::command]
fn native_engine_stop(app: AppHandle, port: u16) -> Result<(), String> {
    let state = app.state::<NativeEngineState>();
    let mut children = state
        .children
        .lock()
        .map_err(|error| format!("内部状态异常：{error}"))?;
    if let Some(child) = children.remove(&u32::from(port)) {
        let _ = child.kill();
    }
    Ok(())
}

#[tauri::command]
fn app_ready(app: AppHandle) -> Result<(), String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "主窗口不存在".to_string())?;
    window.show().map_err(|error| format!("无法显示主窗口：{error}"))?;
    let _ = window.set_focus();
    Ok(())
}

#[tauri::command]
fn startup_complete(app: AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("main") {
        if !window.is_visible().unwrap_or(false) {
            let _ = window.show();
            let _ = window.set_focus();
        }
    }
    #[cfg(windows)]
    {
        if let Some(state) = app.try_state::<StartupState>() {
            let hwnd = state.splash.lock().ok().and_then(|mut guard| guard.take());
            if let Some(hwnd) = hwnd {
                app.run_on_main_thread(move || startup_splash::close(hwnd))
                    .map_err(|error| format!("无法关闭启动窗口：{error}"))?;
            }
        }
    }
    Ok(())
}

pub fn cleanup(app: &AppHandle) {
    if let Some(state) = app.try_state::<NativeEngineState>() {
        if let Ok(mut children) = state.children.lock() {
            for (_, child) in children.drain() {
                let _ = child.kill();
            }
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(windows)]
    if let Some(result) = match std::env::args().nth(1).as_deref() {
        Some("--register-associations") => Some(desktop::register_associations()),
        Some("--unregister-associations") => Some(desktop::unregister_associations()),
        _ => None,
    } {
        if let Err(error) = result {
            eprintln!("文件关联操作失败：{error}");
            std::process::exit(1);
        }
        return;
    }
    let builder = tauri::Builder::default();
    #[cfg(windows)]
    let builder = {
        let builder = builder.manage(desktop::PendingFiles::default());
        if desktop::allow_multiple().expect("无法读取客户端启动策略") {
            builder
        } else {
            builder.plugin(tauri_plugin_single_instance::init(desktop::forward))
        }
    };
    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_shell::init())
        .manage(ai::Requests::default())
        .manage(NativeEngineState {
            children: Mutex::new(HashMap::new()),
        })
        .setup(|app| {
            if let Some(window) = app.get_webview_window("main") {
                window_state::initialize(app.handle(), &window);
            }
            #[cfg(windows)]
            {
                desktop::enqueue(app.handle(), std::env::args(), &std::env::current_dir()?);
                let splash = match startup_splash::show() {
                    Ok(hwnd) => Some(hwnd),
                    Err(error) => {
                        eprintln!("创建启动画面失败：{error}");
                        None
                    }
                };
                app.manage(StartupState {
                    splash: Mutex::new(splash),
                });
                if let Some(window) = app.get_webview_window("main") {
                    if let Err(error) = snap_layout::install(&window) {
                        eprintln!("初始化窗口贴靠布局失败：{error}");
                    }
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            app_ready,
            startup_complete,
            ai::ai_completion,
            ai::cancel_ai_completion,
            trace_directory::trace_directory,
            trace_directory::set_trace_directory,
            trace_directory::list_trace_files,
            #[cfg(windows)]
            desktop::instance_policy,
            #[cfg(windows)]
            desktop::set_instance_policy,
            #[cfg(windows)]
            desktop::take_trace_files,
            #[cfg(windows)]
            desktop::configure_associations,
            native_engine_start,
            native_engine_stop
        ])
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                cleanup(window.app_handle());
            }
        })
        .run(tauri::generate_context!())
        .expect("Failed to start VisualStream")
}
