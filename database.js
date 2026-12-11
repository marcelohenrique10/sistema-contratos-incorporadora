require('dotenv').config();
const { Database } = require('node-sqlite3-wasm');
const path = require('path');
const fs = require('fs');

// Remove stale lock left by a previous crashed process
const caminhos = require('./caminhos');
caminhos.garantirPastas();

const lockPath = caminhos.BANCO + '.lock';
try { fs.rmSync(lockPath, { recursive: true, force: true }); } catch (_) {}

// Disco recém-montado começa vazio. Em vez de nascer um banco com os dados de
// exemplo escritos abaixo, parte da cópia versionada no repositório — o mesmo
// conteúdo que o sistema mostrava antes do disco.
//
// Acontece uma vez só: depois que o arquivo existe no disco, o do repositório
// não é mais lido. É isso que faz uma publicação deixar de apagar os dados.
if (caminhos.BANCO !== caminhos.SEMENTE && !fs.existsSync(caminhos.BANCO) && fs.existsSync(caminhos.SEMENTE)) {
  fs.copyFileSync(caminhos.SEMENTE, caminhos.BANCO);
  console.log(`Banco novo em ${caminhos.BANCO}, copiado de ${caminhos.SEMENTE}.`);
}

const db = new Database(caminhos.BANCO);

// No node-sqlite3-wasm, Statement.get() lê a primeira linha e deixa a consulta
// parada no meio. Como o sistema inteiro usa db.prepare(...).get() sem
// finalize, sempre havia uma consulta "em andamento" — o que mantém uma leitura
// do banco aberta para sempre e faz o SQLite recusar VACUUM e DETACH (o backup
// e a restauração tropeçaram nisso). Reiniciar a consulta depois de ler a
// linha resolve em um lugar só; a mesma consulta preparada continua reutilizável.
const amostra = db.prepare('SELECT 1');
const Statement = amostra.constructor;
amostra.finalize();
const getOriginal = Statement.prototype.get;
Statement.prototype.get = function (...args) {
  try {
    return getOriginal.apply(this, args);
  } finally {
    if (!this.isFinalized) this._reset();
  }
};

db.exec(`
  CREATE TABLE IF NOT EXISTS empreendimentos (
    id TEXT PRIMARY KEY,
    nome TEXT NOT NULL,
    endereco TEXT,
    status TEXT DEFAULT 'ativo',
    descricao TEXT,
    memorialLink TEXT,
    plantaLink TEXT,
    tabelaVendaLink TEXT
  );

  CREATE TABLE IF NOT EXISTS clientes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nome TEXT NOT NULL,
    cpfCnpj TEXT,
    telefone TEXT,
    email TEXT,
    tipo TEXT DEFAULT 'Comprador',
    observacoes TEXT,
    empreendimentoId TEXT,
    unidadeId INTEGER,
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS unidades (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    empreendimentoId TEXT,
    numero TEXT NOT NULL,
    pavimento TEXT,
    tipologia TEXT,
    metragem TEXT,
    status TEXT DEFAULT 'livre',
    clienteId INTEGER
  );

  CREATE TABLE IF NOT EXISTS contratos (
    id TEXT PRIMARY KEY,
    nome TEXT NOT NULL,
    categoria TEXT,
    descricao TEXT,
    formLink TEXT DEFAULT '#',
    status TEXT DEFAULT 'disponivel',
    empreendimentoId TEXT,
    unidadeId INTEGER,
    clienteId INTEGER,
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS financeiro (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    empreendimentoId TEXT,
    categoria TEXT,
    tipo TEXT,
    valor REAL,
    data TEXT,
    observacao TEXT,
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS documentos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tipo TEXT,
    nome TEXT,
    empreendimentoId TEXT,
    unidadeId INTEGER,
    clienteId INTEGER,
    caminho TEXT,
    data TEXT
  );

  CREATE TABLE IF NOT EXISTS usuarios (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nome TEXT NOT NULL,
    login TEXT NOT NULL UNIQUE,
    senhaHash TEXT NOT NULL,
    papel TEXT NOT NULL DEFAULT 'corretor',
    ativo INTEGER NOT NULL DEFAULT 1,
    created_at TEXT DEFAULT (datetime('now'))
  );
`);

