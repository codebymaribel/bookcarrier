# Bookcarrier en la Mi Box S: respuesta a la propuesta de viabilidad

> Field report by the owner, kept verbatim (Spanish) as the primary evidence for feature 8. Received 2026-12-11. The English summary and the analysis are in [research.md](./research.md). Note: the report proposed the folder `07-termux-host`; 07 was already taken by `/list` `/drop` `/status`, so this feature is 08.

Fecha: 2026-12-10. Basado en pruebas reales en el aparato (2026-12-05 al 2026-12-10) y en una revisión del repo `codebymaribel/bookcarrier` (commit 7cf62ca).

## Veredicto

**Viable con la Opción A (Termux).** El código del daemon (`src/`) no necesita cambios para correr en el box. El trabajo que falta es de operación: compilar en la Mac, desplegar, supervisar con runit y arrancar con Termux:Boot.

## Corrección de la premisa: el aparato no es el de la propuesta

La propuesta asume un Xiaomi TV Box S **2.ª gen** con Android TV 12+ y ARM64. El aparato real es la **Mi Box S de 1.ª gen (MDZ-22-AB)**:

| Dato | Valor medido (`adb shell`) |
| --- | --- |
| Android | 9 |
| ABI | `armeabi-v7a,armeabi` → **sistema de 32 bits** (Termux instala paquetes `arm`, no `aarch64`) |
| RAM | MemTotal ~1,94 GB; MemAvailable ~990 MB en reposo, ~773 MB con Stremio reproduciendo |
| Red | Solo Wi‑Fi: el box no tiene puerto Ethernet |
| Phantom process killer | No existe (llegó en Android 12): no hace falta ningún ajuste por `adb` |

## Respuestas a las 7 preguntas

### 1. ¿Termux mantiene el proceso vivo 24/7?

Sí, con dos condiciones de configuración del box.

- **Suspensión dura:** al dormirse (botón de encendido del control, `KEYCODE_SLEEP` o `sleep_timeout`, que por defecto es 3 h), el firmware **suspende la CPU y apaga el Wi‑Fi aunque Termux tenga `termux-wake-lock`**. El wake lock aparece en `dumpsys power` (`PARTIAL_WAKE_LOCK 'termux:service-wakelock'`), pero se ignora.
- **El proceso no muere:** se congela y retoma al despertar con el mismo PID. La revisión diaria se recupera sola; lo único que se pierde es la recepción de links mientras duerme.
- **En el protector de pantalla (`Dreaming`) el box sigue con CPU y red.** Ahí funciona.
- **Configuración necesaria:**
  - `adb shell settings put secure sleep_timeout -1` (no dormir nunca por tiempo);
  - no apagar la caja con su control; apagar solo el monitor con su propio botón.
- **Prueba de 17 h** (2026-12-07 19:59 → 2026-12-08 13:07) con un script que consulta `api.telegram.org` cada minuto: 1007 líneas, ningún hueco de más de 90 s, 9 fallos aislados (cada uno seguido de una respuesta correcta al minuto siguiente).
- **Reinicios:** el box se reinició una vez durante las pruebas (tiene un bug conocido de reinicios aleatorios). Termux no vuelve solo; **Termux:Boot v0.8.1 lo resuelve** (verificado con `adb reboot`: levantó wake lock, `sshd` y el proceso de prueba sin abrir Termux).
- El ajuste del phantom process killer no aplica en Android 9.

### 2. ¿Hay Node 24 para Termux?

Sí. `pkg install nodejs-lts` instaló **Node v24.23.0** (`arm`), que cumple `engines: >=24.15.0 <25`. (`pkg install nodejs` instala la 26.x; no usarlo).

Pero hay un bloqueo en el build:

