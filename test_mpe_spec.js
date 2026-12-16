/**
 * Test RED->GREEN: Módulo independiente MPE v1.1 (MIDI Polyphonic Expression — M1-100-UM v1.1)
 *
 * Valida:
 * 1. Zonas Lower (Manager Ch 1, Members Ch 2..N) y Upper (Manager Ch 16, Members Ch 15..M).
 * 2. Regla de no-solapamiento entre Lower Zone y Upper Zone al configurar RPN 6.
 * 3. Codificación y decodificación stateful de MCM (RPN 00 06) y Pitch Bend Sensitivity (RPN 00 00).
 * 4. Defaults MPE v1.1: ±48 semitonos en Member Channels y ±2 semitonos en Manager Channel.
 * 5. Asignación/rotación de canales (canal libre -> Note Off más antiguo -> voice stealing) y expresión 3D + aditiva.
 * 6. Regla Polyphonic Key Pressure prohibida en Member Channels; conversión microtonal semitonos <-> 14-bit PitchBend.
 * 7. Integración opt-in desactivada por defecto en StreamProcessor y flags CLI (--mpe / --mpe-lower / --mpe-upper).
 */

const assert = require('assert');
const {
    MpeEngine,
    MPE_DEFAULTS,
    MPE_RPN,
    encodeMpeConfigMessage,
    encodePitchBendSensitivity,
    semitonesToPitchBend14,
    pitchBend14ToSemitones
} = require('./src/mpe');
const StreamProcessor = require('./src/processor');
const { parseCliArgs } = require('./start');

