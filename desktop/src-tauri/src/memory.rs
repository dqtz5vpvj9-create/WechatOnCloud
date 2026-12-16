use std::sync::atomic::Ordering;
use tauri::{menu::CheckMenuItem, AppHandle, Manager, WebviewWindow, Wry};

use super::{TaskbarState, MAIN_WINDOW, TRAY_PREVIEW_WINDOW};

fn enabled(saved: Option<&str>, physical_bytes: Option<u64>) -> bool {
    match saved.map(str::trim) {
        Some("on") => true,
        Some("off") => false,
        _ => matches!(physical_bytes, Some(bytes) if bytes > 0 && bytes <= 8 * 1024 * 1024 * 1024),
    }
}

fn preference(app: &AppHandle) -> Option<std::path::PathBuf> {
    Some(app.path().app_config_dir().ok()?.join("extreme-memory"))
}

pub fn menu_item(app: &AppHandle) -> tauri::Result<CheckMenuItem<Wry>> {
    let saved = preference(app).and_then(|path| std::fs::read_to_string(path).ok());
    let bytes = std::process::Command::new("/usr/sbin/sysctl")
        .args(["-n", "hw.memsize"])
        .output()
        .ok()
        .filter(|output| output.status.success())
        .and_then(|output| String::from_utf8(output.stdout).ok())
        .and_then(|text| text.trim().parse().ok());
    let active = enabled(saved.as_deref(), bytes);
    app.state::<TaskbarState>()
        .extreme_memory
        .store(active, Ordering::Release);
    CheckMenuItem::with_id(
        app,
        "memory",
        "极致省内存（隐藏 20 秒后暂停画面）",
        true,
        active,
        None::<&str>,
    )
}

pub fn sync(window: &WebviewWindow) {
    let active = window
        .state::<TaskbarState>()
        .extreme_memory
        .load(Ordering::Acquire);
    let visible = window.is_visible().unwrap_or(true);
    let _ = window.eval(format!("window.__yunweiMemoryMode?.({active},{visible})"));
}

pub fn change(app: &AppHandle, item: &CheckMenuItem<Wry>) {
    let Ok(active) = item.is_checked() else {
        return;
    };
    let state = app.state::<TaskbarState>();
    state.extreme_memory.store(active, Ordering::Release);
    if let Some(path) = preference(app) {
        let saved = std::fs::create_dir_all(path.parent().unwrap())
            .and_then(|_| std::fs::write(path, if active { "on" } else { "off" }));
        if let Err(error) = saved {
            eprintln!("Could not persist memory preference: {error}");
        }
    }
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        sync(&window);
    }
    if active {
        if let Some(preview) = app.get_webview_window(TRAY_PREVIEW_WINDOW) {
            if !preview.is_visible().unwrap_or(true) {
                let _ = preview.destroy();
            }
        }
    }
    super::update_tray_tooltip(app, state.unread.load(Ordering::Relaxed));
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn defaults_to_small_macs_and_honours_explicit_choices() {
        let gib = 1_u64 << 30;
        assert!(enabled(None, Some(8 * gib)));
        assert!(!enabled(None, Some(16 * gib)));
        assert!(!enabled(None, None));
        assert!(!enabled(None, Some(0)));
        assert!(!enabled(Some("off\n"), Some(8 * gib)));
        assert!(enabled(Some("on"), Some(16 * gib)));
    }
}