// Registro das respostas que chegavam do Google Forms pelo n8n. A entrada foi
// aposentada (o formulário agora é interno), e cada linha guardava o payload
// inteiro, com CPF, RG e endereço do comprador. Sai do banco, não só do código.
db.exec('DROP TABLE IF EXISTS webhook_logs');

// Dados da SPE do empreendimento: cada um é uma sociedade própria, com CNPJ
// próprio, e aparece como VENDEDORA nos contratos. Adicionadas depois da
// criação original da tabela, por isso via ALTER.
const colunasEmpreendimento = db.prepare('PRAGMA table_info(empreendimentos)').all().map((c) => c.name);

[
  'razaoSocial',
  'cnpj',
  'socioAdmin',
  'email',
  'cep'
].forEach((coluna) => {
  if (!colunasEmpreendimento.includes(coluna)) {
    db.exec(`ALTER TABLE empreendimentos ADD COLUMN ${coluna} TEXT`);
  }
});

// Lançamentos gerados a partir das parcelas de um contrato nascem como
// "previsto" — o dinheiro ainda não entrou. contratoId permite regerar o
// cronograma sem duplicar.
const colunasFinanceiro = db.prepare('PRAGMA table_info(financeiro)').all().map((c) => c.name);

if (!colunasFinanceiro.includes('status')) {
  db.exec("ALTER TABLE financeiro ADD COLUMN status TEXT DEFAULT 'recebido'");
}
if (!colunasFinanceiro.includes('contratoId')) {
  db.exec('ALTER TABLE financeiro ADD COLUMN contratoId TEXT');
}
// Quando o recebimento foi confirmado. Guardar a data permite distinguir
// "recebeu no prazo" de "recebeu atrasado" depois.
if (!colunasFinanceiro.includes('dataRecebimento')) {
  db.exec('ALTER TABLE financeiro ADD COLUMN dataRecebimento TEXT');
}

// Só o empreendimento não identifica o pagamento: quem pagou e por qual
// unidade. Guardamos no lançamento (e não só via contrato) porque o
// financeiro registra o que valia na hora — trocar o cliente da unidade
// depois não deve reescrever o histórico de recebimentos.
if (!colunasFinanceiro.includes('unidadeId')) {
  db.exec('ALTER TABLE financeiro ADD COLUMN unidadeId INTEGER');
}
if (!colunasFinanceiro.includes('clienteId')) {
  db.exec('ALTER TABLE financeiro ADD COLUMN clienteId INTEGER');
}

// Lançamentos antigos vieram de contratos que já sabem unidade e cliente.
// Preenche só onde ainda está vazio, para não desfazer ajuste manual.
db.exec(`
  UPDATE financeiro SET
    unidadeId = COALESCE(unidadeId, (SELECT c.unidadeId FROM contratos c WHERE c.id = financeiro.contratoId)),
    clienteId = COALESCE(clienteId, (SELECT c.clienteId FROM contratos c WHERE c.id = financeiro.contratoId))
  WHERE contratoId IS NOT NULL AND (unidadeId IS NULL OR clienteId IS NULL)
`);

// Distingue o que o sistema gerou do que alguém enviou de fora.
const colunasDocumentos = db.prepare('PRAGMA table_info(documentos)').all().map((c) => c.name);
if (!colunasDocumentos.includes('origem')) {
  db.exec("ALTER TABLE documentos ADD COLUMN origem TEXT DEFAULT 'gerado'");
}
if (!colunasDocumentos.includes('nomeOriginal')) {
  db.exec('ALTER TABLE documentos ADD COLUMN nomeOriginal TEXT');
}
// Qual contrato este arquivo satisfaz. Sem isso, a tela de Contratos não tem
// como mostrar o documento de cada item da operação.
if (!colunasDocumentos.includes('contratoId')) {
  db.exec('ALTER TABLE documentos ADD COLUMN contratoId TEXT');
}
// Quais campos do modelo ficaram em branco neste documento, em JSON. Guardar
// permite responder a verdade quando a mesma resposta é reprocessada — sem
// isso o aviso sairia dizendo "nenhum campo em branco" sem ter conferido.
if (!colunasDocumentos.includes('camposSemValor')) {
  db.exec('ALTER TABLE documentos ADD COLUMN camposSemValor TEXT');
}
// Quem gerou ou anexou o documento (id em usuarios). A tela de Contratos
// mostra o nome e o papel ao lado de cada arquivo. Documentos de antes de
// 17/11/2026 ficam sem, e a tela diz só "gerado pelo sistema".
if (!colunasDocumentos.includes('usuarioId')) {
  db.exec('ALTER TABLE documentos ADD COLUMN usuarioId INTEGER');
}

