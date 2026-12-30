// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // Before GTK or any worker threads start. On NVIDIA, WebKitGTK can
    // fail to allocate GBM buffers when presenting a surface, leaving only
    // the window background. Keep compositing/WebGL, but use shared memory
    // for presentation. Respect explicit renderer choices.
    #[cfg(target_os = "linux")]
    if std::path::Path::new("/proc/driver/nvidia/version").exists()
        && [
            "WEBKIT_DMABUF_RENDERER_FORCE_SHM",
            "WEBKIT_DISABLE_DMABUF_RENDERER",
            "WEBKIT_DISABLE_COMPOSITING_MODE",
        ]
        .iter()
        .all(|name| std::env::var_os(name).is_none())
    {
        std::env::set_var("WEBKIT_DMABUF_RENDERER_FORCE_SHM", "1");
    }

    game_file_browser_lib::run()
}
