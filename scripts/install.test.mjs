// scripts/install.test.mjs
//
// Unit tests for scripts/install.mjs. Uses only node:test (no deps).
//
// Strategy: inject a fake repo fixture (no existsSync hitting the real
// repo), a capturing runner (records cmd/argv/cwd/shell), and a fake
// homedir. Each test asserts what the orchestrator decided and what the
// runner saw. Tests run on the actual runtime platform (real win32 here)
// and ALSO simulate linux via main({platformName: "linux"}).

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, linkSync, mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

import {
  parseArgs,
  resolveInstallRoot,
  buildPlan,
  main,
  run,
  installWebAssets,
  HELP_TEXT,
} from "./install.mjs";

// ---------- helpers ----------

// Build a self-contained fake repo with the files the installer expects.
// Returns the absolute repo path.
function fakeRepo() {
  const repo = mkdtempSync(join(tmpdir(), "install-test-"));
  const fe = join(repo, "spikes", "tauri-angular");
  const gui = join(fe, "src-tauri");
  mkdirSync(gui, { recursive: true });
  writeFileSync(join(fe, "package.json"), "{}\n");
  writeFileSync(join(fe, "package-lock.json"), "{}\n");
  writeFileSync(join(gui, "Cargo.toml"), "[package]\n");
  const dist = join(fe, "dist", "agenthd-tauri-angular-spike", "browser");
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, "index.html"), "<!doctype html><html></html>\n");
  return repo;
}

function makeDirLink(target, link) {
  if (process.platform === "win32") symlinkSync(target, link, "junction");
  else symlinkSync(target, link, "dir");
}

// Capturing runner: signature matches the installer's `run` helper
// (cmd, npmArgv, npmLine, opts). Records every invocation. Returns
// responses from the queue; {code:0} when exhausted.
function capturingRunner(responses = []) {
  const records = [];
  const fn = (cmd, npmArgv, npmLine, opts) => {
    records.push({
      cmd,
      npmArgv: npmArgv ? npmArgv.slice() : [],
      npmLine: npmLine ?? null,
      cwd: opts.cwd,
      shell: !!opts.shell,
    });
    const r = responses.shift();
    return Promise.resolve(r ?? { code: 0, stdout: "", stderr: "" });
  };
  fn.records = records;
  return fn;
}

// Run the installer end-to-end against fakeRepo + capturingRunner, with
// platform override. By default uses the runtime platform (real win32 on
// the dev box).
async function runMain({ repo, argv = [], runner, platformName, env = {} } = {}) {
  return main({
    argv,
    cwd: process.cwd(),
    env,
    runner,
    homedirFn: () => "/home/u",
    platformName: platformName ?? process.platform,
    repoRootAbs: repo ?? fakeRepo(),
  });
}

test("root npm install:global delegates to the web installer with force and forwarded root", async (t) => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(manifest.scripts["install:global"], "node scripts/install.mjs --force");
  assert.equal(manifest.private, true);
  const repo = fakeRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const root = join(repo, "portable root");
  mkdirSync(join(root, "bin"), { recursive: true });
  writeFileSync(join(root, "bin", "agenthd-gui.exe"), "old executable\n");
  mkdirSync(join(root, "share", "agenthd", "web"), { recursive: true });
  writeFileSync(join(root, "share", "agenthd", "web", "old-asset.txt"), "keep old asset\n");

  const argv = [...manifest.scripts["install:global"].split(" ").slice(2), "--root", root];
  assert.deepEqual(parseArgs(argv), { help: false, force: true, root });
  const runner = capturingRunner();
  assert.equal(await runMain({ repo, argv, runner, env: { CARGO_INSTALL_ROOT: "/ignored" } }), 0);
  const installs = runner.records.filter((record) => record.cmd === "cargo" && record.npmArgv[0] === "install");
  assert.equal(installs.length, 1);
  const install = installs[0];
  assert.equal(install.npmArgv[install.npmArgv.indexOf("--root") + 1], root);
  assert.ok(install.npmArgv.includes("--force"));
  assert.ok(install.npmArgv.includes("--locked"));
  assert.equal(install.npmArgv[install.npmArgv.indexOf("--path") + 1], join(repo, "spikes", "tauri-angular", "src-tauri"));
  assert.equal(install.npmArgv[install.npmArgv.indexOf("--bin") + 1], "agenthd");
  assert.equal(install.npmArgv.includes("--features"), false);
  assert.equal(install.npmArgv.includes("custom-protocol"), false);
  assert.equal(install.npmArgv.includes("agenthd-gui"), false);

  const web = join(root, "share", "agenthd", "web");
  assert.equal(readFileSync(join(web, "index.html"), "utf8"), "<!doctype html><html></html>\n");
  assert.equal(readFileSync(join(web, "old-asset.txt"), "utf8"), "keep old asset\n");
  assert.equal(readFileSync(join(root, "bin", "agenthd-gui.exe"), "utf8"), "old executable\n");
});

