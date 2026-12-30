//! `agenthd-web` entry point. Compilable WITHOUT Tauri:
//! `cargo build --no-default-features --features web --bin agenthd-web`.
//!
//! Binds `127.0.0.1` only (see `web::serve`); the port comes from
//! `AGENTHD_WEB_PORT` (default `14721`) and the Angular `dist`
//! from `AGENTHD_WEB_DIST` (default `../dist/agenthd-tauri-angular-spike/browser`).

fn main() {
    let port: u16 = std::env::var("AGENTHD_WEB_PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(14721);
    let dist = std::env::var("AGENTHD_WEB_DIST")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|_| {
            std::path::PathBuf::from("../dist/agenthd-tauri-angular-spike/browser")
        });
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");
    rt.block_on(agenthd_tauri_angular_spike_lib::web::serve(port, dist));
}
