# Paquete local Arch / CachyOS de `agenthd` web

## Estado vigente (Unidad 3)

El paquete Arch instala una sola aplicación web local:

- `/usr/bin/agenthd` — binario único Axum + SSE.
- `/usr/share/agenthd/web/` — bundle Angular `browser` (`index.html`, JS, CSS).
- `/usr/share/licenses/agenthd/LICENSE` — licencia MIT.

El binario sirve la interfaz y la API en `http://127.0.0.1:14721` por defecto
(`AGENTHD_WEB_PORT` permite cambiar el puerto). Por defecto resuelve los assets
respecto al ejecutable: `/usr/bin/agenthd` -> `/usr/share/agenthd/web`.
`AGENTHD_WEB_DIST` es solo un override de desarrollo y no se usa en el paquete.

No hay Tauri, TUI, `agenthd-gui`, `agenthd-web`, `custom-protocol`, GTK/WebKit ni
launcher desktop en el contrato actual. El paquete es `x86_64`, versión `0.1.0`,
pkgrel `2` (revisión de corrección Unidad 3).

Dependencias de runtime: `glibc`, `gcc-libs`.
Dependencias de build: `cargo`, `nodejs`, `npm` (más `base-devel` como
prerrequisito del entorno Arch). Node debe cumplir
`^22.22.3 || ^24.15.0 || >=26.0.0`.

## Snapshot local y build

El generador de snapshot sigue siendo `scripts/package-arch.mjs`; requiere Git,
Node, GNU `tar`, GNU `mv` y `gzip`. Genera `agenthd-0.1.0.tar.gz`, `PKGBUILD`
con SHA-256 real y el sidecar `.sha256` bajo un directorio nuevo y ausente
estrictamente dentro de `/tmp/opencode`, fuera del árbol fuente y sin enlaces
simbólicos que redirijan la salida.

```sh
node scripts/package-arch.mjs \
  --source-root /home/lukateric/dev/agent-handler \
  --output-dir /tmp/opencode/agenthd-web-prepared --list

node scripts/package-arch.mjs \
  --source-root /home/lukateric/dev/agent-handler \
  --output-dir /tmp/opencode/agenthd-web-prepared
```

El inventario incluye el manifiesto/lockfile raíz, `src/`, `tests/`, `agents/`,
`skills/`, `scripts/`, `packaging/`, docs y las fuentes/configs Angular + Axum
bajo `spikes/tauri-angular/` (incluido `scripts/run-web.mjs` y `src-tauri/src`).
Quedan excluidos `.git`, `target`, `node_modules`, `dist`, `.angular`, caches,
logs, secretos y temporales.

`build()` ejecuta en `spikes/tauri-angular/`:

1. `npm ci --include=dev`
2. `npm run build` y verifica `dist/agenthd-tauri-angular-spike/browser/index.html`
3. `cargo build --release --locked --manifest-path spikes/tauri-angular/src-tauri/Cargo.toml --bin agenthd`
   con `CARGO_TARGET_DIR="$srcdir/cargo-target"` y el mismo
   `--remap-path-prefix=$srcdir=/usr/src/debug/agenthd` para el único binario.

`package()` instala el binario, la licencia y copia los assets del bundle en
`$pkgdir/usr/share/agenthd/web/` con permisos `u=rwX,go=rX`.

Validación local de receta y tests disponibles:

```sh
bash -n packaging/arch/PKGBUILD.in
node --test scripts/install.test.mjs
node --test scripts/package-arch.test.mjs
```

La matriz vigente está en [VALIDATION.md](VALIDATION.md). No se debe ejecutar
`makepkg -s`, `makepkg -i`, `sudo`, `pacman` ni instalar en el host sin
autorización; las validaciones de build/instalación deben usar un entorno o
prefijo aislado.

## Historial (no vigente)

Las versiones anteriores describían un paquete paired `/usr/bin/agenthd` +
`/usr/bin/agenthd-gui` con Tauri v2, `custom-protocol`, GTK/WebKit y assets
embebidos. Esos artefactos y logs históricos bajo `/tmp/opencode/` (por ejemplo
`agenthd-arch-remapped`, `agenthd-arch-final`, `agenthd-paired-install`) quedan
como evidencia histórica inmutable y no describen el árbol ni el contrato
actual. No se regeneraron ni se reclamaron como builds de este cambio.
