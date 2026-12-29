use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_fs::FsExt;
use windows_sys::Win32::UI::Shell::{
    SHChangeNotify, ShellExecuteW, SHCNE_ASSOCCHANGED, SHCNF_IDLIST,
};
use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
use winreg::{
    enums::{HKEY_CLASSES_ROOT, HKEY_CURRENT_USER, KEY_READ, KEY_WRITE},
    RegKey,
};

const SETTINGS: &str = r"Software\Vicold\VisualStream";
const PROG_ID: &str = "VisualStream.Trace";
const CAPABILITIES: &str = r"Software\Vicold\VisualStream\Capabilities";
const EXTENSIONS: &[&str] = &[".pftrace", ".tar", ".gz"];
const SUFFIXES: &[&str] = &[
    ".pftrace",
    ".pftrace.tar.gz",
    ".pftrace.tar",
    ".json.tar.gz",
    ".json.tar",
];

pub fn allow_multiple() -> std::io::Result<bool> {
    let user = RegKey::predef(HKEY_CURRENT_USER);
    match user
        .open_subkey(SETTINGS)
        .and_then(|key| key.get_value::<u32, _>("AllowMultiple"))
    {
        Ok(value) => Ok(value != 0),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(cfg!(debug_assertions)),
        Err(error) => Err(error),
    }
}

#[tauri::command]
pub fn instance_policy() -> Result<bool, String> {
    allow_multiple().map_err(|error| error.to_string())
}

#[tauri::command]
pub fn set_instance_policy(allow: bool) -> Result<(), String> {
    RegKey::predef(HKEY_CURRENT_USER)
        .create_subkey(SETTINGS)
        .and_then(|(key, _)| key.set_value("AllowMultiple", &u32::from(allow)))
        .map_err(|error| error.to_string())
}

fn open_command() -> std::io::Result<String> {
    Ok(format!(r#""{}" "%1""#, std::env::current_exe()?.display()))
}

pub fn register_associations() -> std::io::Result<()> {
    let user = RegKey::predef(HKEY_CURRENT_USER);
    let classes = user.open_subkey_with_flags(r"Software\Classes", KEY_READ | KEY_WRITE)?;
    let (trace, _) = classes.create_subkey(PROG_ID)?;
    trace.set_value("", &"VisualStream Trace")?;
    trace
        .create_subkey(r"shell\open\command")?
        .0
        .set_value("", &open_command()?)?;
    let (capabilities, _) = user.create_subkey(CAPABILITIES)?;
    capabilities.set_value("ApplicationName", &"VisualStream")?;
    capabilities.set_value("ApplicationDescription", &"VisualStream 推理记录回放")?;
    let (associations, _) = capabilities.create_subkey("FileAssociations")?;
    for extension in EXTENSIONS {
        associations.set_value(extension, &PROG_ID)?;
        let (open_with, _) = classes.create_subkey(format!(r"{extension}\OpenWithProgids"))?;
        open_with.set_value(PROG_ID, &"")?;
    }
    user.create_subkey(r"Software\RegisteredApplications")?
        .0
        .set_value("VisualStream", &CAPABILITIES)?;
    // 仅为尚无默认处理程序的专用扩展名建立默认关联。
    let default = match RegKey::predef(HKEY_CLASSES_ROOT)
        .open_subkey(".pftrace")
        .and_then(|key| key.get_value::<String, _>(""))
    {
        Ok(value) => value,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(error) => return Err(error),
    };
    if default.is_empty() {
        classes
            .create_subkey(".pftrace")?
            .0
            .set_value("", &PROG_ID)?;
    }
    notify_associations();
    Ok(())
}

pub fn unregister_associations() -> std::io::Result<()> {
    let user = RegKey::predef(HKEY_CURRENT_USER);
    let classes = user.open_subkey_with_flags(r"Software\Classes", KEY_READ | KEY_WRITE)?;
    let command = classes
        .open_subkey(format!(r"{PROG_ID}\shell\open\command"))
        .and_then(|key| key.get_value::<String, _>(""));
    match command {
        Ok(value) if value == open_command()? => (),
        Ok(_) => return Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    }
    for extension in EXTENSIONS {
        let key =
            classes.open_subkey_with_flags(format!(r"{extension}\OpenWithProgids"), KEY_WRITE);
        if let Err(error) = key.and_then(|key| key.delete_value(PROG_ID)) {
            if error.kind() != std::io::ErrorKind::NotFound {
                return Err(error);
            }
        }
    }
    let pftrace = classes.open_subkey_with_flags(".pftrace", KEY_READ | KEY_WRITE)?;
    if matches!(pftrace.get_value::<String, _>(""), Ok(value) if value == PROG_ID) {
        pftrace.delete_value("")?;
    }
    user.open_subkey_with_flags(r"Software\RegisteredApplications", KEY_WRITE)?
        .delete_value("VisualStream")?;
    user.delete_subkey_all(CAPABILITIES)?;
    classes.delete_subkey_all(PROG_ID)?;
    notify_associations();
    Ok(())
}

fn notify_associations() {
    unsafe {
        SHChangeNotify(
            SHCNE_ASSOCCHANGED as i32,
            SHCNF_IDLIST,
            std::ptr::null(),
            std::ptr::null(),
        )
    };
}

#[tauri::command]
pub fn configure_associations() -> Result<(), String> {
    register_associations().map_err(|error| error.to_string())?;
    let url: Vec<u16> = "ms-settings:defaultapps?registeredAppUser=VisualStream\0"
        .encode_utf16()
        .collect();
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            std::ptr::null(),
            url.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    if result as isize <= 32 {
        return Err("无法打开 Windows 默认应用设置".into());
    }
    Ok(())
}

#[derive(Default)]
pub struct PendingFiles(Mutex<Vec<PathBuf>>);

fn trace_paths(args: impl IntoIterator<Item = String>, cwd: &Path) -> Vec<PathBuf> {
    args.into_iter()
        .skip(1)
        .filter(|arg| {
            let name = arg.to_ascii_lowercase();
            SUFFIXES.iter().any(|suffix| name.ends_with(suffix))
        })
        .map(|arg| cwd.join(arg))
        .collect()
}

pub fn enqueue(app: &AppHandle, args: impl IntoIterator<Item = String>, cwd: &Path) {
    let paths = trace_paths(args, cwd);
    if paths.is_empty() {
        return;
    }
    app.state::<PendingFiles>().0.lock().unwrap().extend(paths);
    // 启动时前端可能还没订阅，文件保留到前端主动取走。
    if let Err(error) = app.emit("trace-files-pending", ()) {
        eprintln!("通知导入文件失败：{error}");
    }
}

pub fn forward(app: &AppHandle, args: Vec<String>, cwd: String) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
    enqueue(app, args, Path::new(&cwd));
}

#[tauri::command]
pub fn take_trace_files(app: AppHandle) -> Result<Vec<PathBuf>, String> {
    let pending = app.state::<PendingFiles>();
    let mut paths = pending.0.lock().map_err(|error| error.to_string())?;
    for path in paths.iter() {
        app.fs_scope()
            .allow_file(path)
            .map_err(|error| error.to_string())?;
    }
    Ok(std::mem::take(&mut *paths))
}
