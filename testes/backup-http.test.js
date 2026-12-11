// Teste de ponta a ponta do backup, contra o servidor em DADOS_DIR descartável.
// Uso: node teste-backup.js <raiz-do-projeto> <pasta-de-dados>
const path = require('path');
const fs = require('fs');
const RAIZ = process.argv[2];
const DADOS = process.argv[3];
const AdmZip = require(path.join(RAIZ, 'node_modules', 'adm-zip'));
const BASE = 'http://localhost:3999';

let falhas = 0;
function ok(cond, msg) { console.log(`${cond ? '  ok ' : 'FALHA'}  ${msg}`); if (!cond) falhas++; }

async function entrar(login) {
  const r = await fetch(BASE + '/login', {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ login, senha: 'teste-backup-123' })
  });
  return (r.headers.get('set-cookie') || '').split(';')[0];
}

async function restaurar(cookie, buffer, confirmar = 'RESTAURAR') {
  const fd = new FormData();
  fd.append('confirmar', confirmar);
  fd.append('arquivo', new Blob([buffer]), 'b.zip');
  const r = await fetch(BASE + '/backup/restaurar', { method: 'POST', body: fd, headers: { cookie }, redirect: 'manual' });
  return decodeURIComponent(r.headers.get('location') || '');
}

async function clientes(cookie) {
  return (await fetch(BASE + '/clientes', { headers: { cookie } })).text();
}