// Quem cadastrou o cliente. O corretor vê a lista inteira, mas telefone e
// e-mail só dos que ele mesmo trouxe — carteira de um é ativo do outro.
const colunasClientes = db.prepare('PRAGMA table_info(clientes)').all().map((c) => c.name);
if (!colunasClientes.includes('criadoPor')) {
  db.exec('ALTER TABLE clientes ADD COLUMN criadoPor INTEGER');
}

// Qualificação completa do comprador e do cônjuge.
//
// O formulário sempre coletou isto, o contrato sempre usou — mas só o arquivo
// gerado guardava. Meses depois, na hora da quitação ou do distrato, não havia
// de onde tirar. Agora a emissão grava junto com o documento, e os documentos
// de encerramento nascem sem precisar de formulário nenhum.
[
  'nacionalidade', 'estadoCivil', 'profissao', 'rg', 'orgaoEmissorRg', 'endereco', 'cep',
  'conjugeNome', 'conjugeCpf', 'conjugeRg', 'conjugeOrgaoEmissorRg',
  'conjugeNacionalidade', 'conjugeProfissao', 'conjugeEstadoCivil', 'conjugeEmail'
].forEach((coluna) => {
  if (!colunasClientes.includes(coluna)) {
    db.exec(`ALTER TABLE clientes ADD COLUMN ${coluna} TEXT`);
  }
});

// Cada vez que o formulário interno gera documentos, guardamos o que foi
// preenchido e o que saiu. Serve a duas coisas: reabrir o formulário já
// preenchido (corrigir um valor não exige redigitar a venda inteira) e responder,
// meses depois, quem emitiu o quê e com quais dados.
db.exec(`
  CREATE TABLE IF NOT EXISTS emissoes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    clienteId INTEGER NOT NULL,
    unidadeId INTEGER,
    usuarioId INTEGER,
    dados TEXT,
    resultado TEXT,
    criadoEm TEXT DEFAULT (datetime('now'))
  )
`);

// Características da unidade que o contrato imprime.
//
// Até aqui vagas, áreas, fração ideal e planta eram redigitadas a cada
// contrato, no formulário. Mas são propriedades da UNIDADE, não da negociação:
// cadastradas uma vez, o formulário interno só as confere.
[
  'tipoImovel', 'vagasGaragem', 'numerosVagas', 'areaPrivativa',
  'areaConstrucao', 'fracaoIdeal', 'descricaoPlanta'
].forEach((coluna) => {
  const atuais = db.prepare('PRAGMA table_info(unidades)').all().map((c) => c.name);
  if (!atuais.includes(coluna)) db.exec(`ALTER TABLE unidades ADD COLUMN ${coluna} TEXT`);
});

// Quem reservou a unidade e quando. Sem isso, "quem chegou primeiro" — que é
// disputa de comissão — não tem resposta.
const colunasUnidades = db.prepare('PRAGMA table_info(unidades)').all().map((c) => c.name);
if (!colunasUnidades.includes('reservadoPor')) {
  db.exec('ALTER TABLE unidades ADD COLUMN reservadoPor INTEGER');
}
if (!colunasUnidades.includes('reservadoEm')) {
  db.exec('ALTER TABLE unidades ADD COLUMN reservadoEm TEXT');
}

