// Roda as suítes que não precisam de servidor à parte, cada uma num banco e
// numa pasta de documentos descartáveis (cópias do banco de demonstração).
// Uso: npm test
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SUITES = ['aviso.test.js', 'contrato.test.js', 'formulario-e2e.test.js'];
const DEMO = path.join(__dirname, 'dados', 'banco-demo.db');

let falhou = false;
for (const suite of SUITES) {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'contratos-teste-'));
  const banco = path.join(pasta, 'imobiliaria.db');
  fs.copyFileSync(DEMO, banco);
  console.log(`\n=== ${suite}`);
  const r = spawnSync(process.execPath, [path.join(__dirname, suite)], {
    stdio: 'inherit',
    env: {
      ...process.env,
      DB_PATH: banco,
      STORAGE_DIR: path.join(pasta, 'storage'),
      SESSION_SECRET: process.env.SESSION_SECRET || 'segredo-so-para-teste',
      APP_SENHA: process.env.APP_SENHA || 'senha-so-para-teste'
    }
  });
  if (r.status !== 0) falhou = true;
  fs.rmSync(pasta, { recursive: true, force: true });
}
process.exit(falhou ? 1 : 0);
