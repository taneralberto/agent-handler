#!/usr/bin/env node
// scripts/install.mjs - single-shot install for the agenthd web app.
// Installs the single `agenthd` binary from spikes/tauri-angular/src-tauri
// into <root>/bin and copies the built Angular browser assets into
// <root>/share/agenthd/web.
// Install root precedence: --root > $CARGO_INSTALL_ROOT > $CARGO_HOME > $HOME/.cargo.
// Empty env vars are treated as absent. The chosen value is resolved to an
// absolute path once and forwarded to cargo install. [install].root
// (cargo's documented key) lives in .cargo/config.toml, NOT Cargo.toml;
// this installer does NOT read it. Flags: --help, --force, --root <dir>.
// `--root ''` and `--root` with no value are rejected before any npm/cargo.
// platformName (passed in or detected) governs ALL npm invocations:
// win32 -> spawn(comSpec, ['/d','/s','/c', <fixed npm line>], shell:false)
// otherwise -> spawn('npm', <argv>, shell:false). Cargo is always direct.
// Never launches the server, never writes agenthd settings, and never
// removes pre-existing executables or unrelated files. Atomicity not promised.

import { spawn } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { homedir as defaultHomedir, platform as defaultPlatform } from "node:os";

export const HELP_TEXT = `Usage: node scripts/install.mjs [options]

Install / update the agenthd web app (single binary + Angular assets) into
one installation prefix, building the Angular frontend first.

The installer builds the Angular browser bundle, runs cargo install for the
single \`agenthd\` binary from spikes/tauri-angular/src-tauri into
<root>/bin, and copies the browser assets into <root>/share/agenthd/web.
After installation, launch <root>/bin/agenthd(.exe); it serves the web UI at
http://127.0.0.1:14721 by default (AGENTHD_WEB_PORT overrides the port, and
AGENTHD_WEB_DIST is only a development override).

Options:
  --root <dir>     install prefix (absolute or relative to invoker cwd).
                   Empty values are rejected. Resolved to an absolute
                   path once; the binary lands in <root>/bin and assets
                   in <root>/share/agenthd/web. [install].root in
                   .cargo/config.toml is NOT consulted; pass --root
                   (or set CARGO_INSTALL_ROOT) to align with it.
  --force          forward --force to the single cargo install for agenthd.
                   It only replaces the destination agenthd(.exe) binary
                   managed by this crate; it never removes or modifies other
                   binaries (for example old agenthd-gui/agenthd-web) or user
                   data. Without --force, cargo may refuse with an overwrite
                   conflict when an existing agenthd(.exe) does not match what
                   cargo would install; rerun with --force to replace it.
  --help, -h       show this help and exit 0.

Resolution order for the install root:
  --root > CARGO_INSTALL_ROOT > CARGO_HOME > $HOME/.cargo
  Empty env vars are treated as absent (no accidental install into "").

Requirements:
  - cargo, npm, node on PATH.
  - spikes/tauri-angular/{package.json,package-lock.json} present.
  - spikes/tauri-angular/src-tauri/Cargo.toml present.

Only the single web binary is installed. Obsolete \`agenthd-gui\`,
\`agenthd-web\`, TUI/launcher commands and \`--repo\` are not installed.
Existing old executables, user data and agenthd settings/state are never
removed or modified. The installer never launches the server. Existing web
asset files are overwritten by name; stale files are not deleted. On any
non-zero npm/cargo exit the installer aborts immediately with phase / path /
code. Atomicity is not promised.
`;

const invalidArgs = (m) => Object.assign(new Error(m), { code: "invalid-args" });

export function parseArgs(argv) {
  let help = false, force = false, root = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") help = true;
    else if (a === "--force") force = true;
    else if (a === "--root" || a.startsWith("--root=")) {
      const v = a === "--root" ? argv[++i] : a.slice("--root=".length);
      if (v === undefined) throw invalidArgs("--root requires a directory argument");
      if (v.length === 0) throw invalidArgs("--root requires a non-empty directory");
      if (a === "--root" && v.startsWith("--")) throw invalidArgs(`--root value cannot be a flag (got '${v}'; use --root=<dir> if you mean it)`);
      if (root !== null) throw invalidArgs("--root specified more than once");
      root = v;
    } else throw invalidArgs(`unexpected argument: ${a}`);
  }
  return { help, force, root };
}

