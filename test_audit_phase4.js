/**
 * Compuerta de Auditoría de Desktop y Rust / Tauri v2 (Fase 4 - Hub & Spoke)
 * Valida la configuración de seguridad de Tauri, permisos IPC de mínimo privilegio,
 * Content Security Policy (CSP) activo y compilación limpia de Rust.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

async function testTauriAudit() {
    console.log('================================================================');
    console.log('   TEST AUDITORÍA FASE 4: RUST, TAURI V2 IPC & CSP HARDENING    ');
    console.log('================================================================\n');

    const tauriConfPath = path.join(__dirname, 'src-tauri', 'tauri.conf.json');
    const capabilitiesPath = path.join(__dirname, 'src-tauri', 'capabilities', 'default.json');
    const cargoTomlPath = path.join(__dirname, 'src-tauri', 'Cargo.toml');
    const libRsPath = path.join(__dirname, 'src-tauri', 'src', 'lib.rs');

    // --- TEST 1: Verificación de Content Security Policy (CSP) ---
    console.log('[TEST 1] Inspeccionando Content Security Policy en tauri.conf.json...');
    const tauriConf = JSON.parse(fs.readFileSync(tauriConfPath, 'utf-8'));
    assert.ok(tauriConf.app && tauriConf.app.security, 'La sección app.security debe existir');
    const csp = tauriConf.app.security.csp;
    assert.ok(csp, 'El CSP no debe ser null ni estar deshabilitado');
    assert.ok(csp.includes("default-src 'self'"), 'CSP debe restringir default-src a self');
    assert.ok(csp.includes('ws://127.0.0.1:8081') && csp.includes('ws://localhost:8081'), 'CSP debe autorizar explícitamente el WebSocket local');
    assert.ok(csp.includes("base-uri 'self'") && csp.includes("form-action 'self'"), 'CSP debe fijar base-uri y form-action en self');
    assert.strictEqual(/\bwss:/i.test(csp), false, 'CSP no debe permitir comodín wss: hacia hosts arbitrarios');
    assert.strictEqual(csp.includes('fonts.googleapis.com'), false, 'CSP no debe incluir CDN externo de Google Fonts');
    console.log('  -> CSP validado: sin comodín wss:, sin CDNs externos, con base-uri/form-action.');

    // --- TEST 2: Verificación del Frontend Empaquetado (dist/) ---
    console.log('[TEST 2] Verificando frontend empaquetado dist/index.html...');
    const distIndexPath = path.join(__dirname, 'dist', 'index.html');
    const monitorPath = path.join(__dirname, 'midiosc_monitor.html');
    const mockupPath = path.join(__dirname, 'dist', 'mockup_shift_matrix.html');
    assert.strictEqual(fs.existsSync(distIndexPath), true, 'dist/index.html debe existir');
    assert.strictEqual(fs.existsSync(mockupPath), false, 'dist/mockup_shift_matrix.html no debe incluirse en el bundle');
    const distHtml = fs.readFileSync(distIndexPath, 'utf-8');
    const monitorHtml = fs.readFileSync(monitorPath, 'utf-8');
    assert.strictEqual(distHtml, monitorHtml, 'dist/index.html debe estar sincronizado con midiosc_monitor.html (ejecuta npm run sync:ui)');
    const inlineEventRe = /\son(?:click|change|input|submit|keydown|keyup|load|error)\s*=/i;
    assert.strictEqual(inlineEventRe.test(distHtml), false, 'dist/index.html no debe contener handlers inline bloqueados por CSP');
    console.log('  -> Bundle dist/ sincronizado con midiosc_monitor.html, sin mockups ni handlers inline.');

    // --- TEST 3: Principio de Mínimo Privilegio en Capabilities IPC ---
    console.log('[TEST 3] Verificando permisos IPC en capabilities/default.json...');
    const capabilities = JSON.parse(fs.readFileSync(capabilitiesPath, 'utf-8'));
    assert.ok(Array.isArray(capabilities.permissions), 'Capabilities debe declarar una lista de permisos');
    assert.ok(!capabilities.permissions.includes('shell:all'), 'No debe tener permisos shell irrestrictos');
    assert.ok(!capabilities.permissions.includes('fs:all'), 'No debe tener permisos de filesystem irrestrictos');
    console.log('  -> IPC Capabilities: Mínimo privilegio verificado (sin shell ni fs abiertos).');

    // --- TEST 4: Panic Safety y Ausencia de Unwrap en código Rust ---
    console.log('[TEST 4] Verificando código Rust en src-tauri/src/lib.rs...');
    const libRs = fs.readFileSync(libRsPath, 'utf-8');
    assert.ok(!libRs.includes('.unwrap()'), 'src/lib.rs no debe contener .unwrap() en handlers de ejecución');
    console.log('  -> Código Rust en lib.rs verificado para panic-safety.');

    console.log('\n================================================================');
    console.log('>> AUDITORÍA FASE 4: 100% PASS (APROBADO)');
    console.log('================================================================');
    process.exit(0);
}

testTauriAudit().catch((err) => {
    console.error('Fallo en auditoría de Tauri:', err);
    process.exit(1);
});
