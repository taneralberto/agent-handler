fn main() {
    // `tauri-build` is only a build-dependency with the `desktop`
    // feature. Without it (web-only build) there is no codegen to
    // run; the `agenthd-web` binary embeds no Tauri context.
    #[cfg(feature = "desktop")]
    tauri_build::build();
}