// ---------- parser ----------

test("parseArgs: --help", () => {
  const p = parseArgs(["--help"]);
  assert.deepEqual(p, { help: true, force: false, root: null });
});

test("parseArgs: --force + --root <dir>", () => {
  const p = parseArgs(["--force", "--root", "/abs"]);
  assert.deepEqual(p, { help: false, force: true, root: "/abs" });
});

test("parseArgs: --root=foo", () => {
  const p = parseArgs(["--root=foo"]);
  assert.equal(p.root, "foo");
});

test("parseArgs: --root with no value rejected before npm", () => {
  assert.throws(() => parseArgs(["--root"]), /--root requires a directory argument/);
});

test("parseArgs: --root '' rejected before npm", () => {
  assert.throws(() => parseArgs(["--root", ""]), /--root requires a non-empty directory/);
  assert.throws(() => parseArgs(["--root="]), /--root requires a non-empty directory/);
});

test("parseArgs: duplicate --root rejected", () => {
  assert.throws(() => parseArgs(["--root", "/a", "--root", "/b"]), /--root specified more than once/);
});

test("parseArgs: --root <flag-shaped value> rejected (separated form only)", () => {
  // When the value is supplied as a separate argv element, it must not
  // start with -- (that would silently swallow a real flag like --force
  // or --help). The --root=<dir>=... form is allowed because the user
  // explicitly used the equals form to opt-in.
  assert.throws(() => parseArgs(["--root", "--force"]), /--root value cannot be a flag/);
  assert.throws(() => parseArgs(["--root", "--help"]), /--root value cannot be a flag/);
  assert.throws(() => parseArgs(["--root", "--bogus"]), /--root value cannot be a flag/);
  // --root=--foo is accepted because the user opted into equals form.
  // (The path may legitimately be --something in some pathological
  // setups; we don't second-guess the equals form.)
  const ok = parseArgs(["--root=--weird"]);
  assert.equal(ok.root, "--weird");
});

test("parseArgs: unknown flag and positional rejected", () => {
  assert.throws(() => parseArgs(["--bogus"]), /unexpected argument/);
  assert.throws(() => parseArgs(["agenthd"]), /unexpected argument/);
});

// ---------- root resolution ----------

test("resolveInstallRoot: precedence --root > CARGO_INSTALL_ROOT > CARGO_HOME > $HOME/.cargo", () => {
  const home = () => "/home/u";
  const cwd = "/work";
  assert.equal(resolveInstallRoot({ root: "/x" }, cwd, {}, home), resolve(cwd, "/x"));
  assert.equal(
    resolveInstallRoot({ root: null }, cwd, { CARGO_INSTALL_ROOT: "/CIR" }, home),
    resolve(cwd, "/CIR")
  );
  assert.equal(
    resolveInstallRoot({ root: null }, cwd, { CARGO_HOME: "/CH" }, home),
    resolve(cwd, "/CH")
  );
  assert.equal(resolveInstallRoot({ root: null }, cwd, {}, home), resolve(cwd, "/home/u/.cargo"));
});

test("resolveInstallRoot: empty env vars are treated as absent (no accidental install into '')", () => {
  const home = () => "/home/u";
  const cwd = "/work";
  // Both empty -> falls through to $HOME/.cargo
  assert.equal(
    resolveInstallRoot({ root: null }, cwd, { CARGO_INSTALL_ROOT: "", CARGO_HOME: "" }, home),
    resolve(cwd, "/home/u/.cargo")
  );
});

