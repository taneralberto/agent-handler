//! `agenthd` entry point (default build, Axum + SSE).
//!
//! Binds `127.0.0.1` only (see `web::serve`); the port comes from
//! `AGENTHD_WEB_PORT` (default `14721`). The Angular `dist` comes
//! from `AGENTHD_WEB_DIST` when set (development); otherwise it is
//! resolved relative to the executable:
//! `<prefix>/bin/agenthd` -> `<prefix>/share/agenthd/web`.

use std::ffi::OsString;
use std::path::{Path, PathBuf};

fn validate_args(args: &[OsString]) -> Result<(), String> {
    if args.is_empty() {
        return Ok(());
    }
    let joined = args
        .iter()
        .map(|arg| arg.to_string_lossy())
        .collect::<Vec<_>>()
        .join(" ");
    Err(format!(
        "unsupported arguments: {joined}; web mode accepts no arguments \
         (configure the checkout in the web UI)"
    ))
}

fn select_dist_dir<F>(explicit: Option<&str>, current_exe: F) -> Result<PathBuf, String>
where
    F: FnOnce() -> std::io::Result<PathBuf>,
{
    if let Some(dir) = explicit {
        return Ok(PathBuf::from(dir));
    }
    let exe = current_exe().map_err(|e| format!("resolve current executable: {e}"))?;
    let prefix = exe
        .parent()
        .and_then(Path::parent)
        .ok_or_else(|| format!("current executable {} has no prefix/bin layout", exe.display()))?;
    Ok(prefix.join("share").join("agenthd").join("web"))
}

fn main() {
    let args: Vec<OsString> = std::env::args_os().skip(1).collect();
    if let Err(message) = validate_args(&args) {
        eprintln!("agenthd: {message}");
        std::process::exit(2);
    }
    let port: u16 = std::env::var("AGENTHD_WEB_PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(14721);
    let explicit_dist = std::env::var("AGENTHD_WEB_DIST").ok();
    let dist = match select_dist_dir(explicit_dist.as_deref(), std::env::current_exe) {
        Ok(path) => path,
        Err(message) => {
            eprintln!("agenthd: {message}");
            std::process::exit(1);
        }
    };
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");
    rt.block_on(agenthd_tauri_angular_spike_lib::web::serve(port, dist));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_args_accepts_no_arguments() {
        assert!(validate_args(&[]).is_ok());
    }

    #[test]
    fn validate_args_rejects_repo_argument_forms() {
        for args in [
            vec![OsString::from("--repo"), OsString::from("B")],
            vec![OsString::from("--repo=B")],
        ] {
            let err = validate_args(&args).expect_err("--repo must be rejected");
            assert!(err.contains("unsupported arguments"), "message: {err}");
            assert!(err.contains("--repo"), "message: {err}");
            assert!(
                err.contains("accepts no arguments"),
                "message: {err}"
            );
        }
    }

    #[test]
    fn select_dist_dir_prefers_explicit_env_without_resolving_exe() {
        let dist = select_dist_dir(Some("/tmp/custom-dist"), || {
            panic!("current_exe must not be called when explicit dist is set")
        })
        .expect("explicit dist");
        assert_eq!(dist, PathBuf::from("/tmp/custom-dist"));
    }

    #[test]
    fn select_dist_dir_defaults_to_prefix_share_agenthd_web() {
        let exe = PathBuf::from("install-prefix")
            .join("bin")
            .join(if cfg!(windows) { "agenthd.exe" } else { "agenthd" });
        let dist = select_dist_dir(None, || Ok(exe)).expect("default dist");
        assert_eq!(
            dist,
            PathBuf::from("install-prefix")
                .join("share")
                .join("agenthd")
                .join("web")
        );
    }

    #[test]
    fn select_dist_dir_rejects_missing_exe_or_prefix() {
        let missing = select_dist_dir(None, || {
            Err(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                "no current exe",
            ))
        });
        assert!(missing.is_err());
        let no_prefix = select_dist_dir(None, || Ok(PathBuf::from("agenthd")));
        assert!(no_prefix.is_err());
    }
}