// Dados que o Termo de Quitação e o Distrato pedem e que antes viviam
// escritos dentro dos modelos. Trazer para o cadastro é o que permite ter um
// segundo empreendimento sem que o documento saia com a conta bancária do
// primeiro.
const colunasEmpreendimentos = db.prepare('PRAGMA table_info(empreendimentos)').all().map((c) => c.name);
[
  'nomeFantasia', 'telefone', 'site',
  // Conta vinculada ao empreendimento, citada nos termos
  'banco', 'agencia', 'conta', 'pix',
  // Qualificação do sócio administrador que assina
  'socioAdminCpf', 'socioAdminRg', 'socioAdminEndereco',
  // Item II do Quadro Resumo e cláusula 3 do contrato de compra e venda: dados
  // da incorporação, iguais para todas as unidades. O modelo trazia os de um
  // contrato real escritos fixos.
  'registroIncorporacao', 'patrimonioAfetacao', 'enderecoImovel', 'alvaraConstrucao',
  'dataEntrega', 'dataOrcamento', 'tipoPadronizado', 'areasSubRogadas'
].forEach((coluna) => {
  if (!colunasEmpreendimentos.includes(coluna)) {
    db.exec(`ALTER TABLE empreendimentos ADD COLUMN ${coluna} TEXT`);
  }
});

// Para onde vai o aviso de contrato pronto. No uso normal o login já é o
// e-mail, e esta coluna fica vazia; ela existe para os logins que não são
// endereço — o `admin` criado na primeira subida, por exemplo.
const colunasUsuarios = db.prepare('PRAGMA table_info(usuarios)').all().map((c) => c.name);
if (!colunasUsuarios.includes('email')) {
  db.exec('ALTER TABLE usuarios ADD COLUMN email TEXT');
}

// Primeiro administrador. Reaproveita a senha que já estava em uso para
// ninguém ficar de fora do sistema depois da migração.
if (db.prepare('SELECT COUNT(*) as n FROM usuarios').get().n === 0) {
  const crypto = require('crypto');
  const senha = process.env.APP_SENHA;

  if (senha) {
    const sal = crypto.randomBytes(16).toString('hex');
    const hash = `${sal}:${crypto.scryptSync(senha, sal, 64).toString('hex')}`;
    const login = (process.env.APP_ADMIN_LOGIN || 'admin').trim().toLowerCase();
    // O login padrão ("admin") não é endereço, então o aviso de contrato
    // pronto não teria para onde cair quando o responsável não é reconhecido.
    const email = (process.env.APP_ADMIN_EMAIL || '').trim().toLowerCase() || null;

    db.prepare(
      "INSERT INTO usuarios (nome, login, email, senhaHash, papel, ativo) VALUES (?, ?, ?, ?, 'admin', 1)"
    ).run(['Administrador', login, email, hash]);

    console.log(`Usuário administrador criado: login "${login}", com a senha de APP_SENHA.`);
  } else {
    console.warn('Nenhum usuário existe e APP_SENHA não está definido — ninguém consegue entrar.');
  }
}

// Dados de exemplo (clientes, unidades, contratos, financeiro e documentos
// fictícios) só entram num banco que nasceu sem NADA — nem empreendimento.
//
// Antes, cada tabela vazia era preenchida sozinha. Com o banco limpo de
// produção (só o Residencial Mirante e as unidades, sem cliente), a primeira subida no
// Render recriaria "João Silva" e os contratos de mentira. E apagar o último
// cliente de verdade faria os de exemplo voltarem no próximo reinício.
const bancoSemNada = db.prepare('SELECT COUNT(*) as n FROM empreendimentos').get().n === 0;
const semear = (tabela) => bancoSemNada && db.prepare(`SELECT COUNT(*) as n FROM ${tabela}`).get().n === 0;