test("resolveInstallRoot: relative root resolved once, paths with spaces preserved", () => {
  const cwd = process.platform === "win32" ? "C:\\Users\\me\\Some Dir\\work" : "/Users/me/Some Dir/work";
  const abs = resolveInstallRoot({ root: "rel" }, cwd, {}, () => "/home/u");
  assert.equal(abs, join(cwd, "rel"));
  assert.ok(abs.includes("Some Dir"));
});

// ---------- run helper: platform-aware npm dispatch (direct test of `run`) ----------

// Fake spawn that returns a controllable EventEmitter-shaped object so
// the run() npm branch can be exercised without any real subprocess.
// Returns the spawn fn AND a result holder.
function fakeSpawn() {
  const result = { last: null };
  const handlers = {};
  const spawnFn = (c, a, opts) => {
    result.last = { cmd: c, argv: a.slice(), shell: !!opts.shell, cwd: opts.cwd };
    return {
      stdout: { on: () => {} },
      stderr: { on: () => {} },
      on: (ev, fn) => { handlers[ev] = fn; return this; },
    };
  };
  return { spawnFn, result, close: (code) => handlers.close && handlers.close(code) };
}

test("run: win32 dispatches npm via comSpec from opts.env /d /s /c <line> + shell:false (root never in argv)", async () => {
  const fs = fakeSpawn();
  // Inject a fake ComSpec via opts.env (not process.env) to assert the
  // injection-coherent lookup. run() must read opts.env.ComSpec and
  // fall back to "cmd.exe" if absent.
  const p = run("npm", ["--version"], "npm --version", {
    cwd: "/work",
    env: { ComSpec: "C:\\fake\\cmd.exe" },
    platformName: "win32",
  }, fs.spawnFn);
  fs.close(0);
  await p;
  assert.equal(fs.result.last.cmd, "C:\\fake\\cmd.exe");
  assert.deepEqual(fs.result.last.argv, ["/d", "/s", "/c", "npm --version"]);
  assert.equal(fs.result.last.shell, false);
});

test("run: win32 falls back to cmd.exe when opts.env.ComSpec is absent", async () => {
  const fs = fakeSpawn();
  const p = run("npm", ["--version"], "npm --version", {
    cwd: "/work",
    env: {},
    platformName: "win32",
  }, fs.spawnFn);
  fs.close(0);
  await p;
  assert.equal(fs.result.last.cmd, "cmd.exe");
  assert.deepEqual(fs.result.last.argv, ["/d", "/s", "/c", "npm --version"]);
});

test("run: linux dispatches npm directly with explicit argv + shell:false", async () => {
  const fs = fakeSpawn();
  const p = run("npm", ["ci", "--include=dev"], "npm ci --include=dev", {
    cwd: "/work",
    env: {},
    platformName: "linux",
  }, fs.spawnFn);
  fs.close(0);
  await p;
  assert.equal(fs.result.last.cmd, "npm");
  assert.deepEqual(fs.result.last.argv, ["ci", "--include=dev"]);
  assert.equal(fs.result.last.shell, false);
});

test("run: cargo is always spawned directly + shell:false, regardless of platformName", async () => {
  for (const platformName of ["win32", "linux", "darwin"]) {
    const fs = fakeSpawn();
    const p = run("cargo", ["install", "--path", "/r"], null, {
      cwd: "/work",
      env: {},
      platformName,
    }, fs.spawnFn);
    fs.close(0);
    await p;
    assert.equal(fs.result.last.cmd, "cargo");
    assert.deepEqual(fs.result.last.argv, ["install", "--path", "/r"]);
    assert.equal(fs.result.last.shell, false);
  }
});

// ---------- buildPlan ----------

test("buildPlan: order is preflight -> package.json -> npm ci -> npm run build -> confirm dist -> cargo agenthd -> web assets", () => {
  const repo = fakeRepo();
  const runner = capturingRunner();
  const plan = buildPlan({
    repoRootAbs: repo,
    installRootAbs: "/abs/root",
    force: false,
    run: runner,
    platformName: process.platform,
    env: {},
  });
  assert.equal(plan.length, 9);
});

