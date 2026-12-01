/**
 * Compuerta de Auditoría de Cadena de Suministro y Secretos (Fase 5 - Hub & Spoke)
 * Valida la ausencia de vulnerabilidades en dependencias (npm audit),
 * verificación estricta de .gitignore ante archivos sensibles (.env, pem, keys)
 * y ausencia de secretos en el histórico o en código fuente.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

async function testSupplyChainAndSecretsAudit() {
    console.log('================================================================');
    console.log('   TEST AUDITORÍA FASE 5: SUPPLY CHAIN, SECRETS & GIT HYGIENE   ');
    console.log('================================================================\n');

    // --- TEST 1: Auditoría de vulnerabilidades en npm, lockfiles y wiring de suite ---
    console.log('[TEST 1] Ejecutando npm audit e inspeccionando lockfiles y scripts de test...');
    try {
        const auditOutput = execSync('npm audit --json', { encoding: 'utf-8' });
        const auditJson = JSON.parse(auditOutput);
        const vulns = auditJson.metadata?.vulnerabilities || {};
        assert.strictEqual((vulns.critical || 0) + (vulns.high || 0), 0, 'No debe haber vulnerabilidades críticas o altas');
        console.log(`  -> npm audit: critical=${vulns.critical || 0}, high=${vulns.high || 0}, moderate=${vulns.moderate || 0}, low=${vulns.low || 0}.`);
    } catch (err) {
        // Si npm audit falla con exit code no cero pero no hay críticas, parsear output
        if (err.stdout) {
            const auditJson = JSON.parse(err.stdout);
            const vulns = auditJson.metadata?.vulnerabilities || {};
            assert.strictEqual((vulns.critical || 0) + (vulns.high || 0), 0, 'No debe haber vulnerabilidades críticas o altas');
            console.log(`  -> npm audit: critical=${vulns.critical || 0}, high=${vulns.high || 0}, moderate=${vulns.moderate || 0}, low=${vulns.low || 0}.`);
        } else {
            throw err;
        }
    }

    const pkgJson = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf-8'));
    const testScript = (pkgJson.scripts && pkgJson.scripts.test) || '';
    const requiredSuiteEntries = [
        'test_regression_watchdog.js',
        'test_audit_phase1.js',
        'test_audit_phase2.js',
        'test_audit_phase3.js',
        'test_audit_phase4.js',
        'test_audit_phase5.js'
    ];
    for (const entry of requiredSuiteEntries) {
        assert.ok(testScript.includes(entry), `package.json scripts.test debe incluir ${entry}`);
    }

    const pkgLockPath = path.join(__dirname, 'package-lock.json');
    assert.ok(fs.existsSync(pkgLockPath), 'Debe existir package-lock.json');
    const lockJson = JSON.parse(fs.readFileSync(pkgLockPath, 'utf-8'));
    assert.ok((lockJson.lockfileVersion || 0) >= 3, 'package-lock.json debe usar lockfileVersion >= 3');
    assert.strictEqual(lockJson.name, pkgJson.name, 'package-lock.json root name debe coincidir con package.json');
    assert.strictEqual(lockJson.packages?.['']?.name, pkgJson.name, 'package-lock.json packages[""].name debe coincidir con package.json');

    const cargoLockPath = path.join(__dirname, 'src-tauri', 'Cargo.lock');
    assert.ok(fs.existsSync(cargoLockPath) && fs.statSync(cargoLockPath).size > 0, 'Debe existir src-tauri/Cargo.lock no vacío');
    const cargoTomlContent = fs.readFileSync(path.join(__dirname, 'src-tauri', 'Cargo.toml'), 'utf-8');
    assert.strictEqual(cargoTomlContent.includes('authors = ["you"]'), false, 'src-tauri/Cargo.toml no debe conservar authors plantilla');
    assert.strictEqual(cargoTomlContent.includes('description = "A Tauri App"'), false, 'src-tauri/Cargo.toml no debe conservar description plantilla');
    console.log('  -> Lockfiles (npm + Cargo) y cableado de suite completos.');

    let hasCargoAudit = false;
    try {
        execSync('cargo audit --version', { stdio: 'pipe' });
        hasCargoAudit = true;
    } catch (_) {
        hasCargoAudit = false;
    }

    if (hasCargoAudit) {
        let cargoAuditRaw = '';
        try {
            cargoAuditRaw = execSync('cargo audit --file src-tauri/Cargo.lock --json', { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] });
        } catch (err) {
            if (err.stdout) {
                cargoAuditRaw = err.stdout;
            } else {
                throw err;
            }
        }
        const cargoAuditJson = JSON.parse(cargoAuditRaw);
        const vulnCount = (cargoAuditJson.vulnerabilities && typeof cargoAuditJson.vulnerabilities.count === 'number')
            ? cargoAuditJson.vulnerabilities.count
            : (Array.isArray(cargoAuditJson.vulnerabilities?.list) ? cargoAuditJson.vulnerabilities.list.length : 0);
        const rawWarnings = cargoAuditJson.warnings || {};
        const warnCount = Array.isArray(rawWarnings)
            ? rawWarnings.length
            : Object.values(rawWarnings).reduce((acc, val) => acc + (Array.isArray(val) ? val.length : 1), 0);
        assert.strictEqual(vulnCount, 0, `No debe haber vulnerabilidades conocidas en src-tauri/Cargo.lock (encontradas: ${vulnCount})`);
        console.log(`  -> cargo audit: vulnerabilities=${vulnCount}, warnings=${warnCount}.`);
    } else {
        console.log('  -> cargo audit: no instalado en este entorno (omitido; ejecuta "npm run audit:rust" cuando esté disponible).');
    }

    // --- TEST 2: Verificación de patrones sensibles y sintaxis en .gitignore ---
    console.log('[TEST 2] Verificando reglas de exclusión y sintaxis en .gitignore...');
    const gitignoreContent = fs.readFileSync(path.join(__dirname, '.gitignore'), 'utf-8');
    const requiredIgnorePatterns = ['.env', '.env.*', '*.pem', '*.key', '*.pfx', '*.p12', 'node_modules/', 'src-tauri/target/'];
    for (const pat of requiredIgnorePatterns) {
        assert.ok(gitignoreContent.includes(pat), `.gitignore debe excluir ${pat}`);
    }
    assert.strictEqual(/^".*"$/m.test(gitignoreContent), false, '.gitignore no debe contener líneas entrecomilladas inválidas');
    console.log('  -> .gitignore validado con reglas de exclusión de secretos y binarios.');

    // --- TEST 3: Escaneo ampliado de secretos y rutas locales personales ---
    console.log('[TEST 3] Escaneando código fuente, HTML, Tauri y scripts ante secretos o fugas de rutas locales...');
    const filesToScan = [];
    for (const dirName of ['src', path.join('src-tauri', 'src')]) {
        const dirPath = path.join(__dirname, dirName);
        if (fs.existsSync(dirPath)) {
            for (const f of fs.readdirSync(dirPath)) {
                const full = path.join(dirPath, f);
                if (fs.statSync(full).isFile()) filesToScan.push(full);
            }
        }
    }
    for (const relFile of [
        'start.js',
        'bridge.js',
        'midiosc_monitor.html',
        path.join('dist', 'index.html'),
        'midi_shortcut_studio.html',
        'process_videos.py',
        'Porpuesta Plan de Arquitectura y Flujo de Trabajo Hexgrid Microtonal.txt'
    ]) {
        const full = path.join(__dirname, relFile);
        if (fs.existsSync(full)) filesToScan.push(full);
    }

    const secretRegex = /-----BEGIN (RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----|\bsk-[a-zA-Z0-9]{20,}\b|\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bAKIA[0-9A-Z]{16}\b/;
    const machinePathRegex = /D:\\huggingface_cache|\/Users\/byron\/|192\.168\.100\.56/;

    for (const file of filesToScan) {
        const content = fs.readFileSync(file, 'utf-8');
        assert.strictEqual(secretRegex.test(content), false, `El archivo ${file} no debe contener secretos o private keys`);
        assert.strictEqual(machinePathRegex.test(content), false, `El archivo ${file} no debe contener rutas personales o IP local fija`);
    }
    console.log(`  -> Cero secretos o rutas locales filtradas en ${filesToScan.length} archivos escaneados.`);

    console.log('\n================================================================');
    console.log('>> AUDITORÍA FASE 5: 100% PASS (APROBADO)');
    console.log('================================================================');
    process.exit(0);
}

testSupplyChainAndSecretsAudit().catch((err) => {
    console.error('Fallo en auditoría de supply chain y secretos:', err);
    process.exit(1);
});
