// Testa o aviso por e-mail com um transporte que só guarda as mensagens.
// Rodar com DB_PATH e STORAGE_DIR apontando para cópias descartáveis.
const R = require('path').join(__dirname, '..') + '/';
const fs = require('fs');
const path = require('path');
const nodemailer = require(R + 'node_modules/nodemailer');
const db = require(R + 'database');
const caminhos = require(R + 'caminhos');
const aviso = require(R + 'services/aviso');

let falhas = 0;
const ok = (d, c, e) => { if (!c) falhas++; console.log((c ? '  ok  ' : ' FALHA ') + d + (!c && e ? '\n        -> ' + String(e).slice(0, 300) : '')); };

// Usuários de teste: dois admins (um sem e-mail), um corretor
db.prepare('DELETE FROM usuarios').run();
const ins = db.prepare("INSERT INTO usuarios (nome, login, email, senhaHash, papel, ativo) VALUES (?, ?, ?, 'x', ?, ?)");
ins.run(['Ana Admin', 'ana@incorporadora.example', null, 'admin', 1]);
ins.run(['Admin Genérico', 'admin', null, 'admin', 1]);
ins.run(['Bia Admin', 'bia', 'bia@incorporadora.example', 'admin', 1]);
ins.run(['Admin Inativo', 'velho@incorporadora.example', null, 'admin', 0]);
ins.run(['Carla Corretora', 'carla@incorporadora.example', null, 'corretor', 1]);
ins.run(['Sem Email', 'semEmail', null, 'corretor', 1]);
const u = (login) => db.prepare('SELECT * FROM usuarios WHERE login = ?').get(login);

// Dois documentos de verdade no storage
const pasta = path.join(caminhos.STORAGE, 'documentos', 'teste', 'contratos');
fs.mkdirSync(pasta, { recursive: true });
fs.writeFileSync(path.join(pasta, 'contrato.docx'), 'conteudo do contrato');
fs.writeFileSync(path.join(pasta, 'anexo.docx'), 'conteudo do anexo');
const gerados = [
  { tipo: 'Contrato de Promessa de Compra e Venda', arquivo: '/storage/documentos/teste/contratos/contrato.docx', camposSemValor: [] },
  { tipo: 'Anexo ao Contrato de Promessa de Compra e Venda', arquivo: '/storage/documentos/teste/contratos/anexo.docx', camposSemValor: ['UNIDADE_VAGAS'] }
];
const base = { cliente: { nome: 'João Silva' }, unidade: { numero: '902' }, empreendimento: { nome: 'Residencial Mirante' }, gerados };

// Transporte que guarda as mensagens geradas
let enviadas = [];
const guardar = nodemailer.createTransport({ streamTransport: true, buffer: true });
aviso.usarTransporte({ sendMail: async (m) => { const info = await guardar.sendMail(m); enviadas.push({ m, bruto: info.message.toString() }); return info; } });