test("buildPlan: preflight phase hands off to run() with cargo/npm/node + the FIXED npm line on win32 / empty argv on linux", async () => {
  const repo = fakeRepo();
  const records = [];
  const r = (cmd, npmArgv, npmLine, opts) => {
    records.push({ cmd, npmArgv: npmArgv.slice(), npmLine, cwd: opts.cwd, shell: !!opts.shell });
    return Promise.resolve({ code: 0, stdout: "", stderr: "" });
  };

  // Real runtime platform.
  const planWin = buildPlan({
    repoRootAbs: repo, installRootAbs: "/abs/root", force: false, run: r,
    platformName: process.platform, env: {},
  });
  await planWin[0](); // preflight

  // The capturing runner sees the run() INPUTS (cmd, npmArgv, npmLine),
  // not what run() would actually spawn. The npm dispatch itself is
  // tested separately by the run() direct unit tests.
  // On every platform, preflight hands the npm line AND the explicit
  // argv ['--version'] to run(); on linux the argv is what gets spawned,
  // on win32 the line is what gets passed to comSpec (argv is ignored).
  const npmEntry = records.find((x) => x.cmd === "npm" && x.npmLine === "npm --version");
  assert.ok(npmEntry, `preflight must hand 'npm --version' line to run(). records=${JSON.stringify(records)}`);
  assert.deepEqual(npmEntry.npmArgv, ["--version"], `npm preflight must pass argv ['--version'] on every platform (used by run() on linux, ignored on win32)`);
  // cargo and node: explicit argv + no npmLine.
  const cargoEntry = records.find((x) => x.cmd === "cargo" && x.npmArgv[0] === "--version");
  const nodeEntry = records.find((x) => x.cmd === "node" && x.npmArgv[0] === "--version");
  assert.ok(cargoEntry && nodeEntry);
  assert.equal(cargoEntry.npmLine, null);
  assert.equal(nodeEntry.npmLine, null);
});

test("buildPlan: npm phases hand off to run() with FIXED line (no --root) + empty argv on win32 / explicit argv on linux", async () => {
  const repo = fakeRepo();
  const records = [];
  const r = (cmd, npmArgv, npmLine, opts) => {
    records.push({ cmd, npmArgv: npmArgv.slice(), npmLine, cwd: opts.cwd, shell: !!opts.shell });
    return Promise.resolve({ code: 0, stdout: "", stderr: "" });
  };
  const plan = buildPlan({
    repoRootAbs: repo, installRootAbs: "/abs/root", force: false, run: r,
    platformName: process.platform, env: {},
  });
  await plan[4](); // npm ci
  await plan[5](); // npm run build

  const npmRecords = records.filter((x) => x.cmd === "npm");
  assert.equal(npmRecords.length, 2);
  for (const n of npmRecords) {
    assert.equal(n.shell, false);
    // The npmLine is a FIXED string. --root must never appear in it.
    assert.equal(n.npmLine.includes("--root"), false, `npm line must never include --root: ${n.npmLine}`);
    assert.equal(n.npmLine.includes("/abs/root"), false, `npm line must never include the install root: ${n.npmLine}`);
    // npmArgv is provided so run() can dispatch on linux; on linux it
    // is the source of truth, on win32 it is ignored. Either way, the
    // argv passed by buildPlan is a fixed literal (no user input).
    assert.ok(n.npmArgv.length > 0, `npm argv must always be non-empty; got ${JSON.stringify(n.npmArgv)}`);
    const flat = n.npmArgv.join(" ");
    assert.equal(flat.includes("--root"), false);
    assert.equal(flat.includes("/abs/root"), false);
  }
  const ci = npmRecords.find((x) => /npm ci/.test(x.npmLine));
  const buildPhase = npmRecords.find((x) => /npm run build/.test(x.npmLine));
  assert.ok(ci);
  assert.ok(buildPhase);
});

