# midiOSCControl

[![Entrada: MIDI / WebSocket](https://img.shields.io/badge/Entrada-MIDI_%2F_WebSocket-B8ACFF)](#flujo-de-datos)
[![Salida: MIDI / OSC](https://img.shields.io/badge/Salida-MIDI_%2F_OSC-FFBF66)](#una-nota-dos-destinos)
[![Monitor: Vista Dual](https://img.shields.io/badge/Monitor-Vista_Dual-52DECB)](#interfaz-de-monitoreo-y-mapeo-web)

**Toca una nota. Sigue su recorrido por MIDI y OSC.** El puente recibe mensajes de teclados web por WebSocket o de controladores MIDI y los distribuye a sintetizadores y entornos como SuperCollider, Max/MSP o Pure Data.

## Una nota, dos destinos

[![Una nota 60 en el canal 1 llega a dos destinos: la rama ámbar señala el Note On del monitor MIDI y la turquesa señala el mensaje /mnote del monitor OSC.](docs/una-nota-dos-destinos.png)](docs/una-nota-dos-destinos.png)

Un cliente WebSocket envió **un solo `Note On`**, nota 60, canal 1, velocidad 96. La salida MIDI virtual recibió `90 3C 60`; el receptor OSC local recibió `/mnote` con dos argumentos: `60.0` (nota) y `96.0` (velocidad). Los dos recortes proceden de la misma captura de la Vista Dual. No se usó hardware físico ni se grabó audio.

Un ejemplo de configuración en vivo: tocar desde [Teclados Wilson](https://github.com/byrgould/Teclados-Wilson) en el iPad y usar [diesisRosa](https://github.com/Totopo27/diesisRosa) como sintetizador. La captura muestra solo el tramo que corresponde al puente.

---

## Qué resuelve este sistema

Al tocar en vivo con interfaces táctiles o controladores experimentales (como teclados microtonales Wilson o grillas Hexgrid en iPad), el setup suele romperse por tres frentes:

1. **Colisiones de drivers en Windows (WinMM):** Si un DAW (Ableton, Reaper) abre un puerto MIDI USB físico, ninguna otra aplicación puede tocarlo sin arrojar un error de dispositivo ocupado.
2. **Notas colgadas (*stuck notes*):** Un paquete de red perdido o un corte de Wi-Fi deja notas sonando indefinidamente en sintetizadores modulares analógicos o en patches polifónicos.
3. **Bucle de retroalimentación (*feedback loop*):** Si envías notas a un software de visuales (Resolume) y este devuelve datos por MIDI Out, el hardware entra en un ciclo de disparo infinito que satura el bus.

`midiControl` corre como un proceso único en Node.js que actúa de intermediario maestro: multiplexa el hardware físico, levanta un puerto virtual transparente para el DAW, aísla retornos con una matriz anti-bucle, y ofrece telemetría en tiempo real con botón de pánico físico y por software.

---

## Arquitectura y características técnicas

- **Bifurcación paralela determinista:** Despacho simultáneo a la capa MIDI del sistema operativo (`jzz` sobre WinMM/CoreMIDI/ALSA) y a sockets UDP OSC (`dgram`). En pruebas de estrés con 200 eventos concurrentes, la latencia media se mantiene en **~160 microsegundos** (pico máximo bajo 1.9 ms).
- **Virtual Loopback Proxy (Fase 8):** Expone puertos virtuales (`midiControl Virtual IN` / `OUT` vía loopMIDI o puente software). Ableton o Reaper se conectan al proxy sin bloquear la interfaz física USB/DIN, permitiendo tocar el hardware analógico y grabar el MIDI en la pista del DAW a la vez.
- **Ruteo multi-puerto IN/OUT y canal / MPE v1.1 por dispositivo:** Permite habilitar múltiples entradas y salidas MIDI simultáneas desde la terminal (`start.js` / `bridge.js`), navegador y app Tauri v2, con selector independiente por puerto (`Todos ON` por defecto, `Ch 1–16`, `Todos OFF` para silenciar sin cerrar el handle, y en salidas `MPE Lower` / `MPE Upper` para traducir `noteFloat` microtonal a Pitch Bend 14-bit antes del Note-On con handshake RPN 6/0 y anti-stuck por voz) más `panicOutput` aislado por puerto.
- **Ruteo asimétrico y matriz anti-bucle (Fase 6):** Filtro direccional por aplicación. Permite que la app principal reciba y devuelva notas, mientras silencia el retorno de aplicaciones secundarias para evitar bucles.
- **Motor Shift con StateCache (Fase 7):** Alterna capas de interpretación (Flash o Toggle) y vuelca el estado lumínico completo de 64 pads en **15 microsegundos**, muy por debajo del umbral perceptible en escenario (límite crítico: 2 ms).
- **Modo Rendimiento (Bypass Zero-Overhead):** Silencia por completo la emisión de telemetría hacia el navegador durante pasajes de alta densidad polifónica, manteniendo el procesamiento de notas, el canal de control opt-in y OSC intacto.
- **Puente `midi_control` opt-in:** Activable con `--control-channel=<1-16>` (desactivado por defecto) para emitir `Bank Select` (`CC 0` / `CC 32`) + `Program Change` y notas/pánico de ese canal hacia visualizadores/teclados web vía WebSocket (`type: "midi_control"`), aislándolo de OSC `/mnote`, proxy DAW y MIDI THRU.
- **Rastreo de notas activas y pánico:** Mapa en memoria de cada par Note-On / Note-Off. El botón Panic corta todas las voces registradas y dispara mensajes CC 123 (All Notes Off) y CC 120 (All Sound Off) en los 16 canales MIDI en menos de 1 milisegundo.

---

## Interfaz de Monitoreo y Mapeo Web

El servidor levanta dos herramientas web servidas localmente por HTTP (puerto 3000) y alimentadas por WebSocket bidireccional (puerto 8081):

### 1. Monitor Principal (`http://localhost:3000/`)
- **Pestaña MIDI Monitor:** Inspección detallada de eventos de hardware entrantes y salientes (tiempo en microsegundos, canal, nota/CC, velocidad, valor hex y origen).
- **Pestaña OSC Monitor:** Registro de datagramas UDP enviados hacia SuperCollider o Max.
- **Pestaña Vista Dual:** Monitoreo simultáneo lado a lado de flujos MIDI y OSC en columnas paralelas.
- **Pestaña Mapping Matrix & Learn:** Matriz de reglas configurables (disparadores por umbral, CC o notas) con inspector lateral, captura de teclado físico (*Shortcut Learn*) y escucha activa de hardware (*MIDI Learn*). Permanece oculta por defecto para no consumir ciclos de CPU durante conciertos.
- **Reconexión automática:** Si el servidor centinela se reinicia durante un ensayo, el frontend reintenta el enlace WebSocket cada 2 segundos sin requerir refrescar la página manualmente.

### 2. MidiShortcut Studio (`http://localhost:3000/midi_shortcut_studio.html`)
Entorno de escritorio enfocado en mapeo y gestión de hardware. Detecta inventario de puertos físicos y virtuales en tiempo real, permite seleccionar el controlador de entrada activo y enlazar atajos de teclado del sistema operativo directamente a notas o faders físicos.

---

## Flujo de datos

```text
 Controladores e interfaces táctiles
 ├── iPad / Tablet (TouchOSC, Wilson microtonal vía WebSockets 8081)
 ├── Teclados web y grillas matriciales
 └── Controladores físicos (USB-MIDI / DIN-5)
          │
          ▼
 midiControl (Node.js)
 ├── StreamProcessor: normalización, filtrado de eventos de sistema y StateCache
 ├── ShiftEngine: conmutación de capas (Flash/Toggle)
 ├── RoutingMatrix: control de flujo direccional y corte de bucles
 ├── VirtualProxy: intermediación bidireccional hacia DAWs externos
 ├── MidiRouter: despacho físico USB/DIN (WinMM / CoreMIDI)
 └── OSCRouter: codificación binaria de datagramas OSC 1.0
          │
          ├──► Hardware analógico / Eurorack (USB2.0-MIDI, convertidores DIN)
          ├──► DAW externo (Ableton Live, Reaper vía midiControl Virtual Bus)
          ├──► Síntesis digital (UDP 127.0.0.1:57120 -> SuperCollider / Max/MSP)
          └──► Telemetría web (WebSocket 8081 -> http://localhost:3000)
```

---

## Requisitos del sistema

- **Node.js:** Versión 18 o superior (validado en v20 y v24 en Windows y macOS).
- **Controlador MIDI:** Cualquier interfaz USB-MIDI clase complaciente, módulo MIDI-CV o cable USB-DIN.
- **Puertos de red libres:**
  - UDP `57120` (destino de datagramas OSC hacia SuperCollider).
  - TCP `3000` (servidor HTTP para los paneles web).
  - TCP `8081` (puerto de telemetría y control WebSocket).

---

## Puesta en marcha

### 1. Instalación de dependencias

```bash
git clone https://github.com/Totopo27/midiOSCControl.git
cd midiOSCControl
npm install
```

### 2. Batería de pruebas y compuertas técnicas

Antes de tocar en vivo, ejecuta la batería completa de pruebas y compuertas de auditoría automatizadas para comprobar latencias de hardware, reconexión hot-plug, ausencia de notas colgadas y endurecimiento de seguridad:

```bash
npm test
```

### 3. Iniciar la estación

#### Opción A: Modo Completo con Monitor Web (Recomendado para visualización e inspección)
```bash
npm start
# Para exponer el dashboard y WebSocket en LAN / USB hacia el iPad (Teclados-Wilson):
npm run start:lan
# Equivalente con token de sesión y origen o destino OSC adicional:
node start.js --lan --ws-token=mi-secreto-de-show
node start.js --lan --allow-origin=http://mi-host-personalizado:8000 --allow-osc-host=192.168.1.50
# Múltiples entradas/salidas simultáneas con canal opcional (:all, :1-16, :off, y en salidas :mpe_lower / :mpe_upper):
node start.js --in "Teclado:all" --in "Pad:10" --out "Synth A:1" --out "Surge:mpe_lower"
# Habilitar puente bidireccional opt-in midi_control en Canal 16 (por defecto desactivado = 0):
node start.js --lan --control-channel=16
```
Por seguridad, `npm start` enlaza por defecto únicamente en loopback (`127.0.0.1`) con validación estricta de `Origin` (anti-CSWSH), límite de frame WS (`maxPayload: 4096`), aislamiento por sesión multi-cliente y allowlist OSC local. Usa `npm run start:lan` (o `--lan`) cuando conectes un iPad o tablet externa en la red local o por cable USB: en modo `--lan` se aceptan automáticamente peticiones WebSocket desde los orígenes HTTP de esta computadora (sus interfaces Wi-Fi/USB IPv4 y nombre `.local` Bonjour en puertos locales como `:8000`, `:5500`, `:8080` o `:3000`, además de `--allow-origin`) y envíos UDP OSC hacia las IPs propias del host, manteniendo bloqueados orígenes web externos y destinos UDP externos no autorizados (recomendado junto con `--ws-token=<secreto>` o `WS_AUTH_TOKEN`).
Abre la interfaz gráfica en navegador (`http://localhost:3000`) con vistas MIDI, OSC, Dual y Mapping Matrix.

Al correr en terminal interactiva, la consola expone comandos de teclado con modificador de seguridad para evitar disparos accidentales durante la interpretación:
- **`Alt + P`** (u `Option + P` en macOS): **Pánico Global** (`All Notes Off` inmediato en todos los canales y voces registradas).
- **`Alt + T`** (u `Option + T` en macOS): Imprime en consola la tabla de telemetría MIDI TUI en tiempo real.
- **`Alt + O`** (u `Option + O` en macOS): Imprime en consola la tabla de telemetría OSC TUI en tiempo real.
- **`Alt + B`** (u `Option + B` en macOS): Alterna el **Modo Bypass / Zero-Overhead** para silenciar la telemetría web y destinar el 100% de los ciclos al audio.
- **`Alt + D`** (u `Option + D` en macOS): Abre el menú interactivo de consola (`in`, `in+`, `in-`, `in-ch`, `out`, `out+`, `out-`, `out-ch` con soporte `mpe_lower`/`mpe_upper`, `osc`, `midi`, `panic`, `osc-target`, `ls`).
- **`Ctrl + C`**: Cierre ordenado y apagado seguro de la estación.

*(Nota: Se utiliza `Alt` en lugar de teclas individuales para que un roce accidental del teclado en el escenario nunca silencie un show. La app de escritorio Tauri v2 mediante `npm run tauri:dev` o `npm run tauri:build` se conecta a este motor local Node.js).*

#### Opción B: Modo Live Bridge (Enlace Transparente / Cero Interfaz)
```bash
npm run bridge
# O con múltiples entradas/salidas y canal/MPE opcional (:all, :1-16, :off, y en --out :mpe_lower / :mpe_upper):
node bridge.js --in "Teclado:all" --out "USB2.0-MIDI:1" --out "Surge:mpe_lower" --osc-port 57120
```
Corre como un puente de escenario en segundo plano o consola:
- Auto-detecta y enlaza hardware USB/DIN físico.
- Mantiene activo el **Virtual Loopback Proxy** para que DAWs (Ableton, Reaper) o software de visuales lo reconozcan como dispositivo MIDI virtual.
- Despacha datagramas UDP OSC en paralelo.
- Cuenta con **Hot-Plug Watchdog** que reintenta la reconexión automática si se desconecta un cable USB sin interrumpir el software emisor.

---

## Resultados de las Compuertas Técnicas (Gates 1 al 8 + E2E + Live Bridge + Auditoría Hub & Spoke)

| Compuerta | Módulo evaluado | Criterio de aceptación | Medición obtenida | Estado |
| :--- | :--- | :--- | :--- | :--- |
| **Gate 1** | Emisión MIDI estándar | Note-On/Off byte a byte y canal seleccionable | Bytes hex conformes en hardware físico | **PASS** |
| **Gate 2** | Concurrencia MIDI + OSC | 200 eventos simultáneos; latencia media < 1.0 ms | Avg: 0.161 ms / Max: 1.94 ms | **PASS** |
| **Gate 3** | Telemetría & Pánico | Transmisión WS sin bloqueo y corte All Notes Off | Telemetría en microsegundos y corte instantáneo | **PASS** |
| **Gate 4** | Estrés y anti-stuck | 1000 eventos (500 notas en 5 octavas); 0 notas colgadas | 1000/1000 entregados; 0 notas colgadas | **PASS** |
| **Gate 5** | Modo Bypass Rendimiento | Supresión total de telemetría bajo ráfaga masiva | 0 eventos WS filtrados; 100% OSC entregado | **PASS** |
| **Gate 6** | Ruteo Asimétrico Split | Aislamiento estricto de retorno por app para evitar bucles | Bloqueo verificado de canal de retorno no autorizado | **PASS** |
| **Gate 7** | Motor Shift & StateCache | Volcado completo de 64 pads en memoria; límite < 2.0 ms | Tiempo de volcado: 0.015 ms (14.6 µs) | **PASS** |
| **Gate 8** | Virtual Loopback Proxy | Intermediación bidireccional DAW <-> Hardware sin colisión | Flujo bidireccional 100% íntegro; 0 notas pegadas | **PASS** |
| **E2E** | Integración Teclados-Wilson | Flujo completo WebSocket iPad -> midiControl -> Hardware/OSC | Acordes EDO-53 procesados sin latencia | **PASS** |
| **Live Bridge** | Daemon & Hot-Plug Watchdog | Operación autónoma sin HTTP; auto-reconexión y pánico | Proxy activo, watchdog en ciclo y pánico limpio | **PASS** |
| **Watchdog** | Reconexión USB Hot-Plug | Recuperación automática ante desconexión y reconexión física | Purga de handle obsoleto y re-enganche determinista (`test_regression_watchdog.js`) | **PASS** |
| **Audit F1** | Seguridad Red & OSC | Path traversal bloqueado con 403, WS robusto, OSC pad4 | Blindaje verificado ante NaN/null y aislamiento de ruteo | **PASS** |
| **Audit F2** | Estado MIDI & Anti-Stuck | Cero notas pegadas, purga en pánico físico y virtual | 64 voces rastreadas; purga a 0 en hardware y DAW | **PASS** |
| **Audit F3** | Frontend DOM & Anti-XSS | Cero `innerHTML`, cero `on*=` en línea ni CDNs externas | DOM API seguro (`textContent`), buffer circular (100 filas) y UI unificada | **PASS** |
| **Audit F4** | Desktop & Tauri v2 Hardening | CSP estricto sin `wss:` wildcard ni artefactos obsoletos | `default-src 'self'`, WS/HTTP explícito (`127.0.0.1` / `localhost`), zero unwrap | **PASS** |
| **Audit F5** | Cadena de Suministro & Secretos | Cero vulnerabilidades en dependencias, lockfiles y `.gitignore` | `npm audit` limpio, lockfiles sincronizados, exclusión de claves y rutas personales | **PASS** |

---

## Licencia

ISC.