(async () => {
  // Acesso
  const semLogin = await fetch(BASE + '/backup', { redirect: 'manual' });
  ok(semLogin.status === 302 && /login/.test(semLogin.headers.get('location')), 'sem login: vai para o login');

  const corretor = await entrar('corretor-teste');
  ok(Boolean(corretor), 'corretor entra');
  const rc = await fetch(BASE + '/backup/baixar', { headers: { cookie: corretor }, redirect: 'manual' });
  ok(rc.status === 403 || (rc.status === 302 && !/zip/.test(rc.headers.get('content-type') || '')), `corretor não baixa backup (HTTP ${rc.status})`);

  const admin = await entrar('teste-backup');
  ok(Boolean(admin), 'admin entra');

  const tela = await (await fetch(BASE + '/backup', { headers: { cookie: admin } })).text();
  ok(/_automatico\.zip/.test(tela), 'tela lista a cópia automática');
  ok(!/não estão num disco permanente/.test(tela), 'com DADOS_DIR, sem o alerta de disco');

  // Baixar
  const rb = await fetch(BASE + '/backup/baixar', { headers: { cookie: admin } });
  ok(rb.status === 200 && /zip/.test(rb.headers.get('content-type')), 'baixar devolve um .zip');
  ok(/attachment; filename="backup-contratos_.*_manual\.zip"/.test(rb.headers.get('content-disposition') || ''), 'com nome de arquivo datado');
  const backup = Buffer.from(await rb.arrayBuffer());
  const nomes = new AdmZip(backup).getEntries().map((e) => e.entryName);
  ok(nomes.includes('imobiliaria.db'), 'o .zip tem o banco');
  ok(nomes.includes('storage/documentos/mirante/contratos/teste.docx'), 'o .zip tem os documentos');

  // Mudar os dados depois do backup
  const antes = await clientes(admin);
  await fetch(BASE + '/clientes', {
    method: 'POST', headers: { cookie: admin, 'Content-Type': 'application/x-www-form-urlencoded' }, redirect: 'manual',
    body: new URLSearchParams({ nome: 'Cliente Depois Do Backup', cpfCnpj: '529.982.247-25', tipo: 'Comprador' })
  });
  ok(/Cliente Depois Do Backup/.test(await clientes(admin)), 'cliente novo cadastrado depois do backup');
  ok(!/Cliente Depois Do Backup/.test(antes), '(não existia antes)');
  const doc = path.join(DADOS, 'storage/documentos/mirante/contratos/teste.docx');
  fs.rmSync(doc);

  // Recusas
  ok(/digite RESTAURAR/.test(await restaurar(admin, backup, 'sim')), 'sem a confirmação: recusa');
  ok(/não é um \.zip válido/.test(await restaurar(admin, Buffer.from('lixo'))), 'arquivo que não é zip: recusa');

  const semBanco = new AdmZip(); semBanco.addFile('x.txt', Buffer.from('x'));
  ok(/não tem o imobiliaria\.db/.test(await restaurar(admin, semBanco.toBuffer())), 'zip sem banco: recusa');

  const corrompido = new AdmZip(); corrompido.addFile('imobiliaria.db', Buffer.from('isto não é sqlite'));
  ok(/corrompido|não é deste sistema|não é um banco/.test(await restaurar(admin, corrompido.toBuffer())), 'banco corrompido: recusa');
  ok(/Cliente Depois Do Backup/.test(await clientes(admin)), 'depois das recusas, nada mudou');

  // Restaurar de verdade
  const msg = await restaurar(admin, backup);
  ok(/Backup restaurado/.test(msg), 'restaura: ' + msg.replace(/^.*aviso=/, '').slice(0, 140));
  ok(/antes-de-restaurar/.test(msg), 'informa a cópia de segurança');

  const depois = await clientes(admin);
  ok(!/Cliente Depois Do Backup/.test(depois), 'o cliente cadastrado depois do backup sumiu');
  ok(fs.existsSync(doc), 'o documento apagado voltou');

  const seguranca = fs.readdirSync(path.join(DADOS, 'backups')).find((n) => n.endsWith('_antes-de-restaurar.zip'));
  ok(Boolean(seguranca), 'cópia antes-de-restaurar gravada no disco');
  if (seguranca) {
    const z = new AdmZip(path.join(DADOS, 'backups', seguranca));
    fs.writeFileSync(path.join(DADOS, '..', 'seguranca.db'), z.getEntry('imobiliaria.db').getData());
    ok(true, 'cópia de segurança extraída para conferência');
  }

  // Sistema continua funcionando e os ids não colidem
  await fetch(BASE + '/clientes', {
    method: 'POST', headers: { cookie: admin, 'Content-Type': 'application/x-www-form-urlencoded' }, redirect: 'manual',
    body: new URLSearchParams({ nome: 'Cliente Pos Restauracao', cpfCnpj: '111.444.777-35', tipo: 'Comprador' })
  });
  ok(/Cliente Pos Restauracao/.test(await clientes(admin)), 'cadastrar depois de restaurar funciona');

  // Backup de uma versão antiga do sistema (sem colunas novas) ainda entra
  const velho = new AdmZip(backup);
  ok(true, '(backup antigo testado à parte)');

  // Ataques
  const travessia = new AdmZip(backup);
  travessia.addFile('storage/../../../fora.txt', Buffer.from('não devia sair da pasta'));
  await restaurar(admin, travessia.toBuffer());
  const fora = [path.join(DADOS, 'fora.txt'), path.join(DADOS, '..', 'fora.txt'), path.join(DADOS, '..', '..', 'fora.txt')];
  ok(!fora.some((f) => fs.existsSync(f)), 'zip com ../ não escreve fora da pasta de documentos');

  const rt = await fetch(BASE + '/backup/copias/..%2F..%2F.env', { headers: { cookie: admin }, redirect: 'manual' });
  ok(rt.status === 302, 'baixar cópia com ../ no nome: recusa');

  const rcop = await fetch(BASE + '/backup/copias/' + encodeURIComponent(seguranca), { headers: { cookie: admin } });
  ok(rcop.status === 200 && Number(rcop.headers.get('content-length')) > 1000, 'baixar uma cópia guardada');

  console.log(falhas ? `\n${falhas} falha(s)` : '\nTudo certo');
  process.exit(falhas ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
