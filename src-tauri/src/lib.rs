use rand::RngCore;
use serde::Serialize;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use tauri::{Manager, RunEvent, State};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

const DEFAULT_PORT: u16 = 47321;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeInfo {
    pub url: String,
    pub port: u16,
    pub token: String,
    pub app_version: String,
    pub error: Option<String>,
}

struct BridgeState {
    info: BridgeInfo,
    child: Mutex<Option<Child>>,
}

fn generate_token() -> String {
    let mut bytes = [0u8; 24];
    rand::thread_rng().fill_bytes(&mut bytes);
    bytes.iter().map(|b| format!("{:02x}", b)).collect()
}

fn clean_path(p: PathBuf) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        let s = p.to_string_lossy();
        if let Some(stripped) = s.strip_prefix(r"\\?\") {
            return PathBuf::from(stripped);
        }
    }
    p
}

fn resolve_bridge_script() -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();

    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            // Bundled release resources (Tauri puts resources right next to exe or under resources/)
            candidates.push(dir.join("mcp-server").join("dist").join("bridge.js"));
            candidates.push(dir.join("resources").join("mcp-server").join("dist").join("bridge.js"));
            // Walk up from target/debug or target/release during dev
            let mut cursor = dir.to_path_buf();
            for _ in 0..4 {
                if let Some(p) = cursor.parent() {
                    cursor = p.to_path_buf();
                    candidates.push(cursor.join("mcp-server").join("dist").join("bridge.js"));
                }
            }
        }
    }

    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("mcp-server").join("dist").join("bridge.js"));
        if let Some(parent) = cwd.parent() {
            candidates.push(parent.join("mcp-server").join("dist").join("bridge.js"));
        }
    }

    candidates.into_iter().map(clean_path).find(|p| p.is_file())
}

fn resolve_node_binary() -> PathBuf {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("node").join("node.exe"));
            candidates.push(dir.join("resources").join("node").join("node.exe"));
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Ok(pf) = std::env::var("ProgramFiles") {
            candidates.push(PathBuf::from(pf).join("nodejs").join("node.exe"));
        }
        if let Ok(pfx86) = std::env::var("ProgramFiles(x86)") {
            candidates.push(PathBuf::from(pfx86).join("nodejs").join("node.exe"));
        }
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            candidates.push(PathBuf::from(local).join("Programs").join("nodejs").join("node.exe"));
        }
    }
    for c in candidates {
        if c.is_file() {
            return c;
        }
    }
    PathBuf::from("node")
}

fn spawn_bridge(port: u16, token: &str) -> Result<Child, String> {
    let script = resolve_bridge_script().ok_or_else(|| {
        "Could not locate mcp-server/dist/bridge.js. Reinstall YouAndTik or run `npm run mcp:build`.".to_string()
    })?;

    let node_bin = resolve_node_binary();
    let mut cmd = Command::new(&node_bin);
    cmd.arg(&script)
        .env("YOUANDTIK_BRIDGE_PORT", port.to_string())
        .env("YOUANDTIK_BRIDGE_TOKEN", token)
        .env("YOUANDTIK_APP_VERSION", env!("CARGO_PKG_VERSION"))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());

    #[cfg(target_os = "windows")]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    cmd.spawn()
        .map_err(|e| format!("Failed to start Node bridge ({}). Install Node.js 20+ from https://nodejs.org or run install-deps.ps1. Error: {}", node_bin.display(), e))
}

#[tauri::command]
fn get_bridge_info(state: State<'_, BridgeState>) -> BridgeInfo {
    state.info.clone()
}

#[tauri::command]
fn restart_bridge(state: State<'_, BridgeState>) -> Result<BridgeInfo, String> {
    let mut guard = state.child.lock().map_err(|_| "Lock error".to_string())?;
    if let Some(mut existing) = guard.take() {
        let _ = existing.kill();
        let _ = existing.wait();
    }
    let child = spawn_bridge(state.info.port, &state.info.token)?;
    *guard = Some(child);
    let mut next = state.info.clone();
    next.error = None;
    Ok(next)
}

#[tauri::command]
fn quit_app(app_handle: tauri::AppHandle) {
    app_handle.exit(0);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let port = std::env::var("YOUANDTIK_BRIDGE_PORT")
        .ok()
        .and_then(|v| v.parse::<u16>().ok())
        .unwrap_or(DEFAULT_PORT);
    let token = generate_token();

    let (child, error) = match spawn_bridge(port, &token) {
        Ok(c) => (Some(c), None),
        Err(err) => (None, Some(err)),
    };

    let state = BridgeState {
        info: BridgeInfo {
            url: format!("http://127.0.0.1:{}", port),
            port,
            token,
            app_version: env!("CARGO_PKG_VERSION").to_string(),
            error,
        },
        child: Mutex::new(child),
    };

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .manage(state)
        .invoke_handler(tauri::generate_handler![get_bridge_info, restart_bridge, quit_app])
        .build(tauri::generate_context!())
        .expect("error while building YouAndTik");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            let state = app_handle.state::<BridgeState>();
            let mut maybe_child = state.child.lock().ok().and_then(|mut g| g.take());
            if let Some(ref mut child) = maybe_child {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    });
}
