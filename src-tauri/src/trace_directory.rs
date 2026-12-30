use serde::Serialize;
use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;
use tauri::{AppHandle, Manager};
use tauri_plugin_fs::FsExt;

const SUFFIXES: &[&str] = &[
    ".pftrace",
    ".pftrace.tar.gz",
    ".pftrace.tar",
    ".json.tar.gz",
    ".json.tar",
];

pub fn is_trace_file(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    SUFFIXES.iter().any(|suffix| name.ends_with(suffix))
}

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|dir| dir.join("trace-directory.json"))
        .map_err(|error| error.to_string())
}

fn check_directory(app: &AppHandle, directory: &Path) -> Result<(), String> {
    if !directory.is_absolute() || !app.fs_scope().is_allowed(directory) {
        return Err("请通过目录选择器授权监控目录".into());
    }
    Ok(())
}

#[tauri::command]
pub fn trace_directory(app: AppHandle) -> Result<Option<PathBuf>, String> {
    let contents = match fs::read(config_path(&app)?) {
        Ok(contents) => contents,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.to_string()),
    };
    let directory: Option<PathBuf> =
        serde_json::from_slice(&contents).map_err(|error| error.to_string())?;
    if let Some(path) = &directory {
        if !path.is_absolute() {
            return Err("监控目录路径无效".into());
        }
        // 目录选择器授予的权限仅在当前进程中有效，重启时恢复同一级目录的访问权限。
        app.fs_scope()
            .allow_directory(path, false)
            .map_err(|error| error.to_string())?;
    }
    Ok(directory)
}

#[tauri::command]
pub fn set_trace_directory(app: AppHandle, directory: Option<PathBuf>) -> Result<(), String> {
    if let Some(path) = &directory {
        check_directory(&app, path)?;
        if !path.is_dir() {
            return Err("监控目录不存在或无法访问".into());
        }
    }
    let path = config_path(&app)?;
    let contents = serde_json::to_vec(&directory).map_err(|error| error.to_string())?;
    let temp = path.with_extension(format!("{}.tmp", std::process::id()));
    fs::create_dir_all(path.parent().unwrap())
        .and_then(|_| fs::write(&temp, contents))
        .and_then(|_| fs::rename(&temp, &path))
        .map_err(|error| format!("保存监控目录失败：{error}"))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceFile {
    path: PathBuf,
    name: String,
    size: u64,
    modified_ms: i64,
}

fn scan(directory: &Path) -> io::Result<Vec<TraceFile>> {
    let mut files = Vec::new();
    for entry in fs::read_dir(directory)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if !is_trace_file(&name) {
            continue;
        }
        let metadata = match entry.metadata() {
            Ok(metadata) if metadata.is_file() => metadata,
            Ok(_) => continue,
            Err(error) if error.kind() == ErrorKind::NotFound => continue,
            Err(error) => return Err(error),
        };
        let modified_ms = match metadata.modified()?.duration_since(UNIX_EPOCH) {
            Ok(time) => time.as_millis() as i64,
            Err(error) => -(error.duration().as_millis() as i64),
        };
        files.push(TraceFile {
            path: entry.path(),
            name,
            size: metadata.len(),
            modified_ms,
        });
    }
    files.sort_unstable_by(|a, b| {
        b.modified_ms
            .cmp(&a.modified_ms)
            .then_with(|| a.name.cmp(&b.name))
    });
    Ok(files)
}

#[tauri::command]
pub async fn list_trace_files(app: AppHandle, directory: PathBuf) -> Result<Vec<TraceFile>, String> {
    check_directory(&app, &directory)?;
    tauri::async_runtime::spawn_blocking(move || scan(&directory))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| format!("读取监控目录失败：{error}"))
}