(async () => {
  console.log('Sem configuração');
  delete process.env.SMTP_USUARIO; delete process.env.SMTP_SENHA;
  let r = await aviso.avisarContratoGerado({ ...base, usuario: u('carla@incorporadora.example') });
  ok('não envia e diz por quê', !enviadas.length && /não está configurado/.test(r.motivo), JSON.stringify(r));

  process.env.SMTP_USUARIO = 'contato@incorporadora.example';
  process.env.SMTP_SENHA = 'abcd efgh ijkl mnop';

  console.log('\nCorretor gera');
  enviadas = [];
  r = await aviso.avisarContratoGerado({ ...base, usuario: u('carla@incorporadora.example') });
  ok('dois e-mails', enviadas.length === 2, enviadas.length);
  const [doCorretor, dosAdmins] = enviadas;
  ok('o primeiro vai para a corretora', doCorretor.m.to === 'carla@incorporadora.example', doCorretor.m.to);
  ok('o segundo vai para os admins ativos com e-mail (login ou "Recebe aviso em")',
    dosAdmins.m.to === 'ana@incorporadora.example, bia@incorporadora.example', dosAdmins.m.to);
  ok('admin sem e-mail e admin inativo ficam de fora', !/admin@|velho@/.test(dosAdmins.m.to));
  ok('remetente é a conta da incorporadora', /"Sistema de Contratos" <contato@incorporadora\.example>/.test(doCorretor.m.from));
  ok('assunto com cliente, unidade e empreendimento', doCorretor.m.subject === 'Contrato pronto — João Silva (unidade 902, Residencial Mirante)', doCorretor.m.subject);
  ok('os dois documentos anexados', doCorretor.m.attachments.length === 2);
  ok('anexo com nome legível', doCorretor.m.attachments[0].filename === 'Contrato de Promessa de Compra e Venda - João Silva.docx', doCorretor.m.attachments[0].filename);
  ok('o anexo vai de verdade na mensagem', /Content-Disposition: attachment/.test(doCorretor.bruto) && /contrato\.docx|Contrato_de_Promessa|filename/i.test(doCorretor.bruto));
  ok('o dos admins diz quem gerou', /Gerado por <strong>Carla Corretora<\/strong>/.test(dosAdmins.m.html));
  ok('o do corretor não repete "gerado por"', !/Gerado por/.test(doCorretor.m.html));
  ok('alerta de campos em branco', /1 documento\(s\) saíram com campos em branco/.test(doCorretor.m.html));
  ok('lembrete de dados pessoais', /Não encaminhe para fora da empresa/.test(doCorretor.m.text));
  ok('resultado registra os dois envios', r.enviados.length === 2 && !r.falhas.length, JSON.stringify(r));

  console.log('\nAdmin gera');
  enviadas = [];
  r = await aviso.avisarContratoGerado({ ...base, usuario: u('bia') });
  ok('a admin recebe o dela no "Recebe aviso em"', enviadas[0].m.to === 'bia@incorporadora.example', enviadas[0].m.to);
  ok('e não recebe de novo no dos administradores', enviadas[1].m.to === 'ana@incorporadora.example', enviadas[1].m.to);

  console.log('\nUsuário sem e-mail');
  enviadas = [];
  r = await aviso.avisarContratoGerado({ ...base, usuario: u('semEmail') });
  ok('os admins recebem mesmo assim', enviadas.length === 1 && /ana@/.test(enviadas[0].m.to));
  ok('a tela fica sabendo que ele não recebeu', r.falhas.some((f) => /não tem e-mail/.test(f.erro)), JSON.stringify(r));

  console.log('\nServidor de e-mail recusa');
  aviso.usarTransporte({ sendMail: async () => { throw new Error('535-5.7.8 Username and Password not accepted'); } });
  r = await aviso.avisarContratoGerado({ ...base, usuario: u('carla@incorporadora.example') });
  ok('não lança erro', true);
  ok('explica em português', r.falhas.length === 2 && r.falhas.every((f) => /recusou o usuário ou a senha de app/.test(f.erro)), JSON.stringify(r));

  console.log('\nDestino fixo (AVISO_PARA)');
  aviso.usarTransporte({ sendMail: async (m) => { const info = await guardar.sendMail(m); enviadas.push({ m, bruto: info.message.toString() }); return info; } });
  process.env.AVISO_PARA = 'contato@incorporadora.example';
  enviadas.length = 0;
  r = await aviso.avisarContratoGerado({ ...base, usuario: u('carla@incorporadora.example') });
  ok('um e-mail só', enviadas.length === 1, enviadas.length);
  ok('vai só para o endereço fixo', enviadas[0] && enviadas[0].m.to === 'contato@incorporadora.example', enviadas[0] && enviadas[0].m.to);
  ok('diz quem gerou, com o papel', enviadas[0] && /Gerado por <strong>Carla Corretora<\/strong> \(Corretor\)/.test(enviadas[0].m.html), enviadas[0] && enviadas[0].m.html);
  ok('com os anexos', enviadas[0] && enviadas[0].m.attachments.length === 2);
  ok('resultado registra o destino fixo', r.enviados.length === 1 && r.enviados[0].papel === 'destino fixo' && !r.falhas.length, JSON.stringify(r));
  enviadas.length = 0;
  r = await aviso.avisarContratoGerado({ ...base, usuario: null });
  ok('sem usuário com e-mail, sai do mesmo jeito', enviadas.length === 1 && !r.falhas.length, JSON.stringify(r));
  delete process.env.AVISO_PARA;

  console.log('\nAnexo fora do storage não vai');
  const m = aviso.montarMensagem({ para: 'x@y.com', cliente: { nome: 'X' }, gerados: [{ tipo: 'T', arquivo: '/storage/../../.env' }] });
  ok('caminho com ../ é ignorado', m.attachments.length === 0);

  console.log(falhas ? `\n${falhas} falha(s)` : '\nTudo certo');
  process.exit(falhas ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
