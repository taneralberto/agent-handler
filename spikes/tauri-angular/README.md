# `agenthd` web — frontend Angular + backend Axum

> Ruta física histórica: `spikes/tauri-angular/` y `src-tauri/` se conservan
> por compatibilidad operativa. El runtime actual **no usa Tauri ni TUI**:
> es una aplicación web local servida por un único binario `agenthd`.

## Arquitectura vigente

- Frontend: Angular 22 en `src/app/`; transporte único `src/app/transport.ts`
  con HTTP `POST /api/<command>` y SSE `GET /events` (sin imports `@tauri-apps`).
- Backend: `src-tauri/src/` (Axum + Tokio). Comandos HTTP/SSE y seguridad
  same-origin/loopback en `web.rs`; registry de trabajos en `jobs.rs`; helpers
  de dominio en `lib.rs` sobre la biblioteca raíz `agenthd`.
- Binario único: `agenthd` (`src-tauri/src/web_main.rs`). `agenthd-web`,
  `agenthd-gui`, Tauri y el launcher desktop están retirados.
- Loopback obligatorio: `127.0.0.1`; puerto por defecto `14721`,
  configurable con `AGENTHD_WEB_PORT`.
- Sin argumentos CLI: el binario rechaza cualquier argumento (incluidos
  `--repo` y `--repo=...`) antes de arrancar con error claro y exit no cero.
  El checkout se configura desde la UI web (Settings).

## Ejecutar en desarrollo

Desde la raíz del repo:

```sh
npm run web
```

Equivale a compilar Angular (`npm run build`) y ejecutar
`scripts/run-web.mjs`, que lanza el binario con `AGENTHD_WEB_DIST` apuntando al
`dist/agenthd-tauri-angular-spike/browser` real. Abrir
`http://127.0.0.1:14721` (o el puerto de `AGENTHD_WEB_PORT`).

Variables de desarrollo:

- `AGENTHD_WEB_DIST`: override explícito del directorio de assets Angular.
- `AGENTHD_WEB_PORT`: puerto loopback (default `14721`).
- `CARGO`: ejecutable de Cargo opcional para `run-web.mjs`.

Sin `AGENTHD_WEB_DIST`, el binario instalado resuelve los assets respecto al
ejecutable: `<prefix>/bin/agenthd(.exe)` -> `<prefix>/share/agenthd/web` (no
desde el cwd).

## Build, tests e instalación

Desde `spikes/tauri-angular/`:

```sh
npm run build
npm run test:unit
cargo check --manifest-path src-tauri/Cargo.toml --locked --offline
cargo test --manifest-path src-tauri/Cargo.toml --lib --locked --offline
cargo build --manifest-path src-tauri/Cargo.toml --locked --offline --bin agenthd
```

La instalación recomendada se ejecuta desde la raíz y usa
`scripts/install.mjs`: construye el frontend, instala el único binario
`agenthd` en `<prefix>/bin` y copia los assets en
`<prefix>/share/agenthd/web`.

```sh
npm run install:global
npm run install:global -- --root /absolute/prefix
```

Luego se lanza `<prefix>/bin/agenthd` y se abre
`http://127.0.0.1:14721`.

## Seguridad y contratos conservados

- `Host` limitado a `localhost:<port>` / `127.0.0.1:<port>`; `Origin` same-origin;
  `Sec-Fetch-Site` same-origin; POST JSON; preflights rechazados; sin CORS.
- Headers `X-Frame-Options: DENY`, CSP restrictiva, `nosniff`, `Referrer-Policy`.
- Static serving contenido en `dist`, sin traversal ni symlinks externos.
- Handshake SSE `agenthd-instance` y cabecera `X-Agenthd-Instance`: un reinicio
  bloquea mutaciones remotas hasta recarga explícita.
- `Paths::from_env` usa `HOME` o, si falta/vacío en Windows, `USERPROFILE`.
- Contratos de dominio y tests de negocio viven en la biblioteca raíz `agenthd`;
  el backend web reutiliza los helpers sin duplicar reglas.

## Comandos obsoletos

Ya no existen ni deben usarse:

- `npm run tauri`, `tauri dev`, `tauri build`, `--features custom-protocol`
- `agenthd-web`, `agenthd-gui`, `agenthd gui`, `agenthd tui`
- `agenthd --repo <path>` (el binario web rechaza argumentos; usar Settings)
- `@tauri-apps/api`, `@tauri-apps/cli`, `src-tauri/tauri.conf.json`,
  `capabilities/`, `icons/`

## Historial (no vigente)

La evolución histórica del spike Tauri v2 (D1), la TUI anterior, el launcher
desktop, el empaquetado paired CLI + GUI, los conteos antiguos y las
limitaciones de WebKit/GTK están documentados en `EVIDENCE.md` y en el
historial de Git. `EVIDENCE.md` es un archivo histórico: no describe el runtime
web actual ni sus comandos vigentes.