async function runTests() {
    console.log('================================================================');
    console.log('   TEST: MÓDULO INDEPENDIENTE MPE v1.1 (M1-100-UM)              ');
    console.log('================================================================\n');

    // 1. Constantes y mensajes RPN oficiales (M1-100-UM v1.1)
    assert.strictEqual(MPE_DEFAULTS.MEMBER_PITCH_BEND_RANGE, 48);
    assert.strictEqual(MPE_DEFAULTS.MANAGER_PITCH_BEND_RANGE, 2);
    assert.strictEqual(MPE_RPN.PITCH_BEND_SENSITIVITY, 0x0000);
    assert.strictEqual(MPE_RPN.MPE_CONFIGURATION, 0x0006);

    // MCM Lower Zone: Ch 1 (0xB0), RPN MSB 101=0, RPN LSB 100=6, Data Entry MSB 6=15
    assert.deepStrictEqual(encodeMpeConfigMessage('lower', 15), [
        [0xB0, 101, 0x00],
        [0xB0, 100, 0x06],
        [0xB0, 6, 15]
    ]);
    // MCM Upper Zone: Ch 16 (0xBF), 7 member channels
    assert.deepStrictEqual(encodeMpeConfigMessage('upper', 7), [
        [0xBF, 101, 0x00],
        [0xBF, 100, 0x06],
        [0xBF, 6, 7]
    ]);
    // RPN 0 Pitch Bend Sensitivity en Member Ch 2 (0xB1) a ±48 semitonos
    assert.deepStrictEqual(encodePitchBendSensitivity(1, 48, 0), [
        [0xB1, 101, 0x00],
        [0xB1, 100, 0x00],
        [0xB1, 6, 48],
        [0xB1, 38, 0]
    ]);

    // 2. Zonas, miembros y regla de no-solapamiento
    const mpe = new MpeEngine();
    assert.strictEqual(mpe.isActive(), false, 'Sin zonas configuradas, MPE debe iniciar inactivo');

    // Decodificar MCM por bytes MIDI entrantes: Lower = 10 miembros (Ch 2..11)
    for (const msg of encodeMpeConfigMessage('lower', 10)) {
        mpe.processMidiBytes(msg);
    }
    assert.strictEqual(mpe.isActive(), true);
    assert.strictEqual(mpe.zones.lower.memberCount, 10);
    assert.deepStrictEqual(mpe.getZoneMemberChannels('lower'), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]); // 0-indexed Ch 2..11
    assert.strictEqual(mpe.getPitchBendRange(0), 2, 'Manager Ch 1 debe iniciar en ±2 st');
    assert.strictEqual(mpe.getPitchBendRange(1), 48, 'Member Ch 2 debe iniciar en ±48 st');

    // Configurar Upper = 6 miembros (Ch 15..10): solapa Ch 10..11 con Lower (10+6 > 14) -> Lower debe encogerse a 8!
    for (const msg of encodeMpeConfigMessage('upper', 6)) {
        mpe.processMidiBytes(msg);
    }
    assert.strictEqual(mpe.zones.upper.memberCount, 6);
    assert.strictEqual(mpe.zones.lower.memberCount, 8, 'La zona configurada más recientemente recorta a la opuesta sin solapamiento');
    assert.deepStrictEqual(mpe.getZoneMemberChannels('lower'), [1, 2, 3, 4, 5, 6, 7, 8]); // Ch 2..9
    assert.deepStrictEqual(mpe.getZoneMemberChannels('upper'), [14, 13, 12, 11, 10, 9]); // Ch 15..10

    // Si Upper = 15 (usa todos Ch 15..1), Lower queda en 0 (desactivada)
    mpe.configureZone('upper', 15);
    assert.strictEqual(mpe.zones.lower.memberCount, 0);
    assert.strictEqual(mpe.zones.upper.memberCount, 15);

    // 3. Asignación de voces y regla de Note Off más antiguo
    mpe.configureZone('lower', 2); // Solo 2 member channels: Ch 2 (idx 1) y Ch 3 (idx 2)
    mpe.configureZone('upper', 0);

    const a1 = mpe.allocateNote('lower', 60, 100);
    const a2 = mpe.allocateNote('lower', 64, 100);
    assert.strictEqual(a1.channel0, 1);
    assert.strictEqual(a2.channel0, 2);

    // Liberar primero nota 64 (Ch 3) a t=1000, luego nota 60 (Ch 2) a t=1050
    mpe.releaseNote('lower', 64, a2.channel0, 1000);
    mpe.releaseNote('lower', 60, a1.channel0, 1050);

    // La siguiente nota debe reutilizar Ch 3 (Note Off más antiguo: 1000 < 1050)
    const a3 = mpe.allocateNote('lower', 67, 110);
    assert.strictEqual(a3.channel0, 2, 'Debe reutilizarse el canal con el Note Off más antiguo');

    // Si todos los canales están sonando, debe hacer voice stealing del Note On más antiguo
    const a4 = mpe.allocateNote('lower', 71, 90);
    assert.strictEqual(a4.channel0, 1);
    const a5 = mpe.allocateNote('lower', 72, 95);
    assert.strictEqual(a5.stolen.note, 67, 'Cuando no hay canales libres, roba la voz más antigua sonando');
    assert.strictEqual(a5.channel0, 2);

    // 4. Expresión 3D por canal + suma aditiva Manager/Member + rechazo Polyphonic Key Pressure en Member
    mpe.processMidiBytes([0xE0, 0x00, 0x60]); // Manager Ch 1 PitchBend (+0.5 -> +1 st sobre ±2)
    mpe.processMidiBytes([0xE2, 0x00, 0x42]); // Member Ch 3 PitchBend
    mpe.processMidiBytes([0xD0, 20]);       // Manager Pressure = 20
    mpe.processMidiBytes([0xD2, 80]);       // Member Ch 3 Pressure = 80
    mpe.processMidiBytes([0xB0, 74, 10]);   // Manager CC74 = 10
    mpe.processMidiBytes([0xB2, 74, 70]);   // Member Ch 3 CC74 = 70

    const eff = mpe.getEffectiveExpression('lower', 2);
    assert.strictEqual(eff.pressure, 100, 'Presión efectiva combina Manager + Member (20 + 80)');
    assert.strictEqual(eff.timbre, 80, 'CC 74 efectivo combina Manager + Member');
    assert.ok(eff.pitchBendSemitones > 1.0, 'Pitch bend efectivo combina offset del Manager (±2 st) y Member (±48 st)');

    const polyMemberRes = mpe.processMidiBytes([0xA2, 60, 50]); // Polyphonic Key Pressure en Member Ch 3
    assert.strictEqual(polyMemberRes.ignored, true, 'MPE v1.1 prohíbe Polyphonic Key Pressure en Member Channels');

    // 5. Conversión microtonal semitonos <-> 14-bit PitchBend
    const pbHalfTone = semitonesToPitchBend14(0.5, 48);
    const backSemis = pitchBend14ToSemitones(pbHalfTone, 48);
    assert.ok(Math.abs(backSemis - 0.5) < 0.01, 'Conversión microtonal 14-bit debe preservar precisión < 1 cent');

    // 6. Integración opt-in en StreamProcessor y CLI (desactivado por defecto)
    const spDefault = new StreamProcessor();
    assert.strictEqual(spDefault.mpeEngine, null, 'MPE no debe activarse por defecto en StreamProcessor');
    spDefault.close();

    const spMpe = new StreamProcessor({ mpe: { enabled: true, lowerMembers: 7 } });
    assert.ok(spMpe.mpeEngine instanceof MpeEngine);
    assert.strictEqual(spMpe.mpeEngine.zones.lower.memberCount, 7);
    spMpe.close();

    const cliMpe = parseCliArgs(['--mpe', '--mpe-lower=10', '--mpe-upper=4']);
    assert.deepStrictEqual(cliMpe.mpe, { enabled: true, lowerMembers: 10, upperMembers: 4 });
    const cliDefault = parseCliArgs([]);
    assert.strictEqual(cliDefault.mpe, null);

    console.log('PASS: test_mpe_spec.js');
}

runTests().then(() => process.exit(0)).catch((err) => {
    console.error('FAIL:', err);
    process.exit(1);
});
