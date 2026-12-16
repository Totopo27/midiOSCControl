/**
 * Unit & Byte-Level Verification Suite: Stage 2 Block A - Core MPE v1.1 Engine (src/mpe.js)
 */

const assert = require('assert');
const {
    MPE_PITCH_BEND_CENTER,
    MPE_PITCH_BEND_MIN,
    MPE_PITCH_BEND_MAX,
    DEFAULT_MEMBER_PB_RANGE,
    DEFAULT_MANAGER_PB_RANGE,
    DEFAULT_MEMBER_COUNT,
    normalizeMpeZoneConfig,
    encodePitchBendBytes,
    computeMicrotonalPitch,
    buildRpnMessages,
    buildMpeHandshakeMessages,
    buildMpeDisableMessages,
    detectMpeConflicts,
    MpeZoneAllocator
} = require('./src/mpe');

function runTests() {
    console.log('================================================================');
    console.log('   TEST ETAPA 2 (BLOQUE A): MOTOR MPE v1.1 PURO (src/mpe.js)    ');
    console.log('================================================================\n');

    // 1. normalizeMpeZoneConfig
    console.log('[TEST 1] Validando normalizeMpeZoneConfig (Lower, Upper, abreviaturas y rechazos)...');
    const lowerDefault = normalizeMpeZoneConfig('mpe');
    assert.strictEqual(lowerDefault.zone, 'lower');
    assert.strictEqual(lowerDefault.mode, 'mpe_lower');
    assert.strictEqual(lowerDefault.managerChannel, 1);
    assert.strictEqual(lowerDefault.managerCh0, 0);
    assert.strictEqual(lowerDefault.memberCount, DEFAULT_MEMBER_COUNT);
    assert.deepStrictEqual(lowerDefault.memberChannels, [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
    assert.deepStrictEqual(lowerDefault.memberCh0s, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
    assert.strictEqual(lowerDefault.memberPitchBendRange, DEFAULT_MEMBER_PB_RANGE);
    assert.strictEqual(lowerDefault.managerPitchBendRange, DEFAULT_MANAGER_PB_RANGE);

    const upperCustom = normalizeMpeZoneConfig('mpe-upper:7');
    assert.strictEqual(upperCustom.zone, 'upper');
    assert.strictEqual(upperCustom.mode, 'mpe_upper');
    assert.strictEqual(upperCustom.managerChannel, 16);
    assert.strictEqual(upperCustom.managerCh0, 15);
    assert.deepStrictEqual(upperCustom.memberChannels, [15, 14, 13, 12, 11, 10, 9]);
    assert.deepStrictEqual(upperCustom.memberCh0s, [14, 13, 12, 11, 10, 9, 8]);

    const objCfg = normalizeMpeZoneConfig({
        zone: 'lower',
        memberCount: 5,
        memberPitchBendRange: 24,
        managerPitchBendRange: 12
    });
    assert.deepStrictEqual(objCfg.memberChannels, [2, 3, 4, 5, 6]);
    assert.strictEqual(objCfg.memberPitchBendRange, 24);
    assert.strictEqual(objCfg.managerPitchBendRange, 12);
    // Round-tripping normalized config stays identical
    assert.deepStrictEqual(normalizeMpeZoneConfig(objCfg), objCfg);

    for (const invalid of ['', null, undefined, 123, 'omni', 'mpe_center', 'mpe_lower:0', 'mpe_lower:16', 'mpe_upper:foo', { zone: 'bad' }, { zone: 'lower', memberCount: 0 }, { zone: 'lower', memberCount: 16 }, { zone: 'lower', memberPitchBendRange: 0 }]) {
        assert.throws(() => normalizeMpeZoneConfig(invalid), /inválid/i, `Debe rechazar config inválida: ${JSON.stringify(invalid)}`);
    }
    console.log('  -> Configuraciones Lower/Upper y rechazos verificados (PASS).');

    // 2. computeMicrotonalPitch & encodePitchBendBytes
    console.log('[TEST 2] Verificando precisión microtonal (centro, EDO-53 <1 cent, cruces y clamp)...');
    const center = computeMicrotonalPitch(60.0);
    assert.strictEqual(center.midiNote, 60);
    assert.strictEqual(center.semitoneOffset, 0);
    assert.strictEqual(center.bend14, MPE_PITCH_BEND_CENTER);
    assert.strictEqual(center.centsError, 0);
    assert.strictEqual(center.clamped, false);
    assert.deepStrictEqual(encodePitchBendBytes(1, center.bend14), [0xE1, 0x00, 0x40]);

    for (let k = 1; k <= 52; k++) {
        const nf = 60 + k * (12 / 53);
        const res = computeMicrotonalPitch(nf, 48);
        assert.ok(res.centsError < 1.0, `EDO-53 paso ${k} debe tener error < 1 cent (fue ${res.centsError})`);
        assert.strictEqual(res.clamped, false);
        assert.ok(Math.abs(res.semitoneOffset) <= 0.500001);
    }

    const halfCross = computeMicrotonalPitch(60.65);
    assert.strictEqual(halfCross.midiNote, 61);
    assert.ok(Math.abs(halfCross.semitoneOffset - (-0.35)) < 1e-9);
    assert.ok(halfCross.bend14 < MPE_PITCH_BEND_CENTER);
    assert.ok(halfCross.centsError < 1.0);

    const glide = computeMicrotonalPitch(63.5, 48, 60);
    assert.strictEqual(glide.midiNote, 60);
    assert.ok(Math.abs(glide.semitoneOffset - 3.5) < 1e-9);
    assert.ok(glide.bend14 > MPE_PITCH_BEND_CENTER);
    assert.ok(glide.centsError < 1.0);

    const clampUp = computeMicrotonalPitch(120, 48, 60);
    assert.strictEqual(clampUp.clamped, true);
    assert.strictEqual(clampUp.bend14, MPE_PITCH_BEND_MAX);

    const clampDown = computeMicrotonalPitch(0, 48, 60);
    assert.strictEqual(clampDown.clamped, true);
    assert.strictEqual(clampDown.bend14, MPE_PITCH_BEND_MIN);

    assert.throws(() => computeMicrotonalPitch(NaN), /inválido/i);
    assert.throws(() => computeMicrotonalPitch(60, 0), /mayor que 0/i);
    assert.throws(() => computeMicrotonalPitch(60, 48, 60.5), /entero/i);
    console.log('  -> Precisión EDO-53 (< 1 cent), anclaje y clamping verificados (PASS).');

    // 3. RPN handshake & disable byte sequences
    console.log('[TEST 3] Auditando bytes exactos RPN 6 / RPN 0 handshake y desactivación...');
    const rawRpn = buildRpnMessages(0, 0, 6, 15, null);
    assert.deepStrictEqual(rawRpn, [
        [0xB0, 101, 0],
        [0xB0, 100, 6],
        [0xB0, 6, 15],
        [0xB0, 101, 127],
        [0xB0, 100, 127]
    ]);

    const hsLower = buildMpeHandshakeMessages('mpe_lower');
    assert.deepStrictEqual(hsLower.map(m => m.bytes), [
        // MCM on Ch 1 (ch0=0): memberCount=15
        [0xB0, 101, 0], [0xB0, 100, 6], [0xB0, 6, 15], [0xB0, 101, 127], [0xB0, 100, 127],
        // Manager PB range on Ch 1 (ch0=0): +/-2
        [0xB0, 101, 0], [0xB0, 100, 0], [0xB0, 6, 2], [0xB0, 38, 0], [0xB0, 101, 127], [0xB0, 100, 127],
        // Member PB range on primary Member Ch 2 (ch0=1): +/-48
        [0xB1, 101, 0], [0xB1, 100, 0], [0xB1, 6, 48], [0xB1, 38, 0], [0xB1, 101, 127], [0xB1, 100, 127]
    ]);

    const hsUpper = buildMpeHandshakeMessages('mpe_upper:7');
    assert.deepStrictEqual(hsUpper.map(m => m.bytes), [
        // MCM on Ch 16 (ch0=15): memberCount=7
        [0xBF, 101, 0], [0xBF, 100, 6], [0xBF, 6, 7], [0xBF, 101, 127], [0xBF, 100, 127],
        // Manager PB range on Ch 16 (ch0=15): +/-2
        [0xBF, 101, 0], [0xBF, 100, 0], [0xBF, 6, 2], [0xBF, 38, 0], [0xBF, 101, 127], [0xBF, 100, 127],
        // Member PB range on primary Member Ch 15 (ch0=14): +/-48
        [0xBE, 101, 0], [0xBE, 100, 0], [0xBE, 6, 48], [0xBE, 38, 0], [0xBE, 101, 127], [0xBE, 100, 127]
    ]);

    const disUpper = buildMpeDisableMessages('mpe_upper');
    assert.deepStrictEqual(disUpper.map(m => m.bytes), [
        [0xBF, 101, 0], [0xBF, 100, 6], [0xBF, 6, 0], [0xBF, 101, 127], [0xBF, 100, 127]
    ]);
    console.log('  -> Secuencias exactas RPN 6, RPN 0 y RPN Null verificadas (PASS).');

    // 4. detectMpeConflicts
    console.log('[TEST 4] Verificando detección de colisiones (controlChannel, zonas y sesiones)...');
    const cControlManager = detectMpeConflicts('mpe_upper:7', { controlChannel: 16 });
    assert.strictEqual(cControlManager.length, 1);
    assert.strictEqual(cControlManager[0].type, 'mpe_control_channel_conflict');
    assert.strictEqual(cControlManager[0].role, 'manager');
    assert.strictEqual(cControlManager[0].channel, 16);

    const cControlMember = detectMpeConflicts('mpe_lower', { controlChannel: 5 });
    assert.strictEqual(cControlMember[0].role, 'member');
    assert.strictEqual(cControlMember[0].channel, 5);

    const cDualOverlap = detectMpeConflicts('mpe_lower:10', { otherZone: 'mpe_upper:8' });
    assert.strictEqual(cDualOverlap.length, 1);
    assert.strictEqual(cDualOverlap[0].type, 'mpe_zone_overlap');
    assert.deepStrictEqual(cDualOverlap[0].channels, [8, 9, 10, 11]);

    const cSession = detectMpeConflicts('mpe_lower:7', {
        controlChannel: 16,
        otherZone: 'mpe_upper:7',
        sessions: [
            { clientId: 'wilson', midiChannel: 3 },
            { clientId: 'diapason', midiChannel: 10 }
        ]
    });
    assert.strictEqual(cSession.length, 1);
    assert.strictEqual(cSession[0].type, 'mpe_session_channel_overlap');
    assert.strictEqual(cSession[0].clientId, 'wilson');
    assert.strictEqual(cSession[0].channel, 3);
    console.log('  -> Detección de conflictos MPE verificada (PASS).');

    // 5. MpeZoneAllocator lifecycle
    console.log('[TEST 5] Verificando MpeZoneAllocator (orden PB->NoteOn, cruces, voiceId, LRU, stealing, expresión, pánicos)...');
    const alloc = new MpeZoneAllocator({ zone: 'lower', memberCount: 3 });

    // Strict PB before NoteOn + half-semitone crossover release round-trip
    const n1 = alloc.noteOn({ clientId: 'wilson', note: 60, noteFloat: 60.65, velocity: 100 });
    assert.strictEqual(n1.channel, 2); // First Member Channel (Ch 2, ch0=1)
    assert.strictEqual(n1.midiNote, 61);
    assert.strictEqual(n1.messages.length, 2);
    assert.strictEqual(n1.messages[0].type, 'pitchbend');
    assert.strictEqual(n1.messages[1].type, 'noteon');
    assert.strictEqual(n1.messages[0].ch0, 1);
    assert.strictEqual(n1.messages[1].ch0, 1);
    assert.deepStrictEqual(n1.messages[1].bytes, [0x91, 61, 100]);

    const off1 = alloc.noteOff({ clientId: 'wilson', note: 60 });
    assert.strictEqual(off1.found, true);
    assert.strictEqual(off1.channel, 2);
    assert.strictEqual(off1.midiNote, 61);
    assert.deepStrictEqual(off1.messages[0].bytes, [0x81, 61, 0]);
    assert.strictEqual(alloc.getActiveVoiceCount(), 0);

    // Unused channels (Ch 3, Ch 4) beat released Ch 2 to preserve release tail
    const n2 = alloc.noteOn({ clientId: 'wilson', note: 62, noteFloat: 62.1, velocity: 90 });
    const n3 = alloc.noteOn({ clientId: 'wilson', note: 64, noteFloat: 64.2, velocity: 95 });
    assert.strictEqual(n2.channel, 3);
    assert.strictEqual(n3.channel, 4);

    // Next note must reuse released Ch 2 (oldest Note-Off, also the only free one)
    const n4 = alloc.noteOn({ clientId: 'wilson', note: 65, noteFloat: 65.0, velocity: 110 });
    assert.strictEqual(n4.channel, 2);
    assert.strictEqual(n4.stolen, null);

    // Dense EDO-53 notes sharing integer note=60 with distinct voiceIds don't collide
    const allocDense = new MpeZoneAllocator({ zone: 'lower', memberCount: 4 });
    const d1 = allocDense.noteOn({ clientId: 'wilson', note: 60, noteFloat: 60.15, velocity: 88, voiceId: 'k1' });
    const d2 = allocDense.noteOn({ clientId: 'wilson', note: 60, noteFloat: 60.45, velocity: 92, voiceId: 'k2' });
    assert.notStrictEqual(d1.channel, d2.channel);
    assert.strictEqual(allocDense.getActiveVoiceCount('wilson'), 2);
    const dOff1 = allocDense.noteOff({ clientId: 'wilson', note: 60, voiceId: 'k1' });
    assert.strictEqual(dOff1.found, true);
    assert.strictEqual(dOff1.channel, d1.channel);
    assert.strictEqual(allocDense.getActiveVoiceCount('wilson'), 1);

    // Retrigger same (clientId, voiceKey) emits NoteOff -> PitchBend -> NoteOn on same channel
    const retrig = allocDense.noteOn({ clientId: 'wilson', note: 60, noteFloat: 60.35, velocity: 115, voiceId: 'k2' });
    assert.strictEqual(retrig.channel, d2.channel);
    assert.deepStrictEqual(retrig.messages.map(m => m.type), ['noteoff', 'pitchbend', 'noteon']);
    assert.strictEqual(allocDense.getActiveVoiceCount('wilson'), 1);

    // Voice stealing when memberCount=2 is full
    const allocSteal = new MpeZoneAllocator({ zone: 'upper', memberCount: 2 }); // Ch 15 (ch0=14), Ch 14 (ch0=13)
    const s1 = allocSteal.noteOn({ clientId: 'diapason', note: 50, noteFloat: 50.25, velocity: 100 });
    const s2 = allocSteal.noteOn({ clientId: 'diapason', note: 52, noteFloat: 52.10, velocity: 100 });
    assert.strictEqual(s1.channel, 15);
    assert.strictEqual(s2.channel, 14);
    const s3 = allocSteal.noteOn({ clientId: 'diapason', note: 55, noteFloat: 55.30, velocity: 120 });
    assert.ok(s3.stolen);
    assert.strictEqual(s3.stolen.midiNote, 50);
    assert.strictEqual(s3.channel, 15); // Steals oldest Note-On channel
    assert.deepStrictEqual(s3.messages.map(m => m.type), ['noteoff', 'pitchbend', 'noteon']);
    assert.strictEqual(s3.messages[0].midiNote, 50);
    assert.strictEqual(allocSteal.getActiveVoiceCount(), 2);
    // Old stolen voice is gone; noteOff reports found=false
    assert.strictEqual(allocSteal.noteOff({ clientId: 'diapason', note: 50 }).found, false);

    // velocity=0 noteOn delegates to noteOff
    const velZeroOff = allocSteal.noteOn({ clientId: 'diapason', note: 52, velocity: 0 });
    assert.strictEqual(velZeroOff.event, 'noteoff');
    assert.strictEqual(velZeroOff.found, true);
    assert.strictEqual(allocSteal.getActiveVoiceCount(), 1);

    // Per-note expression updates (anchored pitch glide + CC 74 + Channel Pressure)
    const expr = allocSteal.updateExpression({
        clientId: 'diapason',
        note: 55,
        noteFloat: 57.5, // +2.5 semitones from anchored midiNote=55
        slide: 84,
        pressure: 64
    });
    assert.strictEqual(expr.found, true);
    assert.strictEqual(expr.channel, 15);
    assert.deepStrictEqual(expr.messages.map(m => m.type), ['pitchbend', 'cc', 'channel_pressure']);
    assert.strictEqual(expr.messages[1].bytes[0], 0xB0 | 14);
    assert.strictEqual(expr.messages[1].bytes[1], 74);
    assert.strictEqual(expr.messages[1].bytes[2], 84);
    assert.strictEqual(expr.messages[2].bytes[0], 0xD0 | 14);
    assert.strictEqual(expr.messages[2].bytes[1], 64);

    // Multi-client panic isolation + panicAll full reset
    const allocMulti = new MpeZoneAllocator({ zone: 'lower', memberCount: 4 });
    const wA = allocMulti.noteOn({ clientId: 'wilson', note: 60, noteFloat: 60.2, velocity: 100 });
    const dA = allocMulti.noteOn({ clientId: 'diapason', note: 67, noteFloat: 67.4, velocity: 100 });
    const wB = allocMulti.noteOn({ clientId: 'wilson', note: 64, noteFloat: 64.1, velocity: 100 });

    const pWilson = allocMulti.panicClient('wilson');
    assert.strictEqual(pWilson.releasedCount, 2);
    assert.deepStrictEqual(
        pWilson.messages.filter(m => m.type === 'noteoff').map(m => [m.ch0, m.midiNote]),
        [[wA.ch0, wA.midiNote], [wB.ch0, wB.midiNote]]
    );
    assert.ok(pWilson.messages.some(m => m.type === 'pitchbend' && m.ch0 === wA.ch0 && m.value === MPE_PITCH_BEND_CENTER));
    assert.strictEqual(allocMulti.getActiveVoiceCount('wilson'), 0);
    assert.strictEqual(allocMulti.getActiveVoiceCount('diapason'), 1);

    const pAll = allocMulti.panicAll();
    assert.strictEqual(pAll.releasedCount, 1);
    assert.ok(pAll.messages.some(m => m.type === 'noteoff' && m.ch0 === dA.ch0 && m.midiNote === dA.midiNote));
    // All 4 member channels + manager Ch 1 receive CC 123, CC 120, CC 121 and centered PB
    const cc123Channels = new Set(pAll.messages.filter(m => m.type === 'cc' && m.controller === 123).map(m => m.ch0));
    assert.deepStrictEqual([...cc123Channels].sort((a, b) => a - b), [0, 1, 2, 3, 4]);
    assert.strictEqual(allocMulti.getActiveVoiceCount(), 0);
    assert.strictEqual(allocMulti.getStateSnapshot().voices.length, 0);

    console.log('  -> Ciclo completo MpeZoneAllocator verificado (PASS).\n');
    console.log('================================================================');
    console.log('>> RESULTADO BLOQUE A (MPE v1.1 CORE): 100% PASS (APROBADO)');
    console.log('================================================================');
    process.exit(0);
}

runTests();