export function repoRoot(importMetaUrl = import.meta.url) {
  return resolve(resolve(fileURLToPath(importMetaUrl), ".."), "..");
}

export function resolveInstallRoot(parsed, invokerCwd, env, homedirFn) {
  const cir = env.CARGO_INSTALL_ROOT;
  const ch = env.CARGO_HOME;
  const envRoot = (cir && cir.length > 0 ? cir : null) ?? (ch && ch.length > 0 ? ch : null);
  const candidate = parsed.root ?? envRoot ?? join(homedirFn(), ".cargo");
  if (typeof candidate !== "string" || candidate.length === 0) {
    throw Object.assign(new Error("install root resolved to empty string"), { code: "invalid-root" });
  }
  return resolve(invokerCwd, candidate);
}

function sameOrInside(parent, child) {
  const suffix = relative(parent, child);
  return suffix === "" || (suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix));
}

// Resolve existing symlink/junction ancestors so overlap checks also catch
// aliases whose destination components do not exist yet.
function canonicalPathForCompare(pathValue) {
  const absolute = resolve(pathValue);
  let current = absolute;
  const tail = [];
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    tail.unshift(basename(current));
    current = parent;
  }
  const physical = existsSync(current) ? realpathSync(current) : current;
  const resolved = tail.length > 0 ? join(physical, ...tail) : physical;
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function canonicalOverlap(first, second) {
  const a = canonicalPathForCompare(first);
  const b = canonicalPathForCompare(second);
  return sameOrInside(a, b) || sameOrInside(b, a);
}

function validateDestinationComponents(prefixRoot, destinationDir) {
  const prefixAbs = resolve(prefixRoot);
  const destinationAbs = resolve(destinationDir);
  const suffix = relative(prefixAbs, destinationAbs);
  if (suffix === "" || suffix === ".." || suffix.startsWith(`..${sep}`) || isAbsolute(suffix)) {
    throw new Error(`web assets destination escapes install prefix: ${destinationDir}`);
  }
  let current = prefixAbs;
  for (const part of suffix.split(/[\\/]+/)) {
    if (!part || part === ".") continue;
    current = join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) break;
    if (stat.isSymbolicLink()) {
      throw new Error(`symlink or junction refused in web assets destination component: ${current}`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`non-directory web assets destination component refused: ${current}`);
    }
  }
}

function validateInstallLayout({ installRootAbs, frontendDir, sourceDir, destinationDir }) {
  const angularDistDir = join(frontendDir, "dist");
  const angularDist = canonicalPathForCompare(angularDistDir);
  const root = canonicalPathForCompare(installRootAbs);
  if (sameOrInside(angularDist, root)) {
    throw new Error(`install root must not be inside Angular dist (${angularDistDir}): ${installRootAbs}`);
  }
  if (canonicalOverlap(sourceDir, destinationDir)) {
    throw new Error(`web assets source and destination overlap: ${sourceDir} -> ${destinationDir}`);
  }
  validateDestinationComponents(installRootAbs, destinationDir);
}

function copyAssetsTree(sourceDir, destinationDir) {
  const existing = lstatSync(destinationDir, { throwIfNoEntry: false });
  if (existing) {
    if (existing.isSymbolicLink()) {
      throw new Error(`symlink or junction refused in web assets destination directory: ${destinationDir}`);
    }
    if (!existing.isDirectory()) {
      throw new Error(`refusing to overwrite non-directory web assets destination: ${destinationDir}`);
    }
  } else {
    mkdirSync(destinationDir, { recursive: true });
  }
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    const source = join(sourceDir, entry.name);
    const destination = join(destinationDir, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`symlink asset refused: ${source}`);
    }
    if (entry.isDirectory()) {
      copyAssetsTree(source, destination);
      continue;
    }
    if (!entry.isFile()) {
      throw new Error(`unsupported web asset entry: ${source}`);
    }
    const previous = lstatSync(destination, { throwIfNoEntry: false });
    if (previous) {
      if (previous.isSymbolicLink()) {
        throw new Error(`symlink or junction refused for web asset destination: ${destination}`);
      }
      if (!previous.isFile()) {
        throw new Error(`refusing to overwrite non-file web asset destination: ${destination}`);
      }
      if (previous.nlink > 1) {
        throw new Error(`destination file has ${previous.nlink} hard links (nlink > 1) refused: ${destination}`);
      }
    }
    copyFileSync(source, destination);
  }
}