- **TypeScript 7.0.2 no corre en Termux.** `typescript/lib/getExePath.js` busca el paquete `@typescript/typescript-${process.platform}-${process.arch}`; en Termux `process.platform` es `android` y TS 7 no publica binario para Android. `pnpm build` falla en el box.
- **Solución:** compilar y correr los tests en la Mac; copiar al box solo `dist/`, `package.json` y el lockfile, y hacer `pnpm install --prod` ahí (`grammy` y `write-file-atomic` son JS puro).
- `engines` no se valida al ejecutar `node dist/index.js`. Riesgo futuro: Termux mantiene un solo paquete LTS; cuando pase a Node 26, `pnpm install` va a avisar. Conviene relajar a `>=24.15.0` cuando la suite pase en 26.
- La suite corre bien fuera de macOS: en Linux pasan 963 de 975 tests. Los 12 que fallan están todos en `test/bookcarrierctl.test.ts` (dependen de `launchctl`/`plutil`).

### 3. ¿`pip install fanficfare` funciona?

Sí. **FanFicFare 4.63.0** sobre **Python 3.14.10**. Dos dependencias son extensiones en C sin wheel para Android de 32 bits (`brotli`, `apsw`), así que antes hay que hacer `pkg install python clang make sqlite`. La compilación tarda varios minutos, una sola vez.

Descargas reales desde el box (2026-12-10), con los mismos argumentos que `downloader.ts`: FanFicFare arranca, llega a AO3 y AO3 responde **429 Too Many Requests** en `?view_full_work=true` (dos intentos; salida con código 1 tras unos 2:30‑2:50 min de reintentos). Es el límite de AO3, que el proyecto ya maneja (la Mac y el box comparten IP pública y, con ella, el límite). La cadena Python → red → AO3 funciona; no se considera un bloqueo para la migración.

FanFicFare lee `~/.fanficfare/personal.ini` del usuario que corre el daemon. Si en la Mac existe (por ejemplo con `is_adult:true` o login de AO3), hay que copiarlo al box con `chmod 600`.

### 4. RAM

MemAvailable ~990 MB en reposo y ~773 MB con Stremio reproduciendo. Node (60‑100 MB) más FanFicFare entran con margen. Las descargas no se hacen mientras se mira la tele, así que el caso con video no es relevante. Pico de FanFicFare medido con `time -v` en las descargas que terminaron en 429: 34‑37 MB.

### 5. ¿La red se mantiene en standby?

- Dormido: **no**. El Wi‑Fi se apaga (`Host is down`, `adb` se desconecta).
- En `Dreaming`: **sí**, con cortes aislados de menos de un minuto.
- No hay Ethernet.

### 6. ¿Modo kiosco?

No hace falta. Alcanza con `sleep_timeout -1`, no usar el botón de encendido del control del box y apagar el monitor con su botón. Con el protector de pantalla activo el box sigue mandando imagen por HDMI.

### 7. Seguridad

- El `$HOME` de Termux es privado de la app; otras apps no lo leen sin root.
- El bot ya responde solo al dueño (`ownerOnly(ownerId)` en `src/telegram/bot.ts`).
- Usar una clave SSH exclusiva para la Kindle, en el home de Termux, con permisos `600` (`assertKeyUsable` ya lo verifica). Para las pruebas se copió la clave de la Mac a `~/.ssh/kindle`.
- `config.json` y `personal.ini` con `chmod 600`.
- `sshd` de Termux está hoy con contraseña de prueba: pasar a autenticación por clave.
- No guardar nada en `~/storage` (almacenamiento compartido).
- La depuración por red (`adb` en el puerto 5555) queda encendida porque se usa para administrar el box; es el punto más expuesto de la red local.

## Puntos del repo a tener en cuenta

1. **`src/` no necesita cambios.** No hay llamadas a APIs de macOS; las rutas salen de `homedir()` y `config.json`; los binarios se buscan en el `PATH`; la revisión diaria se calcula en UTC.
2. **Mensaje del chequeo de binarios** (`src/app/binaries.ts`): menciona `EnvironmentVariables.PATH in the LaunchAgent plist`. Conviene hacerlo neutral respecto del host.
3. **`known_hosts` de la Kindle:** `commonSshArgs` usa `BatchMode=yes`, así que el primer `scp` desde el box falla con "Host key verification failed" si la clave de host no está registrada. Hecho en el box para las pruebas (`ssh -p 2222 … echo ok`, respondiendo `yes`); la guía de instalación tiene que incluir este paso.
4. **`scp` desde Termux funciona sin `-O`:** se probaron los tres comandos del daemon (envío como `uploader.ts`, `test -e` como `existsOnKindle`, `rm -f --` como `removeFromKindle`) con los argumentos de `commonSshArgs`, contra la Kindle en el puerto 2222. No hace falta cambiar nada en `src/kindle/`.
5. **`sshKeyPath`** en `config.json` tiene que apuntar a una ruta de Termux (`/data/data/com.termux/files/home/...`; `~` se expande).
6. **Migración:** desinstalar el LaunchAgent de la Mac (`bookcarrierctl`) antes de arrancar el box. Dos instancias con el mismo token terminan en 409 y en un bucle de reinicios.

