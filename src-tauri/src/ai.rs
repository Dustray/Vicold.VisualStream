use reqwest::{redirect::Policy, Client, Url};
use serde_json::Value;
use std::{collections::HashMap, sync::Mutex, time::Duration};
use tokio::task::AbortHandle;

#[derive(Default)]
pub struct Requests(Mutex<HashMap<String, AbortHandle>>);

async fn complete(
    url: Url,
    key: String,
    body: Value,
    timeout_seconds: u64,
    round: u32,
) -> Result<Value, String> {
    let client = Client::builder()
        .redirect(Policy::none())
        .timeout(Duration::from_secs(timeout_seconds))
        .build()
        .map_err(|_| "无法初始化 AI 连接")?;
    let mut request = client.post(url).json(&body);
    if !key.is_empty() {
        request = request.bearer_auth(key);
    }
    let response = request.send().await.map_err(|error| {
        if error.is_timeout() {
            format!("AI 第 {round} 轮等待响应超时（{timeout_seconds} 秒）")
        } else {
            "无法连接 AI 接口".to_string()
        }
    })?;
    if !response.status().is_success() {
        return Err(format!("AI 接口返回 HTTP {}", response.status().as_u16()));
    }
    response.json().await.map_err(|error| {
        if error.is_timeout() {
            format!("AI 第 {round} 轮读取响应超时（{timeout_seconds} 秒）")
        } else {
            "AI 接口未返回有效 JSON".to_string()
        }
    })
}

#[tauri::command]
pub async fn ai_completion(
    requests: tauri::State<'_, Requests>,
    id: String,
    endpoint: String,
    key: String,
    body: Value,
    timeout_seconds: u64,
    round: u32,
) -> Result<Value, String> {
    if !(1..=3600).contains(&timeout_seconds) {
        return Err("AI 请求超时时间无效".into());
    }
    let url = Url::parse(&endpoint).map_err(|_| "AI 接口地址无效")?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("AI 接口地址无效".into());
    }
    let task = {
        let mut tasks = requests.0.lock().map_err(|_| "AI 请求状态异常")?;
        if tasks.contains_key(&id) {
            return Err("AI 请求编号重复".into());
        }
        let task = tokio::spawn(complete(url, key, body, timeout_seconds, round));
        tasks.insert(id.clone(), task.abort_handle());
        task
    };
    let result = task.await;
    requests
        .0
        .lock()
        .map_err(|_| "AI 请求状态异常")?
        .remove(&id);
    result.map_err(|_| "AI 请求已取消")?
}

#[tauri::command]
pub fn cancel_ai_completion(
    requests: tauri::State<'_, Requests>,
    id: String,
) -> Result<(), String> {
    let tasks = requests.0.lock().map_err(|_| "无法取消 AI 请求")?;
    if let Some(task) = tasks.get(&id) {
        task.abort();
    }
    Ok(())
}
