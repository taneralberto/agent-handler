// Launcher for `npm run web`: runs the non-Tauri Axum binary
// (`agenthd-web`) against the Angular dist built by `npm run build`.
// The binary binds 127.0.0.1 only; AGENTHD_WEB_PORT defaults to 14721.

import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cargo = process.env.CARGO ?? "cargo";
const dist =
  process.env.AGENTHD_WEB_DIST ??
  resolve(root, "dist/agenthd-tauri-angular-spike/browser");

const child = spawn(
  cargo,
  [
    "run",
    "--manifest-path",
    resolve(root, "src-tauri/Cargo.toml"),
    "--no-default-features",
    "--features",
    "web",
    "--bin",
    "agenthd-web",
  ],
  {
    cwd: root,
    stdio: "inherit",
    env: {
      ...process.env,
      AGENTHD_WEB_DIST: dist,
    },
  },
);

child.on("error", (error) => {
  console.error(`agenthd-web: failed to launch ${cargo}: ${error.message}`);
  process.exit(1);
});

child.on("exit", (code, signal) => {
  if (code !== null) {
    process.exit(code);
  }
  process.exit(signal ? 1 : 0);
});