## Lo que hay que construir (fuera de `src/`)

Propuesta: una feature nueva, por ejemplo `docs/specs/07-termux-host/`, con el formato de las anteriores (`requirements`, `design`, `research`, `tasks`).

1. **Servicio runit** con `termux-services` (`$PREFIX/var/service/bookcarrier/`):
   - `run`: `exec node dist/index.js` desde la carpeta desplegada, con el `PATH` de Termux.
   - `finish`: recibe el código de salida en `$1`. Si es `0` (parada pedida), marcar el servicio como `down` para que no se relance. Si no, esperar unos segundos antes de relanzar, para no entrar en bucle con un 409. runit relanza siempre por defecto, sin mirar el código.
   - `log/run`: `svlogd` (logs en `$PREFIX/var/log/sv/bookcarrier/`).
2. **Script de Termux:Boot** (`~/.termux/boot/start.sh`): `termux-wake-lock`, `sshd` y arrancar `runsvdir` o el servicio. Hoy existe uno de prueba que lanza `~/probe.sh`; hay que reemplazarlo.
3. **Script de despliegue en la Mac:** `pnpm build && pnpm test`, `rsync` de `dist/`, `package.json` y `pnpm-lock.yaml` al box por SSH (puerto 8022), `pnpm install --prod` en el box y `sv restart bookcarrier`.
4. **Equivalente de `bookcarrierctl`** para el box (estado, logs, parar, arrancar), o dejar `sv` y `tail` documentados.
5. **Guía de instalación del host:**
   - Termux y Termux:Boot desde GitHub (la misma fuente: comparten firma). Play Protect marca Termux:Boot como insegura al instalar.
   - Abrir Termux:Boot una vez: Android no le manda el aviso de arranque a una app que nunca se abrió.
   - `pkg install nodejs-lts python clang make sqlite openssh termux-services`, `pip install fanficfare`, configuración del box (`sleep_timeout -1`).
   - Clave SSH de la Kindle en `~/.ssh/` con `chmod 600` y registro de la clave de host de la Kindle.

## Criterio de aceptación actualizado

**Instalación:** build y tests en la Mac; despliegue al box; `pnpm install --prod` en el box; servicio runit activo; arranque con Termux:Boot.

**Prueba de 48 h, sin intervención:**

- responde a un link manual por Telegram;
- entrega a la Kindle por `scp`;
- corre la revisión diaria a la hora UTC configurada;
- no hay reinicios del servicio salvo los provocados.

**Casos a forzar:**

- `adb reboot`: el servicio vuelve solo;
- dormir el box con el control y despertarlo: el daemon retoma y la revisión diaria se recupera;
- mandar un link con el monitor apagado;
- `sv down bookcarrier`: el proceso sale con 0 y no se relanza;
- token usado por otra instancia (409): sale con 1 y el `finish` espera antes de relanzar.

## Estado de la validación

| Ítem | Estado |
| --- | --- |
| Termux y Termux:Boot instalados | Hecho |
| Arranque automático tras reinicio | Hecho |
| 17 h con red en `Dreaming` | Hecho |
| RAM | Aprobada |
| Node 24.23.0, Python 3.14.10, FanFicFare 4.63.0 | Instalados |
| FanFicFare llega a AO3 desde el box | Hecho (AO3 respondió 429, caso ya manejado por el proyecto) |
| `scp`, `test -e` y `rm` del box a la Kindle | Hecho (sin `-O`) |
| Daemon completo bajo runit, 48 h | Pendiente: lo construye esta feature |
