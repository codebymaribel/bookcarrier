# Bookcarrier en un TV box Android (Termux)

[🇬🇧 English](./README.md) · [🇪🇸 Español](./README.es.md)

Este host corre el demonio las 24 horas en un TV box Android con [Termux](https://termux.dev). Un servicio de runit lo supervisa, Termux:Boot lo arranca después de un reinicio, y compilás y desplegás desde tu máquina de desarrollo con `hosts/termux/bin/box`. Cumple el [contrato de hosts](../README.md) y se probó en una Mi Box S (1.ª gen, Android 9, ARM de 32 bits, solo Wi‑Fi).

```
máquina de desarrollo ──pnpm build + pnpm test──▶ box deploy ──rsync + ssh──▶ box: ~/bookcarrier ──runit──▶ node dist/index.js
```

Por qué se compila en la máquina de desarrollo: TypeScript 7 no tiene binario para Termux (`process.platform` es `android`), así que `pnpm build` falla en el box. El box solo recibe `dist/`, `package.json`, `pnpm-lock.yaml` y `hosts/termux/`, y ahí corre `pnpm install --prod` (las dependencias de producción son JavaScript puro).

## Antes de empezar

- **Frená cualquier otro Bookcarrier primero** (por ejemplo el LaunchAgent de macOS: `bookcarrierctl uninstall` en la Mac, ver la [guía de macOS](../macos/README.es.md)). Dos instancias con el mismo token del bot fallan con el `409 Conflict` de Telegram y entran en un bucle.
- Necesitás `adb` en la máquina de desarrollo para cambiar los ajustes del box, y `rsync` y `ssh` para el despliegue.
- La máquina de desarrollo necesita el repo con las dependencias instaladas (`pnpm install`). El archivo de configuración no se hace ahí: vive en el box (paso 7).

## 1. Instalá Termux y Termux:Boot

1. Instalá **Termux** y **Termux:Boot** desde sus releases de GitHub, los dos de la misma fuente: comparten firma, y mezclar fuentes rompe Termux:Boot. Play Protect marca Termux:Boot como insegura al instalarla; es lo esperado.
2. **Abrí Termux:Boot una vez.** Android no le manda el aviso de arranque a una app que nunca se abrió.

## 2. Ajustes del box

Corré esto desde la máquina de desarrollo, con `adb` conectado al box:

```bash
adb shell settings put secure sleep_timeout -1     # no dormir nunca por tiempo (por defecto son 3 h)
adb shell settings put global hdmi_control_auto_device_off_enabled 0   # no dormir cuando se apaga la tele (HDMI-CEC)
```

- **Nunca duermas el box con el botón de encendido de su control.** Un box dormido suspende la CPU y apaga el Wi‑Fi, aunque Termux tenga su wake lock: el demonio se congela (no muere) y el bot no recibe links hasta que el box despierte.
- **Si el box está conectado a una tele**, al apagar la tele esta le manda una orden de apagado por HDMI-CEC y el box se duerme. El segundo comando de arriba hace que el box la ignore; el resto de CEC (por ejemplo, el control de la tele) sigue andando. Si igual se duerme, apagá CEC del todo (`adb shell settings put global hdmi_control_enabled 0`) o en los ajustes de la tele (Anynet+, SimpLink, Bravia Sync…). Verificá: apagá la tele, esperá un par de minutos y corré `box status` desde la máquina de desarrollo.
- **Apagá solo el monitor o la tele**, con su propio botón. En el protector de pantalla (`Dreaming`) el box sigue con CPU y red, y el demonio sigue andando.

## 3. Instalá los paquetes

En Termux, en el box:

```bash
pkg install nodejs-lts python clang make sqlite openssh termux-services rsync
npm install -g pnpm@11
pip install fanficfare
```

- Usá **`nodejs-lts`** (Node 24, que cumple `engines`), **no `nodejs`**: ese instala Node 26, que este proyecto todavía no soporta.
- `pip install fanficfare` compila dos extensiones en C (`brotli`, `apsw`) porque no hay wheels para Android de 32 bits. Tarda varios minutos, una sola vez. Por eso `clang`, `make` y `sqlite` van antes.
- `pnpm` no viene con `nodejs-lts`, y `rsync` tiene que existir en los dos extremos, por eso están en las listas de arriba.
- Cerrá Termux del todo ("Exit" en su notificación) y volvé a abrirlo. Así el `PATH` queda al día y, la primera vez después de instalar `termux-services`, arranca el supervisor de runit (`runsvdir`); sin él, el primer despliegue falla en el último paso con "the supervisor did not pick the service up". Verificá: `node -v`, `pnpm -v`, `fanficfare --version` y `pgrep -a runsvdir` (tiene que mostrar una línea). Si `runsvdir` no está corriendo, arrancalo con `source $PREFIX/etc/profile.d/start-services.sh`. Después de un reinicio lo arranca el script de arranque.

## 4. SSH al box (solo con llave)

El `sshd` de Termux escucha en el puerto **8022**.

1. En el box, poné una contraseña de login temporal con el comando `passwd`, y anotá tu usuario (`whoami`) y la IP del box (`ip -4 addr show wlan0`).
2. Arrancá el servidor una vez: `sshd`.
3. Desde la máquina de desarrollo, copiá tu llave pública: `ssh-copy-id -p 8022 <usuario>@<ip-del-box>`.
4. En el box, apagá las contraseñas: poné `PasswordAuthentication no` en `$PREFIX/etc/ssh/sshd_config` y reinicialo: `pkill sshd; sshd`.
5. Comprobá desde la máquina de desarrollo que la llave sigue dejándote entrar antes de cerrar la sesión vieja.

## 5. El alias SSH en la máquina de desarrollo

`box` llega al box por un alias SSH, así que ninguna IP, puerto ni llave está en el repo. Agregá esto a `~/.ssh/config` en la máquina de desarrollo:

```
Host bookcarrier-box
    HostName <ip-del-box>
    Port 8022
    User <usuario-de-termux>
    IdentityFile ~/.ssh/<tu-llave>
```

Después `ssh bookcarrier-box` tiene que dejarte entrar. Para usar otro nombre de alias, definí `BOOKCARRIER_BOX`:

```bash
BOOKCARRIER_BOX=mi-box hosts/termux/bin/box status
```

Dale al box una IP fija en tu router para que el alias siga andando.

## 6. La llave de la Kindle y su clave de host

En el box:

1. Poné en `~/.ssh/` la llave SSH que acepta la Kindle, por ejemplo `~/.ssh/kindle`, y corré `chmod 600 ~/.ssh/kindle`. Usá una llave hecha solo para la Kindle. (El demonio rechaza una llave con permisos abiertos.)
2. Registrá la clave de host de la Kindle **una sola vez**. El demonio se conecta con `BatchMode=yes`, así que sin esto el primer `scp` falla con "Host key verification failed". Conectate a mano y respondé `yes`:

   ```bash
   ssh -p 2222 -i ~/.ssh/kindle <kindleUser>@<kindleHost> echo ok
   ```

   Usá el mismo puerto que `kindlePort` en la configuración (`2222` para el servidor SSH de KOReader).

## 7. Configuración y ajustes de FanFicFare

En el box (con un editor, o con `scp -P 8022` desde la máquina de desarrollo: `box deploy` nunca copia esto):

```bash
mkdir -p ~/.bookcarrier ~/.fanficfare
# creá ~/.bookcarrier/config.json (mirá config.example.json en el repo y el README principal)
chmod 600 ~/.bookcarrier/config.json
```

- En `config.json`, `sshKeyPath` tiene que ser una ruta **dentro del home de Termux**: `/data/data/com.termux/files/home/.ssh/kindle` (un `~` inicial también se expande).
- **Login de AO3 (`personal.ini`).** Algunas obras son solo para usuarios registrados de AO3. Sin login, FanFicFare falla con "Login Failed on non-interactive process", no baja nada y sale con 0, así que el bot solo dice "finished but left no EPUB". Creá `~/.fanficfare/personal.ini` en el box (o copiá el de tu host anterior):

  ```ini
  [archiveofourown.org]
  username:TU_USUARIO_DE_AO3
  password:TU_CONTRASEÑA_DE_AO3
  is_adult:true
  ```

  Después, `chmod 600 ~/.fanficfare/personal.ini`. FanFicFare lo lee en cada descarga, así que no hace falta reiniciar. Podés usar una cuenta de AO3 creada solo para el bot.
- `dailyCheckTime` está en UTC, como siempre.
- **Si venís de otro host:** copiá la config y tus fics seguidos desde la máquina de desarrollo, y después corregí `sshKeyPath` en el box:

  ```bash
  # primero en el box: mkdir -p ~/.bookcarrier ~/.fanficfare
  # después en el host viejo (la Mac), con el alias del paso 5:
  scp ~/.bookcarrier/config.json ~/.bookcarrier/follows.json ~/.bookcarrier/daily-check.json bookcarrier-box:.bookcarrier/
  scp ~/.fanficfare/personal.ini bookcarrier-box:.fanficfare/    # solo si tenés uno
  ```

  **No** copies `queue.json` ni `spool/`: los pedidos en cola apuntan a rutas de EPUB del host viejo. Esperá a que `/status` diga que la cola de reintentos está vacía antes de mudarte.

## 8. Borrá los archivos de las pruebas de campo

Si probaste Termux:Boot mientras probabas el box, borrá el script de prueba y el probe que lanzaba, para que no corran junto a Bookcarrier:

```bash
rm ~/.termux/boot/start.sh ~/probe.sh
```

(El script de arranque propio de Bookcarrier es `~/.termux/boot/bookcarrier`, que instala `bookcarrierctl install`.)

## 9. Primer despliegue

Desde la raíz del repo, en la máquina de desarrollo:

```bash
hosts/termux/bin/box deploy
```

Compila, corre toda la suite de tests (si falla uno se detiene antes de mandar nada), copia los archivos a una carpeta temporal del box, corre ahí `pnpm install --prod --frozen-lockfile`, pone la copia nueva como `~/bookcarrier` (la anterior queda como `~/bookcarrier.prev`), corre `bookcarrierctl install` y reinicia el servicio. Si un paso falla dice `deploy failed at: <paso>` y sale con 1; antes del cambio de carpeta, el servicio que está corriendo no se toca.

Comprobalo:

```bash
hosts/termux/bin/box status      # Bookcarrier: running (PID 12345) · 0 in retry queue
hosts/termux/bin/box logs
```

Después mandale un link al bot.

## Uso diario

Desde la máquina de desarrollo, con `hosts/termux/bin/box`:

| Comando | Qué hace |
| --- | --- |
| `box deploy` | Compila, testea, copia, instala dependencias y reinicia (usalo después de cualquier cambio de código). |
| `box status [--porcelain]` | El `bookcarrierctl status` del box, con su código de salida (0 si está corriendo, 3 si no). |
| `box logs [-f]` | Las últimas 50 líneas del log; `-f` lo sigue hasta `Ctrl+C`. |
| `box shell` | Una shell en el box, que empieza en `~/bookcarrier`. |

En el box, `bookcarrierctl` es `~/bookcarrier/hosts/termux/bin/bookcarrierctl` (si querés, agregá `alias bookcarrierctl=~/bookcarrier/hosts/termux/bin/bookcarrierctl` a `~/.bashrc`):

| Comando | Qué hace | Salida |
| --- | --- | --- |
| `status [--porcelain]` | El estado (`running` con su PID, `down`, `not-installed`) y la cola de reintentos; `--porcelain` imprime `state=`, `pid=`, `queue_items=`, `queue_download=` y `queue_send=`. | 0 si está corriendo, 3 si no |
| `start` | Arranca el servicio. | 0 / 1 |
| `stop` | Lo frena, y queda frenado hasta `start`, un reinicio del box o el próximo `box deploy` (los dos lo vuelven a levantar). | 0 / 1 |
| `restart` | Lo reinicia, y vuelve enseguida. | 0 / 1 |
| `install` | Pone el servicio de runit y el script de arranque en su lugar y lo arranca (cada despliegue lo corre). | 0 / 1 |
| `uninstall` | Saca el servicio y el script de arranque. Conserva la configuración, el estado, el spool y los logs. | 0 |
| `logs [-f]` | Las últimas 50 líneas del log del servicio (`$PREFIX/var/log/sv/bookcarrier/current`); `-f` lo sigue. | la de `tail` |
| `help` | Muestra el uso. | 0 |

Un comando u opción desconocidos muestran el uso y salen con 2. Si el servicio no está instalado, `start`, `stop` y `restart` salen con 1 y `Bookcarrier is not installed. Run: bookcarrierctl install`.

Cómo se comporta el servicio:

- Una parada o un reinicio pedidos hacen que el demonio salga con 0. Después de `stop` queda frenado; después de `restart` o de un despliegue se relanza enseguida.
- Cualquier otra salida (por ejemplo 1 por un 409 o un token malo) se relanza a los 10 segundos.
- Después de un reinicio del box el servicio vuelve solo (Termux:Boot levanta el wake lock, `sshd` y el supervisor de runit).
- Después de cambiar `~/.bookcarrier/config.json`, corré `bookcarrierctl restart` (no hace falta desplegar).
- `status` lee la cola de `~/.bookcarrier/queue.json`. Si configuraste `queuePath` en `config.json`, definí también `BOOKCARRIER_QUEUE_FILE` con la misma ruta en la shell donde lo corrés.

### Comprobá la zona horaria una vez

`/status` y `/list` muestran los horarios en la hora local del demonio. Después del primer despliegue, mandá `/status` y compará un horario con el reloj del box. Si aparece en UTC en vez de tu zona, el servicio no recibió la zona horaria de Termux: anotalo, es un pendiente conocido (exportar `TZ` en `service/run`).

## Volver atrás a mano

Un despliegue conserva la copia anterior como `~/bookcarrier.prev`. Si la nueva anda mal, en el box:

```bash
mv ~/bookcarrier ~/bookcarrier.bad
mv ~/bookcarrier.prev ~/bookcarrier
~/bookcarrier/hosts/termux/bin/bookcarrierctl restart
```

El próximo `box deploy` reemplaza `~/bookcarrier.prev`.

## Advertencias

- **No guardes nada en `~/storage`** (el almacenamiento compartido de Android, que otras apps pueden leer). El home de Termux es privado de la app; guardá ahí las llaves, `config.json` y `personal.ini`.
- **La depuración por red de `adb` en el puerto 5555 es el punto más expuesto** de tu red local: cualquiera en la red puede usarla. Apagala cuando no estés administrando el box.
- AO3 puede responder `429` desde el box, como desde cualquier host; la cola de reintentos lo maneja (ver el [README principal](../../README.es.md#cola-de-reintentos)).

## Archivos de este host

```
bin/box             se corre desde la máquina de desarrollo: deploy, status, logs, shell
bin/bookcarrierctl  corre en el box: status, start, stop, restart, install, uninstall, logs
service/            el servicio de runit: run, finish, log/run
boot/bookcarrier    el script de Termux:Boot
test/               tests con Vitest (con sv, ssh, rsync y pnpm falsos)
```
