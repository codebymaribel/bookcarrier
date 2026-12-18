# Bookcarrier

[🇬🇧 English](./README.md) · 🇪🇸 Español

Un pequeño demonio personal que lleva libros a tu Kindle desde el celular, a través de un bot privado de Telegram, listos para leer en KOReader.

Le mandás al bot ebooks y PDFs (EPUB, MOBI, PDF) como archivos y los copia a una carpeta de libros de la Kindle. También maneja fanfics de [Archive of Our Own](https://archiveofourown.org) (AO3): compartís un link de AO3 con el bot y, unos momentos después, el EPUB está en la Kindle.

## Detrás de escena

```
celular ──compartir link──▶ bot de Telegram ──▶ Bookcarrier ──FanFicFare──▶ EPUB ──scp──▶ Kindle

celular ──enviar archivo──▶ bot de Telegram ──▶ Bookcarrier ──getFile──▶ EPUB/MOBI/PDF ──scp──▶ Kindle
```

## Qué hace hoy

- Acepta un link a un work de AO3 compartido con el bot, incluso cuando el menú de compartir manda el título y la URL juntos (descarga el fic como EPUB con [FanFicFare](https://github.com/JimmXinu/FanFicFare), con el nombre `<id-del-work>-<título>.epub`, para que el nombre sea estable).
- Acepta un documento enviado al bot como archivo (por defecto EPUB, MOBI o PDF, de hasta 20 MB) y lo copia a su carpeta en la Kindle (`/mnt/us/documents/books/` por defecto, no la carpeta de los fics). Si ya hay un archivo con ese nombre, pregunta si lo reemplaza.
- Lo copia a la Kindle con `scp`.
- En un fic de AO3 **en curso**, el mensaje de entrega trae un botón **Follow**: guarda el fic con la cantidad de capítulos entregados, para que la revisión diaria (feature 6) sepa desde qué capítulo mirar. **Unfollow** lo deja de seguir, y un fic seguido que se completa se deja de seguir solo.
- **Revisa una vez por día si tus fics seguidos tienen capítulos nuevos** y te los manda solo, con un mensaje por fic actualizado (ver [Revisión diaria de actualizaciones](#revisión-diaria-de-actualizaciones)).
- Tiene los comandos `/list`, `/drop` y `/status` para ver los fics seguidos y la cola de reintentos, dejar de seguir un fic y revisar el estado del demonio (ver [Comandos del bot](#comandos-del-bot)).
- Te avisa en el chat si se entregó o qué falló exactamente.
- Si el fallo es transitorio (AO3 caído o limitando pedidos, el WiFi de la Kindle dormido), **guarda el pedido en una cola persistente y lo reintenta por su cuenta** durante hasta 30 minutos; si para entonces AO3 sigue limitando pedidos (`429`), guarda el pedido y lo vuelve a intentar cada 2 horas durante hasta 24 horas. Un fic que ya se descargó y solo le falta llegar a la Kindle nunca se abandona: pasados esos 30 minutos se reintenta cada 30 minutos hasta que se entregue (ver [Cola de reintentos](#cola-de-reintentos)). Un documento que mandás como archivo recibe el mismo trato: si la Kindle no responde, se guarda y se reintenta hasta que llegue.

- Corre 24/7 en el host que elijas: un LaunchAgent de macOS con panel de control e ítem en la barra de menú, o un TV box Android con Termux; arranca solo y vuelve si se cae (ver [Ejecutalo 24/7: elegí un host](#4-ejecutalo-247-elegí-un-host)).
- Solo le responde a **vos**: los mensajes de cualquier otra cuenta de Telegram se ignoran sin responder.

> Los mensajes del bot están en inglés. Cada contexto tiene los suyos en su `messages.ts` (`src/fanfic/`, `src/documents/`, `src/retry-queue/`, `src/kindle/`, `src/shared/`), por si querés traducirlos.

## Requisitos

| Qué | Notas |
|---|---|
| Un host donde correrlo | Cualquier sistema que cumpla el [contrato de hosts](./hosts/README.md): macOS ([guía](./hosts/macos/README.es.md)) o un TV box Android con Termux ([guía](./hosts/termux/README.es.md)). |
| Node 24.15+ | `nvm use` lee `.nvmrc` para desarrollo; cada host explica cómo conseguir Node 24 (macOS: el `node@24` de Homebrew; Termux: `nodejs-lts`). |
| [pnpm](https://pnpm.io) | |
| [FanFicFare](https://github.com/JimmXinu/FanFicFare) | `brew install fanficfare` en macOS, `pip install fanficfare` en Termux; tiene que estar en el `PATH` del host. |
| Un bot de Telegram | Crealo con [@BotFather](https://t.me/BotFather) y guardá su token. |
| Una Kindle con acceso SSH | Una Kindle con jailbreak que corra un servidor SSH, por ejemplo el de KOReader (escucha en el puerto **2222**). El host y la Kindle tienen que estar en la misma red. |
| Una llave SSH dedicada | Ya autorizada en la Kindle, con permisos `600` o `400`. |

## Instalación

```bash
nvm use
pnpm install
pnpm build
```

### 1. Averiguá tu ID de Telegram

El bot solo le responde al dueño, así que necesita tu ID numérico de Telegram (no tu @usuario). Una forma rápida es escribir unas pocas líneas con [grammY](https://grammy.dev) que respondan con `ctx.from.id`, o usar cualquier bot de tipo "cuál es mi ID".

### 2. Creá el archivo de configuración

La config real vive **fuera** del repositorio, en `~/.bookcarrier/config.json`. El repo solo trae `config.example.json`, con valores de relleno.

```bash
mkdir -p ~/.bookcarrier
cp config.example.json ~/.bookcarrier/config.json
chmod 600 ~/.bookcarrier/config.json
```

Después editalo:

| Campo | Obligatorio | Default | Significado |
|---|:---:|---|---|
| `telegramToken` | ✔ | | Token de @BotFather. **Nunca lo subas al repo.** |
| `ownerId` | ✔ | | Tu ID numérico de Telegram. |
| `kindleUser` | ✔ | | Usuario SSH de la Kindle (normalmente `root`). |
| `kindleHost` | ✔ | | Solo IP o hostname, **sin** el usuario. |
| `sshKeyPath` | ✔ | | Ruta a la llave privada. Un `~` inicial se expande. |
| `kindlePort` | | `2222` | Puerto SSH de la Kindle (`22` si usás el sshd de USBNetwork). |
| `remotePath` | | `/mnt/us/documents/books/` | Carpeta destino de los fics en la Kindle. **Tiene que existir ya**: `scp` no crea carpetas. |
| `documentFolders` | | `{ "epub": "/mnt/us/documents/books/", "mobi": "/mnt/us/documents/books/", "pdf": "/mnt/us/documents/books/" }` | Qué formatos de documento se aceptan y adónde va cada uno. Las claves son extensiones en minúscula sin el punto (`pdf`, no `PDF` ni `.pdf`); los valores, carpetas absolutas en la Kindle (si falta la `/` final, se agrega). Si está presente, **reemplaza** al default entero (no se combina con él): para dejar de aceptar un formato, sacalo. Cada carpeta tiene que existir ya. Se puede agregar un formato que KOReader no abre (por ejemplo `azw3`), pero no se va a poder leer ahí. |
| `downloadTimeoutMs` | | `600000` | Tiempo máximo de una descarga (10 min). |
| `uploadTimeoutMs` | | `120000` | Tiempo máximo de la copia (2 min). |
| `sshConnectTimeoutSec` | | `10` | `ConnectTimeout` de SSH. |
| `queuePath` | | `~/.bookcarrier/queue.json` | Archivo de estado de la cola de reintentos. Un `~` inicial se expande. |
| `followsPath` | | `~/.bookcarrier/follows.json` | Archivo de estado de los fics seguidos (guarda también los últimos 10 fics entregados que ofrecieron Follow). Un `~` inicial se expande. |
| `spoolDir` | | `~/.bookcarrier/spool` | Dónde esperan su entrega los EPUB descargados. Nunca la carpeta temporal del sistema. El `~` se expande. |
| `giveUpAfterMs` | | `1800000` | Se abandona un pedido en cola este tiempo después de haberse encolado por primera vez (30 min). |
| `retryBackoffMinutes` | | `[1, 2, 4, 8, 15]` | Espera antes de cada reintento, en minutos. Una lista no vacía de enteros positivos. |
| `deferredRetryMs` | | `7200000` | Cuando AO3 sigue respondiendo `429` pasado `giveUpAfterMs`, el pedido se guarda y se reintenta con esta frecuencia (2 h). Ver [Cola de reintentos](#cola-de-reintentos). |
| `deferredGiveUpAfterMs` | | `86400000` | Un pedido diferido por el límite de AO3 se abandona cuando su próximo reintento caería más allá de este tiempo desde que se encoló por primera vez (24 h). |
| `kindleRetryMs` | | `1800000` | Un fic ya descargado que no llega a la Kindle se reintenta con esta frecuencia (30 min) cuando se agota la escalera de esperas, sin límite, hasta que se entregue. Un entero positivo. Ver [Cuando la Kindle no responde](#cuando-la-kindle-no-responde). |
| `dailyCheckTime` | | `"12:00"` | Hora de la revisión diaria de actualizaciones, `"HH:MM"` (24 h), en **UTC**, no en la hora local del host. El valor por defecto `"12:00"` UTC son las 09:00 en Argentina (UTC−3); para otra zona, sumá o restá su diferencia. Un valor inválido (por ejemplo `"9:00"` o `"24:00"`) **no** frena el demonio, a diferencia de los otros campos: deja un aviso en el log y desactiva solo la revisión diaria hasta que lo arregles y reinicies. Ver [Revisión diaria de actualizaciones](#revisión-diaria-de-actualizaciones). |
| `dailyCheckPauseMs` | | `60000` | Pausa entre dos fics revisados en una misma corrida (1 min), para no golpear AO3 de golpe. Un entero no negativo. |
| `dailyCheckStatePath` | | `~/.bookcarrier/daily-check.json` | Archivo de estado de la revisión diaria (cuándo empezó la última, fics que faltan revisar, fics en los que la cola se rindió). Un `~` inicial se expande. |

Si falta un campo obligatorio o tiene un tipo equivocado, el demonio no arranca y el log dice cuál es el campo con problemas.

### 3. Ejecutalo

```bash
pnpm start        # node dist/index.js
```

Volvé a correr `pnpm build` después de cambiar el código. Se detiene con `Ctrl+C` (una salida limpia). Solo puede haber **una** instancia escuchando un mismo bot a la vez; una segunda recibe de Telegram un `409 Conflict`.

Al arrancar, el demonio verifica que `fanficfare`, `scp` y `ssh` se encuentren en el `PATH`. Si falta alguno, registra un error que lo nombra (junto con el `PATH` en el que buscó), pero arranca igual.

Para dejarlo corriendo en segundo plano, usá un host (sección siguiente) en lugar de `pnpm start`.

### 4. Ejecutalo 24/7: elegí un host

`pnpm start` alcanza para probarlo, pero se detiene al cerrar la terminal. Para dejarlo corriendo, y que vuelva a arrancar después de un reinicio o de una caída, corrélo en un **host**: una configuración que arranca, supervisa y registra el demonio en tu sistema. El demonio no depende de ninguno; [`hosts/README.md`](./hosts/README.md) es el contrato que tiene que cumplir un host y lista los disponibles:

- [macOS](./hosts/macos/README.es.md): un LaunchAgent, más el panel de control `bookcarrierctl` y un ítem en la barra de menú (SwiftBar).
- [Termux](./hosts/termux/README.es.md): un TV box Android (probado en una Mi Box S), supervisado por runit, arrancado al iniciar por Termux:Boot y desplegado desde tu máquina de desarrollo con `hosts/termux/bin/box`.

Solo puede haber **una** instancia escuchando un bot a la vez: frená el host viejo antes de arrancar uno nuevo.

## Cómo se usa

Compartí (o pegá) un link a un work de AO3 con el bot, o mandale un documento como archivo. Responde enseguida y otra vez cuando termina.

| Vos mandás | El bot responde |
|---|---|
| Un link a un work (también `…/works/123/chapters/456`, `…/collections/x/works/123`) | `Got it, downloading…` y después `Delivered “Título” to your Kindle.` |
| Texto sin ningún link de AO3 | No reconoce un link válido de AO3. |
| Un link a una serie, a un usuario, a una colección… | Ese tipo de link todavía no está soportado. |
| Un link, pero AO3 está caído, limita pedidos (429/403) o no responde a tiempo | No lo pudo descargar por ahora y lo va a seguir reintentando durante hasta 30 minutos. |
| Un link a un work que no existe | La causa; **no** se reintenta. |
| Un link, pero la Kindle está apagada o dormida | `I downloaded “Título” but couldn't send it to your Kindle (…). I'll keep it and retry until the Kindle is awake and on the Wi-Fi.` |
| (más tarde) un pedido en cola llega a destino | `Delivered “Título” to your Kindle.` |
| (más tarde) pasan 30 minutos sin éxito (la descarga no se completó) | Que lo abandonó, con el último error. Volvé a compartir el link para intentarlo otra vez. |
| (más tarde) pasan 30 minutos y la Kindle sigue sin responder (fic ya descargado) | Una sola vez: `I still can't reach your Kindle, so “Título” hasn't been sent yet. Please check that it's on, awake and on the Wi-Fi. I'll try again in about 30 minutes and keep trying until it gets there.` Los intentos fallidos siguientes son silenciosos. |
| (más tarde) pasan 30 minutos y AO3 sigue respondiendo `429` | Que FanFicFare tiene problemas con AO3; guardó el pedido y lo va a volver a intentar en unas 2 horas, durante hasta 24 horas. |
| Un link mientras hay un pedido esperando por el `429` de AO3 | Lo guarda sin descargarlo (no toca AO3) y te dice cuándo lo va a intentar. |
| (más tarde) pasan 24 horas y AO3 sigue respondiendo `429` | Que lo abandonó porque AO3 siguió limitando a FanFicFare, con el último error. |
| Un link, pero la llave SSH o `scp` están mal configurados | Un error de configuración que nombra el problema (llave ausente, permisos abiertos, `scp` no encontrado). |

Si un mensaje trae varios links de AO3, solo se usa el primero.

Seguir un fic (solo fics de AO3 **en curso**; los documentos nunca se siguen):

| Pasa esto | El bot responde |
|---|---|
| Se entrega un fic en curso | `Delivered “Título” to your Kindle.` con un botón **Follow**. |
| → tocás **Follow** | `Following “Título” — 12 chapters delivered.` y el botón pasa a **Unfollow**. |
| → tocás **Unfollow** | `OK, I'm no longer following “Título”.` y el botón desaparece. |
| Volvés a mandar el link de un fic seguido | `Delivered “Título” to your Kindle. I updated your follow: now 14 chapters.` con el botón **Unfollow**: se actualizan solos la cantidad de capítulos y el estado guardados. |
| Se entrega un fic que ya está completo | `Delivered “Título” to your Kindle.` **sin** botón: los fics completos no se siguen. |
| Volvés a mandar un fic seguido y ya está completo | `Delivered “Título” to your Kindle. It's complete now, so I'm no longer following it.` Se deja de seguir solo, sin botón. |
| → tocás un **Follow** viejo, después de que se entregaron 10 fics más (o si el fic no figura) | `I don't have that fic any more. Send me its link again to follow it.` No se guarda nada. |
| FanFicFare no deja metadatos de capítulos utilizables | El fic se entrega igual, **sin** botón **Follow**, y queda un aviso en el log. |
| El archivo de fics seguidos está ilegible al arrancar | `The file with your followed fics was unreadable, so I started with none followed. The old file was kept as <ruta> so it can be inspected.` (el archivo viejo queda como `follows.json.corrupt-<timestamp>`). |

El botón **Follow** de un fic sigue andando para los últimos 10 fics entregados, incluso después de reiniciar el demonio. Los fics seguidos no cuentan para ese límite. Un pedido diferido por el límite de AO3 también ofrece **Follow** cuando por fin se entrega.

Para un documento (EPUB, MOBI, PDF, como archivo; el texto que lo acompaña se ignora):

| Vos mandás | El bot responde |
|---|---|
| `Libro.epub`, que todavía no está en la Kindle | `Got it, checking your Kindle…` y después `Delivered “Libro.epub” to your Kindle.` |
| Un archivo en un formato no aceptado (`.azw3`, `.jpg`, un GIF…) | `I can't send that kind of file. Send me one of: EPUB, MOBI, PDF.` (la lista sale de `documentFolders`) |
| Un archivo de más de 20 MB | `That file is 25 MB; I can only fetch files up to 20 MB from Telegram.` No se descarga nada. |
| `Libro.epub`, que ya está en la Kindle | `“Libro.epub” is already on your Kindle. Replace it?` con dos botones, **Replace** y **Cancel**. |
| → tocás **Replace** | Se descarga el archivo y se sobrescribe, y después `Delivered “Libro.epub” to your Kindle.` |
| → tocás **Cancel** | `OK, I left “Libro.epub” as it was. Nothing was sent.` |
| → tocás un botón después de 10 minutos, o después de reiniciar el demonio | `That request is no longer pending. Send me the file again.` |
| Un archivo, pero la Kindle está apagada o dormida (no responde) | `I couldn't reach your Kindle to send “Libro.epub” (…). I'll keep it and retry until the Kindle is awake and on the Wi-Fi.` El archivo se guarda en el spool y se encola (ver [Cuando la Kindle no responde](#cuando-la-kindle-no-responde)). |
| (más tarde) un archivo en cola llega a la Kindle | `Delivered “Libro.epub” to your Kindle.` Si ahora hay un archivo con ese nombre en la Kindle, se hace la pregunta con **Replace** y **Keep** (ver [Cuando la Kindle no responde](#cuando-la-kindle-no-responde)). |
| Un archivo, y la Kindle falla por una causa permanente (p. ej. falta la llave SSH) | El mensaje de configuración, como antes. No se encola nada. |
| Un archivo, pero falla la descarga desde Telegram | `I couldn't get that file from Telegram: …` |
| Un archivo, pero la llave SSH o `ssh`/`scp` están mal configurados | Un error de configuración que nombra el problema. |

El nombre en la Kindle es el del archivo, con los caracteres que la partición FAT32 de la Kindle rechaza (`\ / : * ? " < > |`) cambiados por `_`: `Dune: Messiah.epub` llega como `Dune_ Messiah.epub`. Los acentos se conservan (`Corazón.pdf`). La extensión se compara sin importar mayúsculas (`Report.PDF` se acepta).

## Comandos del bot

Tres comandos te dejan ver y manejar lo que hace el bot sin abrir la máquina donde corre. El texto que sigue al comando se ignora (`/list@tu_bot` también anda); cualquier otro texto, incluso un comando desconocido, se trata como antes. No hacen ningún pedido a AO3 ni tocan la Kindle.

| Comando | Qué hace |
|---|---|
| `/list` | Dos secciones: **Following (N)**, tus fics seguidos con autor y capítulos entregados (el más viejo primero), y **Retry queue (N)**, los pedidos en cola con su etapa (esperando descarga / esperando envío a la Kindle) y cuándo toca el próximo intento. Una sección vacía lo dice. Una lista larga llega en varios mensajes. |
| `/drop` | Un botón por cada fic seguido. Tocá uno para dejar de seguirlo: `OK, I'm no longer following “Título”.` Su botón desaparece y los otros se quedan, así que podés soltar varios desde el mismo mensaje. No hay paso de confirmación. |
| `/status` | Un resumen corto: cuántos fics seguís, la cola de reintentos por etapa (`Retry queue: 1 to download · 2 to send`), si el diferimiento por el límite de AO3 está activo y hasta cuándo, y la última y la próxima revisión diaria (o que una está corriendo o en pausa, con los fics que faltan). |

- `/drop` solo deja de seguir. **Nunca toca la cola de reintentos**: una actualización de ese fic que ya esté esperando ahí se entrega igual.
- Toda hora que muestran estos comandos está en la **hora local de la máquina donde corre el demonio** (por ejemplo `today 09:00`), no en UTC como `dailyCheckTime`. En el host Termux, comprobalo una vez con `/status` (ver la guía de Termux).
- El menú de comandos (la lista que aparece al escribir `/`) se registra **solo en tu chat** con el bot, cada vez que arranca el demonio. Si ese registro falla, queda un aviso en el log y los comandos siguen andando si los escribís.
- **¿Soltaste un fic por error?** Volvé a mandar su link y tocá **Follow**.

## Revisión diaria de actualizaciones

Una vez por día el bot mira cada fic que seguís y, si alguno tiene capítulos nuevos, lo descarga y lo manda a la Kindle, sin que hagas nada.

- **Cuándo:** todos los días a la hora `dailyCheckTime`, en **UTC** (por defecto `"12:00"`, que son las 09:00 en Argentina). Como máximo una revisión por día UTC.
- **Recuperación:** si el host estaba dormido o el demonio apagado a esa hora, la revisión arranca apenas el host despierta o el demonio arranca (unos 15 minutos después de despertar, como mucho), una sola vez. Sin archivo de estado y con la hora ya pasada hoy, corre en el acto.
- **Cómo:** a cada fic seguido se le piden solo los metadatos (sin capítulos, sin archivo), uno tras otro con `dailyCheckPauseMs` de pausa. El EPUB se descarga solo cuando AO3 muestra más capítulos de los que tenés. Ver [docs/fanficfare.md](docs/fanficfare.md).

| Lo que encuentra la revisión | Qué pasa |
|---|---|
| Más capítulos | El fic se descarga y se entrega como cualquier otro, y recibís un mensaje con un botón **Unfollow**: `I sent you a new chapter of “Título”!!` o `I sent you 2 new chapters of “Título”!!`. |
| Menos capítulos (raro) | Se entrega la versión actual y después se borra el archivo viejo de la Kindle. Recibís el mensaje normal `Delivered “Título” to your Kindle. I updated your follow: now 10 chapters.` |
| El fic está completo, sin capítulos nuevos | Se deja de seguir: `“Título” is complete, so I'm no longer following it.` |
| El fic está completo y tiene capítulos nuevos | Primero se entregan los capítulos; después un solo mensaje dice que se entregó, que está completo y que ya no se sigue. |
| El fic se borró de AO3 | Se deja de seguir: `“Título” is no longer on AO3, so I'm no longer following it. The copy on your Kindle stays.` También se saca su pedido de la cola de reintentos. El archivo de la Kindle **se queda**. |
| Nada cambió | Silencio. No recibís ningún mensaje. |
| El fic ya está en la cola de reintentos | Si su EPUB todavía no se descargó, ese día se saltea (sin pedido a AO3) y lo vuelve a mirar la próxima revisión diaria. Si el EPUB ya está descargado y espera a la Kindle, la revisión consulta AO3: con **más** capítulos que la copia que espera, descarga la versión nueva y **reemplaza** la de la cola (se borra el archivo viejo del spool y el rango de capítulos cubre todo lo que aún no se entregó); con los mismos o menos, se saltea. |
| AO3 limita pedidos (`429`) o falla la red | La revisión se corta, no se te avisa nada y los fics que faltaban se reintentan cada 2 horas (`deferredRetryMs`) hasta terminar. Mientras algún pedido de la cola esté diferido, la revisión espera y reintenta más tarde. |
| Un fic falla con otro error de AO3 (403, 5xx, una página de login) | Ese fic se saltea con un aviso en el log; se vuelve a pedir al día siguiente. |
| La Kindle está apagada | La entrega entra en la cola de reintentos como siempre y la revisión sigue con el siguiente fic. |

Si la cola de reintentos se rinde con una descarga que empezó la revisión (o falla de forma permanente en el primer intento), el bot recuerda esa cantidad de capítulos en `daily-check.json` y no reintenta ese fic hasta que AO3 muestre **más** capítulos que esos, o hasta que mandes su link vos. Un link que mandaste a mano y en el que la cola se rindió no se recuerda: la próxima revisión lo trata normalmente.

## Cola de reintentos

Cada fallo se clasifica como **transitorio** o **permanente**:

- **Transitorio** — fallo de red, `429`/`403` de AO3, un timeout, la Kindle que no responde. Reintentar puede resolverlo, así que el pedido entra en la cola.
- **Permanente** — el work no existe, no se puede lanzar `fanficfare` o `scp`, la llave SSH falta o tiene permisos abiertos. Reintentar no lo va a resolver, así que el bot lo informa en el momento y no se encola nada.

Un pedido en cola recuerda su **etapa**. Si falló la descarga, el reintento vuelve a descargar; si solo falló la copia a la Kindle, el EPUB ya está en el spool y el reintento solo corre `scp`: no se vuelve a pedir nada a AO3.

- **Backoff:** los reintentos se hacen con 1, 2, 4, 8 y 15 minutos de separación (acumulado: 1, 3, 7, 15, 30).
- **Abandono:** 30 minutos después de encolarse por primera vez, un pedido que no llegó a descargarse se abandona — salvo cuando AO3 sigue limitando pedidos (`429`), ver [más abajo](#cuando-ao3-sigue-limitando-pedidos-429). Un fic ya descargado nunca se abandona, ver [Cuando la Kindle no responde](#cuando-la-kindle-no-responde).
- **Avisos:** un mensaje al encolarse, uno al entregarse (con el título) y uno al abandonarse (con el último error). Los intentos fallidos intermedios no generan avisos.
- **Persistencia:** la cola vive en `~/.bookcarrier/queue.json` (escrita de forma atómica) y los EPUB en `~/.bookcarrier/spool/`. Después de un reinicio, el demonio restaura la cola, reprograma los reintentos y borra del spool los archivos que ningún pedido en cola referencia. Si el archivo de la cola no se puede leer, se conserva aparte como `queue.json.corrupt-<timestamp>`, el demonio arranca con la cola vacía y te avisa.
- **Sin trabajo en reposo:** con la cola vacía no hay ningún timer; si no, un único timer apunta al próximo reintento pendiente.

La ventana y la escalera de esperas se configuran (`giveUpAfterMs`, `retryBackoffMinutes`).

### Cuando AO3 sigue limitando pedidos (`429`)

AO3 puede responder `429 Too Many Requests` durante horas. Un pedido cuya ventana de 30 minutos se agota mientras el último error sigue siendo un `429` **no** se abandona:

- Queda **diferido** (en el archivo de la cola, así que sobrevive a un reinicio) y se reintenta **cada 2 horas**.
- Recibís un mensaje diciendo que FanFicFare tiene problemas con AO3 y cuándo lo va a volver a intentar. Los reintentos diferidos fallidos son silenciosos; una entrega se avisa como siempre.
- Se abandona (y te avisa, con el último error) cuando su próximo reintento caería más de **24 horas** después de haberse encolado por primera vez.
- Mientras haya algún pedido diferido, se considera que AO3 está **en enfriamiento**: un link nuevo no se descarga, se guarda como diferido y se intenta junto con el pedido diferido más próximo. Así no se alarga el límite. Del mismo modo, si un reintento diferido recibe otro `429`, los demás pedidos diferidos que vencían en ese momento esperan otras 2 horas sin tocar AO3.
- Solo se difieren los fallos por límite de pedidos. Cualquier otro fallo de descarga (`403`/`5xx` de AO3, un timeout) se sigue abandonando a los 30 minutos. Un pedido diferido que se descarga deja de estar diferido: si después no llega a la Kindle, espera a la Kindle como cualquier fic descargado (cada 30 minutos, un solo aviso, sin límite), y ya no mantiene a AO3 en enfriamiento.

Los dos límites se configuran (`deferredRetryMs`, `deferredGiveUpAfterMs`).

### Cuando la Kindle no responde

Cuando un fic ya se descargó (su EPUB está en el spool) y solo la Kindle no responde, el pedido **nunca se abandona**:

- Recorre la escalera normal (1, 2, 4, 8 y 15 minutos; acumulado 30) y después se reintenta **cada 30 minutos** (`kindleRetryMs`), sin límite, hasta que se entregue. Solo corre `scp`: no se vuelve a pedir nada a AO3.
- Cuando entra en la frecuencia de 30 minutos recibís **un** mensaje: `I still can't reach your Kindle, so “Título” hasn't been sent yet. Please check that it's on, awake and on the Wi-Fi. I'll try again in about 30 minutes and keep trying until it gets there.` Los intentos fallidos siguientes son silenciosos; la entrega se avisa como siempre.
- `/drop` solo deja de seguir y no toca la cola, así que no hay forma manual de sacar un pedido que está esperando; sale de la cola cuando se entrega.
- Si la copia guardada de un pedido en espera desapareció del spool (la borraste a mano, limpieza de disco), el pedido se descarta y recibís un solo mensaje: `I lost the saved copy of “<nombre>”, so I can't send it to your Kindle. Share the link again (or send the file again) to retry.`
- Si el fic que espera es uno que seguís y la revisión diaria lo encuentra **más largo** en AO3, la versión nueva reemplaza a la que espera (un solo pedido, un solo mensaje de entrega con todos los capítulos nuevos). Si ese pedido ya estaba esperando a la Kindle, el nuevo espera igual, sin un segundo aviso. Si la descarga de la versión nueva falla, la copia vieja sigue esperando.

Los **documentos** (EPUB, MOBI o PDF mandados como archivo) siguen las mismas reglas. Cuando la Kindle no responde, en la verificación de existencia o en la copia, el archivo se descarga de Telegram al spool, se encola con su carpeta y su nombre, y recibís `I couldn't reach your Kindle to send “Libro.epub” (…). I'll keep it and retry until the Kindle is awake and on the Wi-Fi.` Después se reintenta con el mismo calendario y el mismo aviso único, y llega `Delivered “Libro.epub” to your Kindle.` cuando se entrega; luego se borra la copia del spool. Antes de copiar, el reintento revisa si en la carpeta de la Kindle ya hay un archivo con ese nombre: si lo hay, **nunca se sobrescribe sin preguntarte**: el bot te manda la pregunta una sola vez, con los botones **Replace** y **Keep**, y el documento espera en la cola (sin más reintentos; `/list` lo muestra como esperando tu respuesta) hasta que contestes, incluso si el demonio se reinicia. La pregunta compara las dos copias: si ambas son EPUB de FanFicFare de AO3, da los capítulos de cada una (`“Fic.epub” is already on your Kindle. Queued copy: 14 chapters. On the Kindle: 12 chapters. Replace it?`); si no, da el tamaño y la fecha de cada una (`… Queued copy: 1.2 MB, received 15 Dec. On the Kindle: 1.1 MB, 10 Dec. Replace it?`). Para leer la copia de la Kindle el bot la copia de vuelta por SSH; si eso falla, vuelve al tamaño y la fecha, y si tampoco se puede, pregunta sin comparar: `“Libro.epub” is already on your Kindle. Replace it?`. **Replace** la copia encima y la saca de la cola (`Delivered “Libro.epub” to your Kindle.`); **Keep** descarta la copia en cola (`OK, I kept “Libro.epub” as it is on your Kindle and dropped the queued copy.`). Si contestás cuando el pedido ya no está, recibís `That request is no longer pending. Send me the file again.` Si la Kindle no responde justo después de tocar **Replace**, el documento se encola con esa respuesta recordada y se copia encima sin volver a preguntar. Un error permanente (como una llave SSH que falta) se informa igual y no se encola nada. `/list` y `/status` muestran un documento en cola por el nombre del archivo.

## Cómo funciona

1. `ownerOnly` descarta todo update que no sea del dueño, sin responder.
2. `extractWorkLink` encuentra la URL de AO3 dentro del texto (verificando el hostname exacto) y reconstruye la URL canónica `https://archiveofourown.org/works/<id>`.
3. `downloadEpub` ejecuta `fanficfare` como subproceso en una carpeta vacía del spool y toma el único `.epub` que deja ahí. El propio FanFicFare nombra y sanitiza el archivo.
4. `uploadToKindle` revisa primero la llave SSH (con el mismo criterio que usa SSH) y después ejecuta `scp`.
5. Junto con el EPUB, `fanficfare` escribe `<nombre>.epub.json` (`--json-meta-file`). `parseFicMeta` lee de ahí la cantidad de capítulos publicados (`numChapters`) y el estado (`Completed` / `In-Progress`); no hace ningún pedido extra a AO3. Si el JSON falta o no sirve, el fic se entrega igual pero sin botón **Follow**. Con el fic entregado, `follows.onDelivered` decide si ofrece **Follow**, actualiza un fic seguido o lo deja de seguir (`follows.json`). Un pedido diferido por el límite de AO3 lee estos metadatos cuando por fin se descarga, así que ofrece **Follow** cuando se entrega.
6. El bot responde. Si salió bien, el EPUB se borra del spool; ante un fallo transitorio el pedido entra en la cola de reintentos; ante uno permanente se informa el error y se borra el EPUB.
7. Una vez por día (y como recuperación tras dormir o estar apagado) `daily-check` le pide a `fetchFicMeta` solo los metadatos de cada fic seguido (`fanficfare -m -j -z --no-output`), con `dailyCheckPauseMs` de pausa entre fics. Un fic cuyo `numChapters` creció pasa por el mismo pipeline y la misma cola de reintentos que un link que mandás (y, si el fic tiene menos capítulos, `removeFromKindle` borra el archivo viejo cuando se entregó el nuevo). Un `429` o un error de red corta la revisión y el resto se reintenta cada `deferredRetryMs`. La decisión "¿toca revisar?" se toma contra el reloj UTC, así que dormir no importa, y el estado vive en `daily-check.json`.

Para un documento:

1. `ownerOnly` también descarta los documentos y los toques de botón que no son del dueño.
2. `validateDocument` acepta el archivo solo si su extensión es una clave de `documentFolders` y Telegram declara que pesa como mucho 20 MB, y `sanitizeFileName` arma el nombre que va a tener en la Kindle.
3. `existsOnKindle` ejecuta `ssh … test -e '<carpeta><nombre>'`, con la ruta entre comillas simples para que el shell de la Kindle nunca interprete ningún carácter del nombre. Salida `0` significa que existe, `1` que no; cualquier otra cosa significa que la Kindle no responde, y no se descarga nada.
4. Si existe, el bot pregunta con los botones **Replace** / **Cancel** y vuelve enseguida. Solo se guardan el `file_id` de Telegram, el nombre y la carpeta, en memoria, durante 10 minutos.
5. Para entregarlo, el archivo se descarga de Telegram (`getFile` + `fetch`) en una carpeta temporal propia (nunca el spool), se envía con `uploadToKindle` a su carpeta y la carpeta temporal se borra pase lo que pase. Si la Kindle no responde, el archivo pasa al spool y a la cola de reintentos (ver [Cuando la Kindle no responde](#cuando-la-kindle-no-responde)). El token del bot nunca aparece en el log ni en un mensaje.

Algunas decisiones deliberadas:

- **Los subprocesos usan `spawn`, nunca `exec`**, y todo es asíncrono: nada bloquea el event loop.
- **Los problemas de configuración y los fallos de entrega se distinguen sin mirar el código de salida de `scp`**: una llave mala se detecta *antes* de lanzar `scp`, un binario ausente por el evento `error`, y cualquier otro fallo es un fallo de entrega.
- **Los mensajes se procesan de a uno**, en orden de llegada (el long polling de grammY). Un segundo link se confirma cuando termina el primero. Los pedidos nuevos y los reintentos comparten la misma fila, así que AO3 y la Kindle nunca ven más de una operación a la vez.
- Los mensajes de error muestran solo la última línea útil del stderr de un subproceso, nunca un stack trace. El detalle completo va al log.

## Estructura del proyecto

```
src/              una carpeta por contexto (bounded context); cada una expone un index.ts, lo único
                  que importan los demás contextos; los tests unitarios van junto al módulo (*.test.ts)
  index.ts        punto de entrada: carga la config, verifica binarios e inicia el long polling
  app/            raíz de composición
    daemon.ts       arranque: restaura la cola, reconcilia el spool, arma el timer de reintentos
    binaries.ts     verificación de arranque de que fanficfare, scp y ssh estén en el PATH
  telegram/       interfaz de Telegram
    bot.ts          filtro de dueño, /list /drop /status, handlers de texto y documentos, y los botones Replace/Cancel, Follow/Unfollow y de /drop
  fanfic/         fics compartidos como links de AO3
    pipeline.ts     el flujo de pedidos y reintentos (orquestación), de a una operación por vez
    ao3-link.ts     encuentra y valida el link a un work de AO3 en un mensaje
    downloader.ts   wrapper del subproceso de FanFicFare
    fic-meta.ts     lee del archivo de metadatos de FanFicFare la cantidad de capítulos y el estado de un fic
    failure.ts      clasificación de fallos en transitorios y permanentes, detección del límite de AO3 (429)
    meta-check.ts   corrida de FanFicFare solo de metadatos para la revisión diaria (sin capítulos ni archivo)
    messages.ts     todos los textos sobre fics, y su mapeo error → mensaje
  follows/        fics seguidos
    follows.ts      Follow, Unfollow, los últimos 10 fics entregados y el estado de follows.json
    messages.ts     todos los textos sobre seguir fics, y el aviso de archivo de seguidos corrupto
  daily-check/    revisión diaria de actualizaciones de los fics seguidos
    schedule.ts     "¿toca revisar?" contra el reloj UTC, con recuperación
    state.ts        el archivo persistido daily-check.json (último inicio, fics pendientes, registros de rendición)
    daily-check.ts  la revisión en sí: mira solo los metadatos de cada fic, de a uno
    messages.ts     los textos de los "dejar de seguir" automáticos (completo, borrado)
  commands/       los comandos /list, /drop y /status del dueño: respuestas en texto plano y botones de /drop abstractos
    commands.ts     list, drop y status, de solo lectura sobre los follows, la cola de reintentos y la revisión diaria
    format.ts       horarios en la hora local del host, partir mensajes bajo el límite de Telegram
    messages.ts     los textos de los tres comandos y del menú de comandos
  documents/      documentos enviados al bot como archivo
    flow.ts         el flujo de documentos (orquestación), incluida la pregunta Replace/Cancel
    document.ts     validación de documentos y sanitización del nombre de archivo
    telegram-file.ts descarga un archivo enviado al bot (getFile + fetch) sin filtrar el token
    pending.ts      preguntas Replace/Cancel pendientes, en memoria, con vencimiento a los 10 minutos
    messages.ts     todos los textos sobre documentos, y su mapeo error → mensaje
  retry-queue/    cola de reintentos
    queue.ts        política de backoff, ventana de reintentos y diferido por el límite de AO3
    state.ts        el archivo persistido de la cola (escrituras atómicas, respaldo si está corrupto)
    spool.ts        un directorio por pedido en cola, con su EPUB
    scheduler.ts    el timer único que despierta para el próximo pedido pendiente
    messages.ts     el aviso de archivo de cola corrupto
  kindle/         entrega a la Kindle
    uploader.ts     wrapper del subproceso de scp
    ssh.ts          opciones SSH y chequeo de la llave compartidos por scp y ssh; chequeo de existencia en la Kindle; removeFromKindle (borra un archivo reemplazado)
    messages.ts     el texto de problema de configuración de la Kindle
  shared/         config.ts (carga y valida ~/.bookcarrier/config.json), logger.ts,
                  json-file.ts (lectura/escritura atómica de un JSON con versión, compartida por la cola y los fics seguidos),
                  subprocess.ts (utilidades de los wrappers de subprocesos), messages.ts (texto genérico)
docs/specs/       las especificaciones (ver abajo)
hosts/            lo propio de cada sistema que corre el demonio; README.md es el contrato de hosts
  macos/          plist del LaunchAgent, bookcarrierctl, plugin de SwiftBar y sus tests
  termux/         servicio de runit, script de Termux:Boot, bookcarrierctl y box (despliegue), y sus tests
```

## Desarrollo

```bash
pnpm test          # corre los tests una vez
pnpm test:watch    # modo watch
pnpm typecheck     # tsc --noEmit
pnpm build         # compila src/ a dist/
```

Los tests nunca llaman a AO3 ni a la Kindle: los subprocesos y la API de Telegram se reemplazan por falsos.

## Especificaciones

El proyecto se construye primero con especificaciones. Cada feature tiene su carpeta en [`docs/specs/`](./docs/specs) con `requirements.md` (requisitos en EARS), `research.md`, `design.md` y `tasks.md`; las reglas comunes a todas las features están en [`_principles.md`](./docs/specs/_principles.md). Las specs son la fuente de verdad (están escritas en inglés).

## Roadmap

| #   | Feature                                                       | Estado          |
| --- | ------------------------------------------------------------- | --------------- |
| 1   | Enviar un fic de AO3 desde un link                            | ✅ Hecha        |
| 2   | Cola de reintentos + arranque al iniciar sesión con launchd (+ diferimiento ante el `429` de AO3) | ✅ Hecha        |
| 3   | Enviar un documento como archivo (EPUB, MOBI, PDF)            | ✅ Hecha        |
| 4   | Panel de control: `bookcarrierctl` + barra de menú (SwiftBar) | ✅ Hecha        |
| 5   | Botón “Follow” y seguimiento de capítulos                     | ✅ Hecha        |
| 6   | Revisión diaria de capítulos nuevos                           | ✅ Hecha        |
| 7   | Comandos `/list`, `/drop`, `/status`                          | ✅ Hecha        |
| 8   | Correr en cualquier host; host Termux para un TV box Android  | ✅ Hecha        |

## Limitaciones conocidas

- Un pedido que no llegó a descargarse deja de reintentarse 30 minutos después del primer fallo y se abandona; hay que volver a compartir el link (un toque desde el celular). La ventana se configura (`giveUpAfterMs`). Solo el límite `429` de AO3 tiene el diferimiento más largo, de 24 horas.
- Un fic ya descargado que no llega a la Kindle nunca se abandona: se reintenta cada 30 minutos (`kindleRetryMs`) sin límite, y no hay forma manual de sacarlo de la cola (`/drop` no la toca); sale solo cuando se entrega.
- Un pedido que todavía está en su primer intento cuando el demonio se detiene se pierde; solo los pedidos que ya están en la cola sobreviven a un reinicio.
- Los títulos con acentos los pierden en el nombre del archivo y en el mensaje de confirmación (`Corazón` → `Coraz_n`), porque FanFicFare sanitiza los nombres de archivo.
- Solo se soportan works individuales de AO3 (no series ni colecciones).
- Los documentos enviados como archivo tienen un límite de 20 MB (el límite de descarga de la Bot API) y, igual que los fics, esperan en la cola (sin límite) cuando la Kindle no responde. Si un documento en cola encuentra un archivo del mismo nombre en la Kindle, el bot pregunta Replace / Keep y lo mantiene en la cola hasta que contestes.
- Un documento se valida solo por su extensión; no se revisa su contenido.
- El demonio no escribe archivos de log: el host captura su salida, y el proyecto no la rota. En macOS el único archivo de log nunca se rota; en Termux se aplica la rotación por defecto de `svlogd`.

## Una nota sobre AO3

Es una herramienta personal para tu propia lectura. Respetá los [Términos de Servicio de AO3](https://archiveofourown.org/tos) y no saturés el sitio. FanFicFare ya espera y reintenta ante errores, y Bookcarrier hace un pedido a la vez.