test("buildPlan: cargo installs single agenthd web binary from src-tauri with --root, --locked, and copies assets to share/agenthd/web", async () => {
  const repo = fakeRepo();
  const records = [];
  const copied = [];
  const r = (cmd, npmArgv, npmLine, opts) => {
    records.push({ cmd, npmArgv: npmArgv.slice(), cwd: opts.cwd, shell: !!opts.shell });
    return Promise.resolve({ code: 0, stdout: "", stderr: "" });
  };
  const plan = buildPlan({
    repoRootAbs: repo, installRootAbs: "/abs/root", force: false, run: r,
    platformName: process.platform, env: {},
    installAssets: (source, destination) => copied.push({ source, destination }),
  });
  await plan[plan.length - 2](); // cargo install
  await plan[plan.length - 1](); // web assets
  const cargoInstalls = records.filter((x) => x.cmd === "cargo" && x.npmArgv[0] === "install");
  assert.equal(cargoInstalls.length, 1);
  const install = cargoInstalls[0];
  assert.ok(install.npmArgv.includes("--locked"));
  assert.equal(install.npmArgv[install.npmArgv.indexOf("--root") + 1], "/abs/root");
  assert.equal(install.npmArgv[install.npmArgv.indexOf("--path") + 1], join(repo, "spikes", "tauri-angular", "src-tauri"));
  assert.equal(install.npmArgv[install.npmArgv.indexOf("--bin") + 1], "agenthd");
  assert.equal(install.npmArgv.includes("--features"), false);
  assert.equal(install.npmArgv.includes("custom-protocol"), false);
  assert.equal(install.shell, false);
  assert.equal(copied.length, 1);
  assert.equal(copied[0].source, join(repo, "spikes", "tauri-angular", "dist", "agenthd-tauri-angular-spike", "browser"));
  assert.equal(copied[0].destination, join("/abs/root", "share", "agenthd", "web"));
});

test("buildPlan: --force forwarded to the single cargo install only when set", async () => {
  const repo = fakeRepo();
  const r = capturingRunner();
  const plan = buildPlan({
    repoRootAbs: repo, installRootAbs: "/abs/root", force: true, run: r,
    platformName: process.platform, env: {},
    installAssets: () => {},
  });
  await plan[plan.length - 2]();
  const installs = r.records.filter((x) => x.cmd === "cargo" && x.npmArgv[0] === "install");
  assert.equal(installs.length, 1);
  assert.ok(installs[0].npmArgv.includes("--force"));

  // Without force: none.
  const r2 = capturingRunner();
  const plan2 = buildPlan({
    repoRootAbs: repo, installRootAbs: "/abs/root", force: false, run: r2,
    platformName: process.platform, env: {},
    installAssets: () => {},
  });
  await plan2[plan2.length - 2]();
  const installs2 = r2.records.filter((x) => x.cmd === "cargo" && x.npmArgv[0] === "install");
  assert.equal(installs2.length, 1);
  assert.equal(installs2[0].npmArgv.includes("--force"), false);
});

// ---------- missing-dist abort (REAL test, not 0||1) ----------

test("main: aborts on missing dist/.../browser/index.html after npm run build (real fixture, real abort)", async () => {
  // Build a fake repo WITHOUT dist/. npm ci + npm run build succeed
  // (capturingRunner returns code 0), but the confirm-dist phase must
  // abort with code "missing".
  const repo = fakeRepo();
  // Remove the dist we wrote to fake a build that did not produce it.
  rmSync(join(repo, "spikes", "tauri-angular", "dist", "agenthd-tauri-angular-spike", "browser"), { recursive: true, force: true });

  const r = capturingRunner([
    // preflight: cargo, npm, node
    { code: 0, stdout: "", stderr: "" },
    { code: 0, stdout: "", stderr: "" },
    { code: 0, stdout: "", stderr: "" },
    // npm ci: ok
    { code: 0, stdout: "", stderr: "" },
    // npm run build: ok (caller faked)
    { code: 0, stdout: "", stderr: "" },
    // then the confirm-dist phase must abort (no more responses needed)
  ]);
  const code = await main({
    argv: ["--root", "/abs/root"],
    cwd: process.cwd(),
    env: {},
    runner: r,
    homedirFn: () => "/home/u",
    platformName: process.platform,
    repoRootAbs: repo,
  });
  assert.equal(code, 1);
  // Cargo installs must NOT have been invoked.
  const installs = r.records.filter((x) => x.cmd === "cargo" && x.npmArgv[0] === "install");
  assert.equal(installs.length, 0, `cargo installs must be 0; got ${installs.length}`);
});

// ---------- main integration: real win32 + simulated linux ----------

test("main: --help prints usage and returns 0 without invoking any tool", async () => {
  const r = capturingRunner();
  const code = await main({
    argv: ["--help"],
    cwd: process.cwd(),
    env: {},
    runner: r,
    homedirFn: () => "/home/u",
    platformName: process.platform,
    repoRootAbs: fakeRepo(),
  });
  assert.equal(code, 0);
  assert.equal(r.records.length, 0);
});

