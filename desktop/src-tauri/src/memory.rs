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
        "极致省内存（隐藏 20 秒后释放画面，返回即重连）",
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
    #[cfg(target_os = "macos")]
    track_visibility(
        window.app_handle(),
        visible && !window.is_minimized().unwrap_or(false),
    );
}

// App Nap can delay a WebKit timer while the window is hidden. The native
// one-shot also releases WebKit's memory cache without clearing stored logins.
#[cfg(target_os = "macos")]
pub fn track_visibility(app: &AppHandle, shown: bool) {
    use block2::RcBlock;
    use objc2_foundation::{NSDate, NSSet};
    use objc2_web_kit::{WKWebView, WKWebsiteDataTypeMemoryCache};

    let state = app.state::<TaskbarState>();
    let generation = state
        .display_generation
        .fetch_add(1, Ordering::AcqRel)
        .wrapping_add(1);
    if shown || !state.extreme_memory.load(Ordering::Acquire) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(20)).await;
        let ui = app.clone();
        let _ = app.run_on_main_thread(move || {
            let state = ui.state::<TaskbarState>();
            if state.display_generation.load(Ordering::Acquire) != generation
                || !state.extreme_memory.load(Ordering::Acquire)
            {
                return;
            }
            let Some(window) = ui.get_webview_window(MAIN_WINDOW) else {
                return;
            };
            if window.is_visible().unwrap_or(true) && !window.is_minimized().unwrap_or(false) {
                return;
            }
            let _ = window.eval("window.__yunweiSuspendNow?.()");
            let _ = window.with_webview(move |webview| {
                // SAFETY: Tauri supplies the live WKWebView on its UI thread.
                // Use its own data store and only Apple's in-memory cache type.
                unsafe {
                    let Some(view) = webview.inner().cast::<WKWebView>().as_ref() else {
                        return;
                    };
                    let types = NSSet::setWithObject(WKWebsiteDataTypeMemoryCache);
                    let done = RcBlock::new(|| {});
                    view.configuration()
                        .websiteDataStore()
                        .removeDataOfTypes_modifiedSince_completionHandler(
                            &types,
                            &NSDate::distantPast(),
                            &done,
                        );
                }
            });
        });
    });
}

/// A bounded opt-in check for the installed Mac app. Only record flags and timing,
/// never an account, location, title, notification payload or arbitrary JS result.
#[cfg(target_os = "macos")]
pub fn check_window(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let start = tokio::time::Instant::now();
        for seconds in [10, 45, 55, 75, 105, 115] {
            tokio::time::sleep_until(start + std::time::Duration::from_secs(seconds)).await;
            let Some(window) = app.get_webview_window(MAIN_WINDOW) else {
                break;
            };
            let enabled = app
                .state::<TaskbarState>()
                .extreme_memory
                .load(Ordering::Acquire);
            let _ = window.eval_with_callback(
                r#"(() => {
                    window.__yunweiMeasureResume = true;
                    return [typeof window.__yunweiMemoryMode === 'function', !!document.hidden,
                    !!window.__yunweiDisplaySuspended, !!window.__WOC_LIVE_NOTIFICATIONS_READY__,
                    !!document.querySelector('iframe.iv-frame:not([src="about:blank"])'),
                    !!document.querySelector('iframe.iv-frame')?.contentDocument?.documentElement?.classList.contains('noVNC_connected'),
                    window.__yunweiResumeMs || 0];
                })()"#,
                move |value| {
                    if let Ok((loaded, hidden, suspended, stream_opened, viewer, connected, resume_ms)) =
                        serde_json::from_str::<(bool, bool, bool, bool, bool, bool, u32)>(&value)
                    {
                        println!("memory-check seconds={seconds} enabled={enabled} loaded={loaded} hidden={hidden} suspended={suspended} stream_opened={stream_opened} viewer={viewer} connected={connected} resume_ms={resume_ms}");
                    }
                },
            );
            if seconds == 115 {
                let _ = window.eval("window.__yunweiMeasureResume = false");
            }
        }
    });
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
