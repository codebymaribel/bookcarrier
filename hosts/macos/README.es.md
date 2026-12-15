# Bookcarrier en macOS

[🇬🇧 English](./README.md) · [🇪🇸 Español](./README.es.md)

El host de macOS corre el demonio como LaunchAgent y agrega un panel de control (`bookcarrierctl`) y un ítem en la barra de menú (SwiftBar). Cumple el [contrato de hosts](../README.md). Los comandos de abajo se corren desde la raíz del repo, y el resto del proyecto está descripto en el [README principal](../../README.es.md).

Antes de instalar, terminá la Instalación del README principal ([archivo de configuración](../../README.es.md#2-creá-el-archivo-de-configuración), `pnpm build`). Instalá FanFicFare con `brew install fanficfare`.

> **Movido desde la raíz del repo (feature 8).** El script de control, la plantilla del plist y el plugin de SwiftBar vivían en `bin/`, `launchd/` y `swiftbar/`. El plist y el plugin de SwiftBar ya instalados siguen apuntando a esas rutas viejas. Si los instalaste antes de esta mudanza, volvé a correr `hosts/macos/bin/bookcarrierctl install` y `hosts/macos/bin/bookcarrierctl menubar install <carpeta>` desde la ruta nueva (y corregí tu symlink o la entrada del `PATH` de `bookcarrierctl`).

## Ejecutalo como LaunchAgent

El host de macOS trae un plist de plantilla, [`launchd/com.codebymaribel.bookcarrier.plist`](./launchd/com.codebymaribel.bookcarrier.plist). Arranca el demonio al iniciar sesión (`RunAtLoad`), lo relanza si se cae pero no después de una salida limpia (`KeepAlive: { SuccessfulExit: false }`), espera 10 s entre relanzamientos (`ThrottleInterval`) y escribe sus logs en `~/Library/Logs/Bookcarrier/`.

`hosts/macos/bin/bookcarrierctl install` lo instala por vos: copia la plantilla a `~/Library/LaunchAgents/`, completa las rutas absolutas del repo y de tu carpeta personal (launchd no expande `~` ni `$HOME`), crea la carpeta de logs, valida el plist con `plutil -lint` y lo carga. No hay que editar nada a mano.

```bash
brew install node@24          # ruta estable: /opt/homebrew/opt/node@24/bin/node
pnpm build                    # install necesita dist/index.js
hosts/macos/bin/bookcarrierctl install
hosts/macos/bin/bookcarrierctl status     # Bookcarrier: running (PID 30046) · 0 in retry queue
```

- Si falta Node 24 o `dist/index.js`, `install` te dice cuál y qué correr, y no escribe nada.
- Si volvés a correr `install`, reemplaza el plist instalado por una copia nueva de la plantilla y recarga el job: así se aplican los cambios a la plantilla. Si el plist nuevo no es válido, no se cambia nada.
- `bookcarrierctl uninstall` descarga el job y borra el plist. Conserva los logs, la cola y el spool.

`bookcarrierctl` no tiene un bin de npm (tiene que andar sin Node en el `PATH`, para la barra de menú). Para correrlo desde cualquier lado, hacé un symlink en una carpeta que esté en tu `PATH`, o agregá el `hosts/macos/bin/` del repo a tu `PATH`:

```bash
ln -s "$PWD/hosts/macos/bin/bookcarrierctl" ~/bin/bookcarrierctl    # desde la raíz del repo; ~/bin tiene que estar en tu PATH
# o, en ~/.zshrc:
export PATH="/ruta/absoluta/a/bookcarrier/hosts/macos/bin:$PATH"
```

Anda desde cualquier carpeta y a través de un symlink. En el resto de este README aparece como `bookcarrierctl`; todos sus comandos están en [Panel de control](#panel-de-control).

Algunas cosas para tener en cuenta:

- **No saques la entrada `EnvironmentVariables.PATH`.** launchd les da a sus procesos un `PATH` casi vacío, y los subprocesos lo heredan. Sin el prefijo de Homebrew, `fanficfare` no se encuentra y cada descarga falla como si la configuración estuviera rota. La verificación de arranque de arriba lo registra si eso pasa.
- **La ruta de node es la de Homebrew con versión** (`/opt/homebrew/opt/node@24/bin/node`): sobrevive a las actualizaciones de parche y no salta de versión mayor. La ruta de nvm incluye la versión de parche y se rompe al actualizar.
- **Editá la plantilla de `hosts/macos/launchd/`, no la copia instalada**: `install` sobrescribe `~/Library/LaunchAgents/com.codebymaribel.bookcarrier.plist`.
- Solo una instancia puede escuchar el bot: detené cualquier `pnpm start` antes de instalar el LaunchAgent.
- Logs: un solo archivo, `~/Library/Logs/Bookcarrier/bookcarrier.log` (sin rotación), con las líneas INFO, WARN y ERROR del demonio en orden. `bookcarrierctl logs` muestra sus últimas líneas. Una instalación de antes del log único sigue escribiendo en los viejos `bookcarrier.out.log` y `bookcarrier.err.log` hasta que volvés a correr `bookcarrierctl install`; los archivos viejos no se borran.

## Reiniciá el daemon

El daemon lee `~/.bookcarrier/config.json` y carga `dist/` solo al arrancar, así que necesita un reinicio después de cualquier cambio. Qué correr depende de qué cambiaste:

| Cambiaste | Corré |
| --- | --- |
| El código (`src/`) | `pnpm build` y después `bookcarrierctl restart` |
| `~/.bookcarrier/config.json` | `bookcarrierctl restart` (no hace falta build) |
| La plantilla del plist (`launchd/…plist`) | `bookcarrierctl install` |

`restart` frena el proceso que está corriendo y lo arranca de nuevo. Si cambiaste la plantilla no alcanza, porque launchd se queda con la copia que cargó; `install` escribe un plist nuevo y recarga el job.

Fijate que haya vuelto a arrancar:

```bash
bookcarrierctl status     # Bookcarrier: running (PID 30046) · 0 in retry queue
bookcarrierctl logs       # últimas 50 líneas de bookcarrier.log
```

`running` con un PID quiere decir que está andando. Si dice `crashed` o `stopped`, las últimas líneas `WARN`/`ERROR` de `bookcarrier.log` dicen por qué (por ejemplo, un error de configuración nombra el campo).

Si lo corrés con `pnpm start`, frenalo con `Ctrl+C` y corré `pnpm start` de nuevo.

## Panel de control

`hosts/macos/bin/bookcarrierctl` es lo único que habla con `launchctl` para Bookcarrier, y el ítem de la barra de menú solo llama a `bookcarrierctl`. Es Bash pelado y no necesita Node. En [Ejecutalo como LaunchAgent](#ejecutalo-como-launchagent) está cómo ponerlo en tu `PATH`.

| Comando | Qué hace | Salida |
|---|---|---|
| `status [--porcelain]` | El estado (`running` con su PID, `stopped`, `crashed` con el último código de salida, `not-loaded`, `not-installed`) y la cantidad de pedidos en la cola de reintentos, separados entre los que esperan descargarse y los que esperan enviarse (`2 in retry queue (1 to download, 1 to send)`). `--porcelain` imprime líneas `state=`, `pid=`, `last_exit=`, `queue_items=`, `queue_download=` y `queue_send=` para scripts (`-` cuando no hay valor, `?` en los conteos de la cola cuando no se puede leer el archivo). | 0 si está corriendo, 3 si no |
| `start` | Arranca el demonio (carga el job si no está cargado). Si ya está corriendo, lo dice y no hace nada. | 0 / 1 |
| `stop` | Manda SIGTERM, así el demonio sale limpio y launchd no lo relanza hasta `bookcarrierctl start`. Espera hasta 15 s; si sigue corriendo, lo dice y sale con 1. Nunca manda SIGKILL. | 0 / 1 |
| `restart` | Frena el demonio y lo arranca de nuevo, por ejemplo después de `pnpm build` (carga el job si no está cargado). | 0 / 1 |
| `install` | Instala el LaunchAgent y lo carga; volvé a correrlo para aplicar cambios a la plantilla (ver [Ejecutalo como LaunchAgent](#ejecutalo-como-launchagent)). | 0 / 1 |
| `uninstall` | Descarga el job y borra su plist. Conserva los logs, la cola y el spool. | 0 / 1 |
| `logs [-f]` | Las últimas 50 líneas de `bookcarrier.log`. `-f` (o `--follow`) lo sigue hasta `Ctrl+C`. | la de `tail` |
| `menubar install <carpeta>` | Instala el plugin de SwiftBar en `<carpeta>` (ver abajo). | 0 / 1 |
| `help` | Muestra el uso. | 0 |

Un comando u opción desconocidos muestran el uso y salen con 2. Si el LaunchAgent no está instalado, `start`, `stop` y `restart` salen con 1 y `Bookcarrier is not installed. Run: bookcarrierctl install`.

> Los mensajes de `bookcarrierctl` y del menú están en inglés, como los del bot.

**`queuePath` propio:** `bookcarrierctl` y la barra de menú leen la cola de `~/.bookcarrier/queue.json`. Si configuraste `queuePath` en `config.json`, definí también `BOOKCARRIER_QUEUE_FILE` con la misma ruta (no lee `config.json`).

Por debajo usa `launchctl list`, `bootstrap`, `bootout`, `kickstart [-k]` y `kill SIGTERM` sobre `gui/$(id -u)/com.codebymaribel.bookcarrier`, así que siguen andando a mano si alguna vez los necesitás.

### Barra de menú (SwiftBar)

[SwiftBar](https://github.com/swiftbar/SwiftBar) muestra el estado del demonio en la barra de menú y te deja arrancarlo o frenarlo con un clic.

1. `brew install swiftbar`
2. Abrí SwiftBar y elegí una carpeta de plugins cuando te la pida (por ejemplo `~/SwiftBarPlugins`).
3. Instalá el plugin en esa carpeta:

   ```bash
   bookcarrierctl menubar install ~/SwiftBarPlugins
   ```

   Escribe ahí `bookcarrier.10s.sh`, con la ruta de este repo completada. Volvé a correrlo si movés el repo.

El ícono tiene un símbolo distinto para cada estado, así que no depende del color:

| Estado | Ícono | Primera línea del menú | Acciones |
|---|---|---|---|
| Corriendo | libro relleno (`book.fill`) | `Running · PID 30046` | Stop, Restart |
| Frenado o no cargado | libro con contorno (`book`) | `Stopped` | Start |
| Caído | triángulo de advertencia (`exclamationmark.triangle.fill`) | `Crashed (last exit 9) — launchd will retry` | Start |
| No instalado | libro cerrado (`book.closed`) | `Not installed` | Install |
| `bookcarrierctl` falta o falla | signo de pregunta (`questionmark.circle`) | el error | ninguna |

- La segunda línea muestra la cola de reintentos separada por etapa: `Retry queue: 1 to download · 1 to send` (siempre las dos partes, aunque una sea 0), `Retry queue: empty` cuando no tiene pedidos, o `Retry queue unreadable`.
- Las acciones corren el comando de `bookcarrierctl` correspondiente en segundo plano (sin ventana de Terminal) y refrescan el menú enseguida.
- Todos los menús tienen además **Open logs** (`bookcarrier.log` en Console), **Open spool folder** (`~/.bookcarrier/spool` en Finder) y **Open queue file**.
- El plugin se refresca cada 10 segundos (el `10s` de su nombre). Un comando de `bookcarrierctl` que cambia el estado, corrido en la terminal, también lo refresca en el momento.
- Para que SwiftBar arranque al iniciar sesión, usá su propia opción "Launch at login".