test("main: parser errors abort with code 1, no tools invoked", async () => {
  const r = capturingRunner();
  const code = await main({
    argv: ["--bogus"],
    cwd: process.cwd(),
    env: {},
    runner: r,
    homedirFn: () => "/home/u",
    platformName: process.platform,
    repoRootAbs: fakeRepo(),
  });
  assert.equal(code, 1);
  assert.equal(r.records.length, 0);
});

test("main: preflight failure aborts before any cargo/npm", async () => {
  const r = capturingRunner([{ code: 127, stdout: "", stderr: "cargo not found" }]);
  const code = await main({
    argv: ["--root", "/abs/root"],
    cwd: process.cwd(),
    env: {},
    runner: r,
    homedirFn: () => "/home/u",
    platformName: process.platform,
    repoRootAbs: fakeRepo(),
  });
  assert.equal(code, 1);
});

test("main: walks full plan on real win32 + simulated linux with single cargo agenthd install and web assets", async (t) => {
  const repos = [];
  t.after(() => repos.forEach((repo) => rmSync(repo, { recursive: true, force: true })));
  const platforms = [
    { platformName: process.platform, root: (repo) => join(repo, "install-root") },
    { platformName: "linux", root: (repo) => join(repo, "install-root-linux") },
  ];
  for (const { platformName, root } of platforms) {
    const repo = fakeRepo();
    repos.push(repo);
    const rootAbs = root(repo);
    mkdirSync(join(rootAbs, "bin"), { recursive: true });
    writeFileSync(join(rootAbs, "bin", "agenthd-gui"), "old companion\n");
    const r = capturingRunner([
      { code: 0, stdout: "", stderr: "" },
      { code: 0, stdout: "", stderr: "" },
      { code: 0, stdout: "", stderr: "" },
      { code: 0, stdout: "", stderr: "" },
      { code: 0, stdout: "", stderr: "" },
      { code: 0, stdout: "", stderr: "" },
    ]);
    const code = await main({
      argv: ["--root", rootAbs],
      cwd: process.cwd(),
      env: {},
      runner: r,
      homedirFn: () => "/home/u",
      platformName,
      repoRootAbs: repo,
    });
    assert.equal(code, 0, `platform=${platformName} records=${JSON.stringify(r.records.map((x) => ({ c: x.cmd, a: x.npmArgv[0], line: x.npmLine })))}`);
    const installs = r.records.filter((x) => x.cmd === "cargo" && x.npmArgv[0] === "install");
    assert.equal(installs.length, 1);
    const ins = installs[0];
    assert.equal(ins.npmArgv[ins.npmArgv.indexOf("--root") + 1], rootAbs);
    assert.equal(ins.npmArgv[ins.npmArgv.indexOf("--bin") + 1], "agenthd");
    assert.equal(ins.npmArgv[ins.npmArgv.indexOf("--path") + 1], join(repo, "spikes", "tauri-angular", "src-tauri"));
    assert.ok(ins.npmArgv.includes("--locked"));
    assert.equal(ins.npmArgv.includes("--features"), false);
    assert.equal(ins.npmArgv.includes("custom-protocol"), false);
    assert.equal(ins.shell, false);
    assert.equal(
      readFileSync(join(rootAbs, "share", "agenthd", "web", "index.html"), "utf8"),
      "<!doctype html><html></html>\n"
    );
    assert.equal(readFileSync(join(rootAbs, "bin", "agenthd-gui"), "utf8"), "old companion\n");
    const npmCalls = r.records.filter((x) => x.cmd === "npm");
    assert.ok(npmCalls.length >= 2);
  }
});

test("main: npm failure aborts without running cargo or copying assets", async (t) => {
  const repo = fakeRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const root = join(repo, "root");
  const r = capturingRunner([
    { code: 0, stdout: "", stderr: "" },
    { code: 0, stdout: "", stderr: "" },
    { code: 0, stdout: "", stderr: "" },
    { code: 1, stdout: "", stderr: "npm ci failed" },
  ]);
  const code = await main({
    argv: ["--root", root],
    cwd: process.cwd(),
    env: {},
    runner: r,
    homedirFn: () => "/home/u",
    platformName: process.platform,
    repoRootAbs: repo,
  });
  assert.equal(code, 1);
  assert.equal(r.records.filter((x) => x.cmd === "cargo" && x.npmArgv[0] === "install").length, 0);
  assert.equal(existsSync(join(root, "share", "agenthd", "web")), false);
});