// Copy the Angular browser bundle into the install prefix without deleting
// pre-existing files. Regular destination files with the same name are
// overwritten; stale or user-owned files remain untouched. Symlink/junction
// destination components and multiply-linked destination files are refused.
export function installWebAssets(sourceDir, destinationDir, prefixRoot = null) {
  if (!statSync(sourceDir).isDirectory()) {
    throw new Error(`web assets source is not a directory: ${sourceDir}`);
  }
  if (prefixRoot !== null) validateDestinationComponents(prefixRoot, destinationDir);
  if (canonicalOverlap(sourceDir, destinationDir)) {
    throw new Error(`web assets source and destination overlap: ${sourceDir} -> ${destinationDir}`);
  }
  copyAssetsTree(sourceDir, destinationDir);
}

// run(): single helper for npm + cargo. npm dispatches via comSpec /d /s /c
// <fixed line> on win32, or direct npm <argv> otherwise. cargo is always
// direct. Both use shell:false. --root is never in any npm line; it is
// passed to cargo via explicit argv. spawnFn is injected for tests.
export function run(cmd, argv, line, opts, spawnFn = spawn) {
  let c, a;
  if (cmd === "npm" && opts.platformName === "win32") {
    c = (opts.env && opts.env.ComSpec) || "cmd.exe";
    a = ["/d", "/s", "/c", line];
  } else {
    c = cmd;
    a = argv.slice();
  }
  return new Promise((res) => {
    const child = spawnFn(c, a, { cwd: opts.cwd, env: opts.env, shell: false, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => { const s = d.toString(); stdout += s; process.stdout.write(s); });
    child.stderr.on("data", (d) => { const s = d.toString(); stderr += s; process.stderr.write(s); });
    child.on("error", (e) => res({ code: -1, stdout, stderr: stderr + `\n${e.message}` }));
    child.on("close", (code) => res({ code: code ?? -1, stdout, stderr }));
  });
}

export function buildPlan({
  repoRootAbs,
  installRootAbs,
  force,
  run,
  platformName,
  env: envArg,
  installAssets = installWebAssets,
}) {
  const frontendDir = join(repoRootAbs, "spikes", "tauri-angular");
  const webCrate = join(frontendDir, "src-tauri");
  const distBrowserDir = join(frontendDir, "dist", "agenthd-tauri-angular-spike", "browser");
  const distBrowserIndex = join(distBrowserDir, "index.html");
  const webAssetsDir = join(installRootAbs, "share", "agenthd", "web");
  const cargoArgs = ["install", "--path", webCrate, "--locked", "--bin", "agenthd", "--root", installRootAbs];
  if (force) cargoArgs.push("--force");

  const phaseErr = (label, p, code, r) => {
    const tail = r && r.stderr ? ` (${r.stderr.trim().split("\n").pop()})` : "";
    return Object.assign(new Error(`${label} at ${p} (${code})${tail}`), { code, path: p, phase: label });
  };

  const phases = [];
  phases.push(async () => {
    try {
      validateInstallLayout({
        installRootAbs,
        frontendDir,
        sourceDir: distBrowserDir,
        destinationDir: webAssetsDir,
      });
    } catch (err) {
      throw phaseErr("validate install root", installRootAbs, "root-overlap", { stderr: err?.message ?? String(err) });
    }
    for (const t of ["cargo", "npm", "node"]) {
      const r = await run(t, ["--version"], t === "npm" ? "npm --version" : null, { cwd: repoRootAbs, env: envArg, platformName });
      if (r.code !== 0) throw phaseErr(`preflight ${t} --version`, repoRootAbs, "preflight", r);
    }
  });
  const mustExist = (label, p) => async () => {
    if (!existsSync(p) || (!statSync(p).isFile() && !statSync(p).isDirectory())) throw phaseErr(label, p, "missing");
  };
  phases.push(mustExist("validate package.json", join(frontendDir, "package.json")));
  phases.push(mustExist("validate package-lock.json", join(frontendDir, "package-lock.json")));
  phases.push(mustExist("validate web Cargo.toml", join(webCrate, "Cargo.toml")));
  phases.push(async () => {
    console.log(`[install] RUN npm ci --include=dev (cwd=${frontendDir})`);
    const r = await run("npm", ["ci", "--include=dev"], "npm ci --include=dev", { cwd: frontendDir, env: envArg, platformName });
    if (r.code !== 0) throw phaseErr("npm ci", frontendDir, "npm-failed", r);
  });
  phases.push(async () => {
    console.log(`[install] RUN npm run build (cwd=${frontendDir})`);
    const r = await run("npm", ["run", "build"], "npm run build", { cwd: frontendDir, env: envArg, platformName });
    if (r.code !== 0) throw phaseErr("npm run build", frontendDir, "npm-failed", r);
  });
  phases.push(mustExist("confirm dist/.../browser/index.html post-build", distBrowserIndex));
  phases.push(async () => {
    console.log(`[install] RUN cargo ${cargoArgs.join(" ")}`);
    const r = await run("cargo", cargoArgs, null, { cwd: repoRootAbs, env: envArg, platformName });
    if (r.code !== 0) throw phaseErr("cargo install --bin agenthd", repoRootAbs, "cargo-failed", r);
  });
  phases.push(async () => {
    console.log(`[install] COPY web assets ${distBrowserDir} -> ${webAssetsDir}`);
    try {
      await installAssets(distBrowserDir, webAssetsDir, installRootAbs);
    } catch (err) {
      throw Object.assign(
        new Error(`install web assets at ${webAssetsDir} (assets-failed) (${err?.message ?? err})`),
        { code: "assets-failed", path: webAssetsDir, phase: "install web assets" },
      );
    }
  });
  return phases;
}

export async function main({ argv, cwd, env, runner, homedirFn, platformName, repoRootAbs, installAssets }) {
  let parsed;
  try { parsed = parseArgs(argv); }
  catch (err) {
    console.error(`[install] ABORT phase="parse args" path=<n/a> code=${err?.code ?? "invalid-args"}: ${err?.message}`);
    return 1;
  }
  if (parsed.help) { process.stdout.write(HELP_TEXT); return 0; }
  const repo = repoRootAbs ?? repoRoot();
  let root;
  try { root = resolveInstallRoot(parsed, cwd, env, homedirFn); }
  catch (err) {
    console.error(`[install] ABORT phase="resolve root" path=<n/a> code=${err?.code ?? "invalid-root"}: ${err?.message}`);
    return 1;
  }
  console.log(`[install] repo   = ${repo}`);
  console.log(`[install] root   = ${root}`);
  console.log(`[install] force  = ${parsed.force}`);

  const phases = buildPlan({
    repoRootAbs: repo,
    installRootAbs: root,
    force: parsed.force,
    run: runner,
    platformName,
    env,
    installAssets,
  });
  for (const phase of phases) {
    try { await phase(); }
    catch (err) {
      const msg = err?.message ? `: ${err.message}` : "";
      console.error(`[install] ABORT phase="${err?.phase ?? "?"}" path=${err?.path ?? "<n/a>"} code=${err?.code ?? "error"}${msg}`);
      return 1;
    }
  }
  const binaryName = platformName === "win32" ? "agenthd.exe" : "agenthd";
  console.log(`[install] binary = ${join(root, "bin", binaryName)}`);
  console.log(`[install] web    = ${join(root, "share", "agenthd", "web")}`);
  console.log("[install] completed (single agenthd web binary + Angular assets installed; URL http://127.0.0.1:14721)");
  return 0;
}

const invokedDirectly = (() => {
  try { return process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url; }
  catch { return false; }
})();

if (invokedDirectly) {
  process.exit(await main({
    argv: process.argv.slice(2),
    cwd: process.cwd(),
    env: process.env,
    runner: run,
    homedirFn: defaultHomedir,
    platformName: defaultPlatform(),
  }));
}
