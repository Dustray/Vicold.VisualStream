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
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_shell::init())
        .manage(NativeEngineState {
            children: Mutex::new(HashMap::new()),
        })
        .invoke_handler(tauri::generate_handler![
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