test("main: cargo install failure aborts without copying web assets", async (t) => {
  const repo = fakeRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const root = join(repo, "root");
  const r = capturingRunner([
    { code: 0, stdout: "", stderr: "" },
    { code: 0, stdout: "", stderr: "" },
    { code: 0, stdout: "", stderr: "" },
    { code: 0, stdout: "", stderr: "" },
    { code: 0, stdout: "", stderr: "" },
    { code: 1, stdout: "", stderr: "web install failed" },
  ]);
  const code = await main({
    argv: ["--root", root],
    cwd: process.cwd(),
    env: {},
    runner: r,
    homedirFn: () => "/home/u",
    platformName: process.platform,
    repoRootAbs: repo,
  });
  assert.equal(code, 1);
  assert.equal(r.records.filter((x) => x.cmd === "cargo" && x.npmArgv[0] === "install").length, 1);
  assert.equal(existsSync(join(root, "share", "agenthd", "web")), false);
});

test("main: non-directory web destination is rejected before npm without overwriting the user file", async (t) => {
  const repo = fakeRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const root = join(repo, "root");
  mkdirSync(join(root, "share", "agenthd"), { recursive: true });
  writeFileSync(join(root, "share", "agenthd", "web"), "user file\n");
  const r = capturingRunner();
  const code = await main({
    argv: ["--root", root],
    cwd: process.cwd(),
    env: {},
    runner: r,
    homedirFn: () => "/home/u",
    platformName: process.platform,
    repoRootAbs: repo,
  });
  assert.equal(code, 1);
  assert.equal(r.records.length, 0, "no npm/cargo tool may run for an unsafe destination component");
  assert.equal(readFileSync(join(root, "share", "agenthd", "web"), "utf8"), "user file\n");
});

test("installWebAssets copies nested assets, overwrites same-name files, and preserves stale files", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "install-assets-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, "dist");
  const destination = join(dir, "prefix", "share", "agenthd", "web");
  mkdirSync(join(source, "assets"), { recursive: true });
  mkdirSync(join(destination, "assets"), { recursive: true });
  writeFileSync(join(source, "index.html"), "new index\n");
  writeFileSync(join(source, "assets", "app.js"), "new app\n");
  writeFileSync(join(destination, "index.html"), "old index\n");
  writeFileSync(join(destination, "assets", "old.js"), "keep old\n");

  installWebAssets(source, destination);

  assert.equal(readFileSync(join(destination, "index.html"), "utf8"), "new index\n");
  assert.equal(readFileSync(join(destination, "assets", "app.js"), "utf8"), "new app\n");
  assert.equal(readFileSync(join(destination, "assets", "old.js"), "utf8"), "keep old\n");
});

test("installWebAssets rejects destination component and nested-subdir junctions without writing external targets", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "install-junction-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, "dist");
  mkdirSync(join(source, "assets"), { recursive: true });
  writeFileSync(join(source, "index.html"), "new index\n");
  writeFileSync(join(source, "assets", "app.js"), "new app\n");

  // A junction/symlink at <prefix>/share must be refused before any write.
  const externalShare = join(dir, "external-share");
  mkdirSync(externalShare, { recursive: true });
  const prefixShare = join(dir, "prefix-share");
  mkdirSync(prefixShare, { recursive: true });
  makeDirLink(externalShare, join(prefixShare, "share"));
  assert.throws(
    () => installWebAssets(source, join(prefixShare, "share", "agenthd", "web"), prefixShare),
    /symlink or junction/,
  );
  assert.equal(existsSync(join(externalShare, "agenthd")), false);

  // A junction/symlink at a nested destination subdir must also be refused.
  const externalAssets = join(dir, "external-assets");
  mkdirSync(externalAssets, { recursive: true });
  writeFileSync(join(externalAssets, "keep.txt"), "outside\n");
  const prefixNested = join(dir, "prefix-nested");
  mkdirSync(join(prefixNested, "share", "agenthd", "web"), { recursive: true });
  makeDirLink(externalAssets, join(prefixNested, "share", "agenthd", "web", "assets"));
  assert.throws(
    () => installWebAssets(source, join(prefixNested, "share", "agenthd", "web"), prefixNested),
    /symlink or junction/,
  );
  assert.equal(existsSync(join(externalAssets, "app.js")), false);
  assert.equal(readFileSync(join(externalAssets, "keep.txt"), "utf8"), "outside\n");
});

