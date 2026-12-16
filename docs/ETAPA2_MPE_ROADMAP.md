# Etapa 2 — Hoja de ruta para MPE v1.1 real sobre arquitectura multi-puerto

> Nota de arquitectura para retomar en una fase dedicada después de consolidar la **Etapa 1** (multi-puerto IN/OUT con canal por dispositivo y puente `midi_control` opt-in).

## Por qué separarlo de la Etapa 1

- En la Etapa 1, el valor por defecto `Todos ON` (`mode: 'all'`) ya deja pasar intacto el tráfico de hardware MPE existente (ROLI, LinnStrument, Osmose) hacia DAWs o sintetizadores.
- Un motor MPE activo en `midiOSCControl` aporta valor cuando queremos **traducir notas microtonales (`noteFloat`) desde clientes WebSocket/OSC (como `Teclados-Wilson`) hacia sintetizadores MIDI MPE** y gestionar zonas/expresión 3D sin colisionar con sesiones multi-cliente ni con `--control-channel`.

## Diseño objetivo sobre la base de la Etapa 1

1. **MPE como modo por puerto de salida (`src/router.js`):**
   - Extender la configuración de canal por dispositivo OUT junto a `Todos ON`, `Ch 1–16` y `Todos OFF` para soportar `mpe_lower` (`Manager Ch 1`, `Members Ch 2..N`) y `mpe_upper` (`Manager Ch 16`, `Members Ch 15..M`).
   - De este modo pueden convivir en paralelo un sintetizador clásico en `Ch 1`, un DAW en `Todos ON` y un sintetizador microtonal en `MPE Lower` sin interferencias.
2. **Traducción real de microtonalidad (`noteFloat`) en `src/processor.js` / `src/mpe.js`:**
   - Al recibir `dispatchNoteOn` con `noteFloat` fraccionario para una salida en modo MPE:
     1. Asignar un *Member Channel* libre siguiendo la regla M1-100-UM v1.1 (*canal libre -> Note Off más antiguo -> voice stealing*).
     2. Calcular el *Pitch Bend* 14-bit para el desvío respecto a `±48` semitonos y emitir **Pitch Bend antes del Note-On** en ese canal miembro (evita *glissando* al atacar la nota).
     3. Registrar `(clientId, noteBase) -> { portName, memberCh0 }` para dirigir el `Note-Off` al mismo canal miembro y liberar la voz.
3. **Handshake RPN y validación de conflictos:**
   - Emitir configuración RPN 6 (MCM) y RPN 0 (`±48 st` en *Member Channels*, `±2 st` en *Manager Channel*) al habilitar el modo MPE en un puerto.
   - Validar explícitamente colisión si se activa `MPE Upper` (`Manager Ch 16`) junto con `--control-channel=16` o sesiones de `SessionRegistry` fijadas dentro de la zona miembro.
4. **Anti-stuck integrado:**
   - Conectar `panicOutput(portName)`, `panicClient(clientId)` y la poda USB del watchdog al *allocator* MPE para apagar todas las voces miembro activas y resetear `Pitch Bend` / expresión al centro.
5. **Validación E2E sobre bytes MIDI:**
   - Verificar orden estricto `PitchBend -> NoteOn -> NoteOff` por canal miembro, precisión `< 1 cent` desde `noteFloat`, *voice stealing* determinista y pánico aislado por cliente/puerto sin dejar notas colgadas.