// Seed empreendimentos
if (bancoSemNada) {
  const ins = db.prepare(
    'INSERT INTO empreendimentos (id, nome, endereco, status, descricao, memorialLink, plantaLink, tabelaVendaLink) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  );
  ins.run(['mirante', 'Residencial Mirante', 'Campinas/SP', 'ativo', 'Empreendimento residencial com unidades e lojas.', '#', '#', '#']);
  ins.run(['reserva-verde', 'Reserva Verde', 'Vitória/ES', 'em_planejamento', 'Empreendimento em fase inicial de estruturação.', '#', '#', '#']);
}

// Seed clientes
if (semear('clientes')) {
  const ins = db.prepare(
    'INSERT INTO clientes (id, nome, cpfCnpj, telefone, email, tipo, observacoes, empreendimentoId, unidadeId) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  ins.run([1, 'João Silva', '123.456.789-00', '(27) 99999-9999', 'joao@email.com', 'Comprador', '', 'mirante', 2]);
  ins.run([2, 'Maria Souza', '987.654.321-00', '(27) 98888-8888', 'maria@email.com', 'Investidor', '', 'reserva-verde', null]);
}

// Seed unidades
if (semear('unidades')) {
  const ins = db.prepare(
    'INSERT INTO unidades (id, empreendimentoId, numero, pavimento, tipologia, metragem, status, clienteId) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  );
  ins.run([1, 'mirante', '1101', '11º', 'Cobertura Duplex', '177,73 m²', 'livre', null]);
  ins.run([2, 'mirante', '1001', '10º', '3Q', '97,05 m²', 'vendido', 1]);
  ins.run([3, 'mirante', '1002', '10º', '3Q', '93,89 m²', 'negociacao', null]);
  ins.run([4, 'mirante', '901', '9º', '2Q', '82,10 m²', 'livre', null]);
  ins.run([5, 'mirante', '902', '9º', '2Q', '80,25 m²', 'permutado', null]);
  ins.run([6, 'reserva-verde', '201', '2º', '2Q', '68,00 m²', 'livre', null]);
  ins.run([7, 'reserva-verde', '202', '2º', '2Q', '68,00 m²', 'negociacao', null]);
  ins.run([8, 'reserva-verde', '301', '3º', '3Q', '89,50 m²', 'livre', null]);
}

// Seed contratos
if (semear('contratos')) {
  const ins = db.prepare(
    'INSERT INTO contratos (id, nome, categoria, descricao, formLink, status, empreendimentoId, unidadeId, clienteId) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  ins.run(['promessa-compra-venda', 'Contrato de Promessa de Compra e Venda', 'Compra e venda', 'Contrato principal da venda da unidade.', '#', 'disponivel', 'mirante', 2, 1]);
  ins.run(['anexo-compra-venda', 'Anexo ao Contrato de Promessa de Compra e Venda', 'Anexo', 'Declaração e termo de ciência.', '#', 'em_preenchimento', 'mirante', 2, 1]);
  ins.run(['termo-outorga', 'Termo de Anuência com Outorga de Poderes', 'Termo', 'Documento de anuência e outorga.', '#', 'gerado', 'mirante', 2, 1]);
  ins.run(['termo-emprestimo', 'Termo de Ciência e Anuência para Empréstimo', 'Termo', 'Documento relacionado ao financiamento da produção.', '#', 'pendente', 'mirante', 2, 1]);
  ins.run(['permuta', 'Contrato de Permuta', 'Permuta', 'Permuta de terreno por unidades futuras.', '#', 'disponivel', 'reserva-verde', null, 2]);
}

// Seed financeiro
if (semear('financeiro')) {
  const ins = db.prepare(
    'INSERT INTO financeiro (id, empreendimentoId, categoria, tipo, valor, data, observacao) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  ins.run([1, 'mirante', 'Venda', 'entrada', 53000, '2026-04-20', 'Sinal da unidade 1001']);
  ins.run([2, 'mirante', 'Obra', 'saida', 12000, '2026-04-18', 'Pagamento de fornecedor']);
  ins.run([3, 'mirante', 'Venda', 'entrada', 10000, '2026-04-25', 'Parcela mensal da unidade 1001']);
  ins.run([4, 'reserva-verde', 'Projeto', 'saida', 8000, '2026-04-22', 'Serviços iniciais de arquitetura']);
  ins.run([5, 'reserva-verde', 'Reserva', 'entrada', 15000, '2026-04-26', 'Reserva de unidade 202']);
}

// Seed documentos
if (semear('documentos')) {
  const ins = db.prepare(
    'INSERT INTO documentos (id, tipo, nome, empreendimentoId, unidadeId, clienteId, caminho, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  );
  ins.run([1, 'contrato', 'Contrato Promessa - Unidade 1001', 'mirante', 2, 1, '/storage/documentos/mirante/contratos/contrato-1001.pdf', '2026-04-26']);
  ins.run([2, 'termo', 'Termo de Anuência', 'mirante', 2, 1, '/storage/documentos/mirante/termos/termo-1001.pdf', '2026-04-26']);
}

module.exports = db;