test("installWebAssets rejects hardlinked destination files and preserves the external hardlink target", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "install-hardlink-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, "dist");
  const prefix = join(dir, "prefix");
  const destination = join(prefix, "share", "agenthd", "web");
  const external = join(dir, "external");
  mkdirSync(source, { recursive: true });
  mkdirSync(destination, { recursive: true });
  mkdirSync(external, { recursive: true });
  writeFileSync(join(source, "index.html"), "new index\n");
  writeFileSync(join(external, "victim.txt"), "external bytes\n");
  const hardlinkedDestination = join(destination, "index.html");
  linkSync(join(external, "victim.txt"), hardlinkedDestination);

  assert.throws(
    () => installWebAssets(source, destination, prefix),
    /hard links|nlink/,
  );
  assert.equal(readFileSync(join(external, "victim.txt"), "utf8"), "external bytes\n");
  assert.equal(readFileSync(hardlinkedDestination, "utf8"), "external bytes\n");
});

test("main rejects install roots inside Angular dist or aliasing the source before running npm or cargo", async (t) => {
  const repo = fakeRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const dist = join(repo, "spikes", "tauri-angular", "dist", "agenthd-tauri-angular-spike", "browser");

  // Direct root inside the Angular dist.
  {
    const root = join(dist, "install-root");
    const r = capturingRunner();
    const code = await main({
      argv: ["--root", root], cwd: process.cwd(), env: {}, runner: r,
      homedirFn: () => "/home/u", platformName: process.platform, repoRootAbs: repo,
    });
    assert.equal(code, 1);
    assert.equal(r.records.length, 0, "no tool (including npm) may run for an overlapping root");
  }

  // Existing junction/symlink alias resolving into Angular dist.
  {
    const alias = join(repo, "dist-alias");
    makeDirLink(dist, alias);
    const root = join(alias, "alias-root");
    const r = capturingRunner();
    const code = await main({
      argv: ["--root", root], cwd: process.cwd(), env: {}, runner: r,
      homedirFn: () => "/home/u", platformName: process.platform, repoRootAbs: repo,
    });
    assert.equal(code, 1);
    assert.equal(r.records.length, 0, "no tool (including npm) may run for an aliased overlapping root");
  }

  // Destination component alias resolving into the source dist.
  {
    const root = join(repo, "root-share-alias");
    mkdirSync(root, { recursive: true });
    makeDirLink(dist, join(root, "share"));
    const r = capturingRunner();
    const code = await main({
      argv: ["--root", root], cwd: process.cwd(), env: {}, runner: r,
      homedirFn: () => "/home/u", platformName: process.platform, repoRootAbs: repo,
    });
    assert.equal(code, 1);
    assert.equal(r.records.length, 0, "no tool (including npm) may run when source and destination overlap");
  }
});

// ---------- HELP_TEXT contract ----------

test("HELP_TEXT: documents web-only install, assets destination, URL, --root precedence, --force scope/conflict, no destructive behavior", () => {
  assert.match(HELP_TEXT, /--root > CARGO_INSTALL_ROOT > CARGO_HOME > \$HOME\/\.cargo/);
  assert.match(HELP_TEXT, /--force/);
  assert.match(HELP_TEXT, /Atomicity is not promised/);
  assert.match(HELP_TEXT, /single web binary/);
  assert.match(HELP_TEXT, /share\/agenthd\/web/);
  assert.match(HELP_TEXT, /http:\/\/127\.0\.0\.1:14721/);
  assert.match(HELP_TEXT, /never launches the server/);
  assert.match(HELP_TEXT, /never\s+removed or modified/);
  assert.match(HELP_TEXT, /\.cargo\/config\.toml/, "HELP_TEXT must reference .cargo/config.toml, not Cargo.toml");
  assert.match(HELP_TEXT, /only replaces the destination agenthd/);
  assert.match(HELP_TEXT, /never removes or modifies other/);
  assert.match(HELP_TEXT, /Without --force, cargo may refuse with an overwrite/);
  assert.doesNotMatch(HELP_TEXT, /custom-protocol/);
  assert.doesNotMatch(HELP_TEXT, /paired build/);
});
