/**
 * Compuerta de Auditoría de Frontend y Seguridad DOM (Fase 3 - Hub & Spoke)
 * Valida la erradicación de inyecciones innerHTML, ausencia de handlers inline (CSP),
 * compatibilidad Tauri WebView2 (tauri.localhost), atajos seguros en inputs,
 * unificación dist/index.html y límites de buffer circular en tablas.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

async function testFrontendAudit() {
    console.log('================================================================');
    console.log('   TEST AUDITORÍA FASE 3: FRONTEND SECURITY, XSS & DOM SANITY   ');
    console.log('================================================================\n');

    const monitorHtmlPath = path.join(__dirname, 'midiosc_monitor.html');
    const distIndexPath = path.join(__dirname, 'dist', 'index.html');
    const studioHtmlPath = path.join(__dirname, 'midi_shortcut_studio.html');
    const mockupPath = path.join(__dirname, 'dist', 'mockup_shift_matrix.html');

    const monitorHtml = fs.readFileSync(monitorHtmlPath, 'utf-8');
    const distIndexHtml = fs.readFileSync(distIndexPath, 'utf-8');
    const studioHtml = fs.readFileSync(studioHtmlPath, 'utf-8');

    // --- TEST 1: Erradicación total de innerHTML (Web + Desktop + Studio) ---
    console.log('[TEST 1] Inspeccionando HTMLs para descartar cualquier uso de innerHTML...');
    for (const [name, html] of [
        ['midiosc_monitor.html', monitorHtml],
        ['dist/index.html', distIndexHtml],
        ['midi_shortcut_studio.html', studioHtml]
    ]) {
        assert.strictEqual(/\.innerHTML\s*=/.test(html), false, `${name} no debe usar asignaciones innerHTML (usar replaceChildren/DOM API)`);
        assert.ok(html.includes('replaceChildren('), `${name} debe usar element.replaceChildren() para limpieza atómica del DOM`);
    }
    console.log('  -> Telemetría, selectores y tablas migrados al 100% a textContent / replaceChildren / DOM API.');

    // --- TEST 2: Cero atributos HTML inline on*=, sin CDN externas y estándares Modern Web ---
    console.log('[TEST 2] Verificando ausencia de handlers inline HTML, fuentes externas y estándares modernos...');
    const inlineEventRe = /\son(?:click|change|input|submit|keydown|keyup|load|error)\s*=/i;
    for (const [name, html] of [
        ['midiosc_monitor.html', monitorHtml],
        ['dist/index.html', distIndexHtml],
        ['midi_shortcut_studio.html', studioHtml]
    ]) {
        assert.strictEqual(inlineEventRe.test(html), false, `${name} no debe contener handlers inline HTML bloqueables por CSP`);
        assert.strictEqual(html.includes('fonts.googleapis.com'), false, `${name} no debe depender de Google Fonts externas en directo`);
        assert.ok(html.includes('tauri.localhost'), `${name} debe normalizar hostname tauri.localhost para WebSocket`);
        assert.ok(html.includes('<meta name="color-scheme"'), `${name} debe declarar <meta name="color-scheme"> en <head>`);
        assert.ok(html.includes(':focus-visible'), `${name} debe definir anillos accesibles :focus-visible`);
        assert.ok(html.includes('prefers-reduced-motion'), `${name} debe respetar preferencia prefers-reduced-motion`);
    }
    assert.strictEqual(fs.existsSync(mockupPath), false, 'dist/mockup_shift_matrix.html debe estar eliminado del bundle');
    console.log('  -> Cero inline handlers, cero fuentes externas, tauri.localhost normalizado, color-scheme/focus/motion OK y mockup eliminado.');

    // --- TEST 3: Seguridad de directo en consola (PANIC, keydown en inputs, system events) ---
    console.log('[TEST 3] Verificando integridad de PANIC, keydown seguro y telemetría de sistema...');
    for (const [name, html] of [['midiosc_monitor.html', monitorHtml], ['dist/index.html', distIndexHtml]]) {
        assert.ok(html.includes("type: 'panic'"), `${name} debe enviar { type: 'panic' } válido en btn-panic`);
        assert.ok(html.includes('INPUT|TEXTAREA|SELECT') && html.includes('isLearningShortcut'), `${name} debe proteger inputs y Shortcut Learn en keydown global`);
        assert.ok(html.includes("data.protocol === 'system'"), `${name} debe ignorar eventos system en handleTelemetry`);
        assert.ok(html.includes('tbody.children.length > 100'), `${name}: stream MIDI debe limitar filas a 100`);
        assert.ok(html.includes('oscTbody.children.length > 100'), `${name}: stream OSC debe limitar filas a 100`);
    }
    assert.ok(studioHtml.includes('midi_learn_captured'), 'midi_shortcut_studio.html debe soportar eventos midi_learn_captured');
    assert.ok(studioHtml.includes('virtualProxy.mode'), 'midi_shortcut_studio.html debe leer virtualProxy.mode del backend');
    console.log('  -> Seguridad de directo, buffers circulares (100 filas) y contrato backend verificados.');

    console.log('\n================================================================');
    console.log('>> AUDITORÍA FASE 3: 100% PASS (APROBADO)');
    console.log('================================================================');
    process.exit(0);
}

testFrontendAudit().catch((err) => {
    console.error('Fallo en auditoría de frontend:', err);
    process.exit(1);
});
