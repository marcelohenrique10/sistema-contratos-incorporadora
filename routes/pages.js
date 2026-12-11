const express = require('express');
const router = express.Router();
const fs = require('fs');
const path = require('path');
const db = require('../database');
const exclusao = require('../services/exclusao');
const unidades = require('../services/unidades');
const financeiro = require('../services/financeiro');
const upload = require('../services/upload');
const reservas = require('../services/reservas');
const formato = require('../services/formato');
const documentoSvc = require('../services/documento');
const encerramento = require('../services/encerramento');
const incorporacao = require('../services/incorporacao');
const caminhos = require('../caminhos');

/**
 * O que o corretor pode fazer. É lista de permissões, não de bloqueios: rota
 * nova nasce restrita ao administrador até alguém decidir o contrário. Errar
 * fechando é recuperável; errar abrindo expõe o financeiro.
 */
const CORRETOR_PODE = [
  ['GET', /^\/espelho$/],
  ['GET', /^\/clientes$/],
  ['GET', /^\/clientes\/\d+\/editar$/],
  ['GET', /^\/contratos$/],
  ['GET', /^\/documentos$/],
  ['GET', /^\/documentos\/enviar$/],
  ['GET', /^\/empreendimentos$/],
  ['GET', /^\/empreendimentos\/[\w-]+$/],

  ['POST', /^\/clientes$/],
  ['POST', /^\/clientes\/\d+$/],
  ['POST', /^\/contratos\/iniciar$/],
  ['POST', /^\/documentos\/enviar$/],
  ['POST', /^\/unidades\/\d+\/reservar$/],
  ['POST', /^\/unidades\/\d+\/liberar$/],

  // Formulário interno de contrato: é o trabalho do corretor
  ['GET', /^\/operacoes\/\d+\/(\d+|sem-unidade)\/emitir$/],
  ['POST', /^\/operacoes\/\d+\/(\d+|sem-unidade)\/emitir$/],
  ['GET', /^\/emissoes\/\d+$/],
  ['GET', /^\/api\/extenso$/]
];

router.use((req, res, next) => {
  if (!req.usuario || req.usuario.papel === 'admin') return next();

  const caminho = req.path.replace(/\/+$/, '') || '/';
  const liberado = CORRETOR_PODE.some(([metodo, padrao]) => req.method === metodo && padrao.test(caminho));

  if (liberado) return next();

  return res.status(403).render('sem-permissao', { area: req.originalUrl });
});

function criarEstruturaDocumentos(empreendimentoId) {
  const basePath = path.join(caminhos.STORAGE, 'documentos', empreendimentoId);
  const pastas = [
    basePath,
    path.join(basePath, 'contratos'),
    path.join(basePath, 'anexos'),
    path.join(basePath, 'termos')
  ];
  pastas.forEach((pasta) => {
    if (!fs.existsSync(pasta)) {
      fs.mkdirSync(pasta, { recursive: true });
    }
  });
}

const empreendimentoStatusMap = {
  ativo: 'Ativo',
  em_planejamento: 'Em planejamento',
  concluido: 'Concluído'
};

const unidadeStatusMap = {
  livre: 'Livre',
  negociacao: 'Negociação',
  vendido: 'Vendido',
  permutado: 'Permutado',
  cancelado: 'Cancelado'
};

const financeiroTipoMap = {
  entrada: 'Entrada',
  saida: 'Saída'
};

// O cadastro antigo gravava '#' quando o link não era informado, e '#' é
// verdadeiro em JavaScript — por isso o botão aparecia habilitado e não levava
// a lugar nenhum. Aqui '#' e vazio viram ausência de link.
function normalizarLink(valor) {
  const texto = String(valor || '').trim();
  if (!texto || texto === '#') return null;
  // Só aceita endereço navegável; evita javascript: e afins no href
  if (!/^https?:\/\//i.test(texto)) {
    return /^[\w.-]+\.[a-z]{2,}/i.test(texto) ? `https://${texto}` : null;
  }
  return texto;
}

function comLinksNormalizados(empreendimento) {
  return {
    ...empreendimento,
    memorialLink: normalizarLink(empreendimento.memorialLink),
    plantaLink: normalizarLink(empreendimento.plantaLink),
    tabelaVendaLink: normalizarLink(empreendimento.tabelaVendaLink)
  };
}

// Filtros da tela de Documentos. Ficam na URL (GET), para dar para voltar,
// recarregar ou mandar o link de uma busca sem perder o que foi escolhido.
function filtrosDeDocumentos(query) {
  const texto = (k) => String(query[k] || '').trim();
  return {
    busca: texto('busca').slice(0, 100),
    origem: ['gerado', 'enviado'].includes(texto('origem')) ? texto('origem') : 'todas',
    tipo: texto('tipo') || 'todos',
    empreendimento: texto('empreendimento') || 'todos',
    ordem: texto('ordem') === 'antigos' ? 'antigos' : 'recentes'
  };
}

router.get('/documentos', (req, res) => {
  const filtros = filtrosDeDocumentos(req.query);
  const condicoes = [];
  const params = [];
  if (filtros.busca) {
    // Procura no nome do documento, no do arquivo enviado e no do cliente.
    condicoes.push("(d.nome LIKE ? OR COALESCE(d.nomeOriginal, '') LIKE ? OR COALESCE(c.nome, '') LIKE ?)");
    const like = `%${filtros.busca}%`;
    params.push(like, like, like);
  }
  if (filtros.origem !== 'todas') { condicoes.push('d.origem = ?'); params.push(filtros.origem); }
  if (filtros.tipo !== 'todos') { condicoes.push('d.tipo = ?'); params.push(filtros.tipo); }
  if (filtros.empreendimento !== 'todos') { condicoes.push('d.empreendimentoId = ?'); params.push(filtros.empreendimento); }

  // A data guarda só o dia; o id desempata na ordem em que foram gravados
  // (gerar de novo cria um registro novo, que passa a ser o mais recente).
  const direcao = filtros.ordem === 'antigos' ? 'ASC' : 'DESC';
  const documentos = db.prepare(`
    SELECT d.*, COALESCE(e.nome, '-') as empreendimentoNome, COALESCE(u.numero, '-') as unidadeNumero, COALESCE(c.nome, '-') as clienteNome
    FROM documentos d
    LEFT JOIN empreendimentos e ON d.empreendimentoId = e.id
    LEFT JOIN unidades u ON d.unidadeId = u.id
    LEFT JOIN clientes c ON d.clienteId = c.id
    ${condicoes.length ? 'WHERE ' + condicoes.join(' AND ') : ''}
    ORDER BY d.data ${direcao}, d.id ${direcao}
  `).all(params).map((doc) => {
    // Os registros de exemplo apontam para arquivos que nunca existiram.
    // Só oferece download do que estiver mesmo no disco.
    const relativo = String(doc.caminho || '').replace(/^\/storage\//, '');
    const disponivel = Boolean(relativo) && fs.existsSync(path.join(caminhos.STORAGE, relativo));
    return { ...doc, disponivel };
  });
  const total = db.get('SELECT COUNT(*) AS n FROM documentos').n;
  const tipos = db.all('SELECT DISTINCT tipo FROM documentos WHERE tipo IS NOT NULL ORDER BY tipo').map((t) => t.tipo);
  const empreendimentos = db.all('SELECT id, nome FROM empreendimentos ORDER BY nome');
  res.render('documentos', { documentos, total, tipos, empreendimentos, filtros, enviado: Boolean(req.query.enviado) });
});

router.get('/', (req, res) => {
  const totalEmpreendimentos = db.prepare('SELECT COUNT(*) as n FROM empreendimentos').get().n;
  const totalClientes = db.prepare('SELECT COUNT(*) as n FROM clientes').get().n;
  const totalContratos = db.prepare('SELECT COUNT(*) as n FROM contratos').get().n;
  
  // Busca apenas lançamentos do tipo 'entrada' para remover as saídas por completo do dashboard
  const lancamentos = db.prepare("SELECT tipo, valor, status, data FROM financeiro WHERE tipo = 'entrada'")
    .all()
    .map(financeiro.enriquecer);
    
  const t = financeiro.totais(lancamentos);
  
  res.render('index', {
    totalEmpreendimentos,
    totalClientes,
    totalContratos,
    totalEntradas: t.recebido,
    totalPrevisto: t.aVencer,
    totalAtrasado: t.atrasado
  });
});

router.get('/empreendimentos', (req, res) => {
  const empreendimentos = db.prepare('SELECT * FROM empreendimentos').all();
  const empreendimentosComResumo = empreendimentos.map((empreendimento) => {
    const unidadesDoEmpreendimento = db.prepare(
      'SELECT * FROM unidades WHERE empreendimentoId = ?'
    ).all(empreendimento.id);
    return {
      ...empreendimento,
      statusLabel: empreendimentoStatusMap[empreendimento.status] || empreendimento.status,
      resumo: unidades.resumo(unidadesDoEmpreendimento)
    };
  });
  res.render('empreendimentos', { empreendimentos: empreendimentosComResumo });
});

router.post('/empreendimentos', (req, res) => {
  const { nome, endereco, status, descricao, memorialLink, plantaLink, tabelaVendaLink, razaoSocial, cnpj, socioAdmin, email, cep } = req.body;
  const id = nome
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, '-');
  db.prepare(
    'INSERT INTO empreendimentos (id, nome, endereco, status, descricao, memorialLink, plantaLink, tabelaVendaLink, razaoSocial, cnpj, socioAdmin, email, cep) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run([
    id,
    nome,
    endereco || null,
    status || 'ativo',
    descricao || null,
    (memorialLink || '').trim() || null,
    (plantaLink || '').trim() || null,
    (tabelaVendaLink || '').trim() || null,
    razaoSocial || null,
    cnpj || null,
    socioAdmin || null,
    email || null,
    cep || null
  ]);
  criarEstruturaDocumentos(id);
  res.redirect('/empreendimentos');
});

router.get('/empreendimentos/:id/editar', (req, res) => {
  const empreendimento = db.prepare('SELECT * FROM empreendimentos WHERE id = ?').get(req.params.id);
  if (!empreendimento) return res.status(404).send('Empreendimento não encontrado');
  res.render('empreendimento-editar', {
    // Aqui mostramos o valor cru, para o '#' herdado não virar link falso
    empreendimento: {
      ...empreendimento,
      memorialLink: empreendimento.memorialLink === '#' ? '' : (empreendimento.memorialLink || ''),
      plantaLink: empreendimento.plantaLink === '#' ? '' : (empreendimento.plantaLink || ''),
      tabelaVendaLink: empreendimento.tabelaVendaLink === '#' ? '' : (empreendimento.tabelaVendaLink || '')
    },
    camposIncorporacao: incorporacao.CAMPOS,
    erro: req.query.erro || null
  });
});

router.post('/empreendimentos/:id', (req, res) => {
  const { nome, endereco, status, descricao, memorialLink, plantaLink, tabelaVendaLink, razaoSocial, cnpj, socioAdmin, email, cep } = req.body;
  if (!(nome || '').trim()) {
    return res.redirect(`/empreendimentos/${req.params.id}/editar?erro=${encodeURIComponent('Informe o nome do empreendimento.')}`);
  }
  // Campos que antes viviam escritos dentro dos modelos. Trazer para cá é o
  // que permite um segundo empreendimento sem herdar a conta bancária do
  // primeiro.
  const EXTRAS = ['nomeFantasia', 'telefone', 'site', 'banco', 'agencia', 'conta', 'pix',
    'socioAdminCpf', 'socioAdminRg', 'socioAdminEndereco'];

  const colunas = ['nome', 'endereco', 'status', 'descricao', 'memorialLink', 'plantaLink',
    'tabelaVendaLink', 'razaoSocial', 'cnpj', 'socioAdmin', 'email', 'cep', ...EXTRAS];

  const valores = [
    nome,
    endereco || null,
    status || 'ativo',
    descricao || null,
    (memorialLink || '').trim() || null,
    (plantaLink || '').trim() || null,
    (tabelaVendaLink || '').trim() || null,
    razaoSocial || null,
    cnpj || null,
    socioAdmin || null,
    email || null,
    cep || null,
    ...EXTRAS.map((c) => (String(req.body[c] || '').trim() || null))
  ];

  db.prepare(`UPDATE empreendimentos SET ${colunas.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`)
    .run([...valores, req.params.id]);
  incorporacao.salvar(req.params.id, req.body);
  res.redirect(`/empreendimentos/${req.params.id}?ok=1`);
});

router.get('/empreendimentos/:id/excluir', (req, res) => {
  const empreendimento = db.prepare('SELECT * FROM empreendimentos WHERE id = ?').get(req.params.id);
  if (!empreendimento) return res.status(404).send('Empreendimento não encontrado');
  res.render('empreendimento-excluir', {
    empreendimento,
    impacto: exclusao.impactoEmpreendimento(empreendimento.id)
  });
});

router.post('/empreendimentos/:id/excluir', (req, res) => {
  exclusao.excluirEmpreendimento(req.params.id);
  res.redirect('/empreendimentos');
});

router.get('/empreendimentos/:id', (req, res) => {
  const empreendimento = db.prepare('SELECT * FROM empreendimentos WHERE id = ?').get(req.params.id);
  if (!empreendimento) {
    return res.status(404).send('Empreendimento não encontrado');
  }
  const unidadesDoEmpreendimento = db.prepare(
    'SELECT * FROM unidades WHERE empreendimentoId = ?'
  ).all(empreendimento.id).map((u) => ({ ...u, statusLabel: unidadeStatusMap[u.status] || u.status }));
  const resumo = unidades.resumo(unidadesDoEmpreendimento);
  res.render('empreendimento-detalhe', {
    empreendimento: {
      ...comLinksNormalizados(empreendimento),
      statusLabel: empreendimentoStatusMap[empreendimento.status] || empreendimento.status
    },
    unidades: unidadesDoEmpreendimento,
    resumo,
    statusMap: unidadeStatusMap,
    erro: req.query.erro || null,
    aviso: req.query.aviso || null,
    sucesso: Boolean(req.query.ok)
  });
});

// ---------- Unidades ----------
function voltarParaEmpreendimento(res, id, erro) {
  const sufixo = erro ? `?erro=${encodeURIComponent(erro)}` : '?ok=1';
  res.redirect(`/empreendimentos/${id}${sufixo}`);
}

router.post('/empreendimentos/:id/unidades', (req, res) => {
  try {
    unidades.criar({ empreendimentoId: req.params.id, ...req.body });
    voltarParaEmpreendimento(res, req.params.id);
  } catch (err) {
    voltarParaEmpreendimento(res, req.params.id, err.message);
  }
});

router.post('/empreendimentos/:id/unidades/lote', (req, res) => {
  try {
    const { criadas, puladas } = unidades.criarEmLote({ empreendimentoId: req.params.id, ...req.body });
    if (criadas === 0) {
      return voltarParaEmpreendimento(res, req.params.id, `Nenhuma unidade criada — todas já existiam (${puladas.join(', ')}).`);
    }
    const aviso = puladas.length ? `${criadas} unidades criadas. ${puladas.length} já existiam e foram mantidas.` : null;
    res.redirect(`/empreendimentos/${req.params.id}?ok=1${aviso ? `&aviso=${encodeURIComponent(aviso)}` : ''}`);
  } catch (err) {
    voltarParaEmpreendimento(res, req.params.id, err.message);
  }
});

router.get('/unidades/:id/editar', (req, res) => {
  const unidade = db.prepare('SELECT * FROM unidades WHERE id = ?').get(parseInt(req.params.id));
  if (!unidade) return res.status(404).send('Unidade não encontrada');
  const empreendimento = db.prepare('SELECT * FROM empreendimentos WHERE id = ?').get(unidade.empreendimentoId);
  res.render('unidade-editar', { unidade, empreendimento, statusMap: unidadeStatusMap, erro: req.query.erro || null });
});

router.post('/unidades/:id', (req, res) => {
  try {
    unidades.atualizar(req.params.id, req.body);
    const u = db.prepare('SELECT empreendimentoId FROM unidades WHERE id = ?').get(parseInt(req.params.id));
    res.redirect(`/empreendimentos/${u.empreendimentoId}?ok=1`);
  } catch (err) {
    res.redirect(`/unidades/${req.params.id}/editar?erro=${encodeURIComponent(err.message)}`);
  }
});

router.post('/unidades/:id/excluir', (req, res) => {
  const u = db.prepare('SELECT empreendimentoId FROM unidades WHERE id = ?').get(parseInt(req.params.id));
  unidades.excluir(req.params.id);
  res.redirect(`/empreendimentos/${u ? u.empreendimentoId : ''}?ok=1`);
});

router.get('/espelho', (req, res) => {
  const empreendimentos = db.prepare('SELECT * FROM empreendimentos').all();
  const empreendimentoId = req.query.empreendimento || empreendimentos[0]?.id;
  const empreendimentoSelecionado = empreendimentos.find((e) => e.id === empreendimentoId);

  const todas = db.prepare(`
    SELECT u.*, c.nome AS clienteNome, us.nome AS reservadoPorNome
    FROM unidades u
    LEFT JOIN clientes c ON c.id = u.clienteId
    LEFT JOIN usuarios us ON us.id = u.reservadoPor
    WHERE u.empreendimentoId = ?
    ORDER BY u.numero
  `).all(empreendimentoId).map((u) => ({
    ...u,
    statusLabel: unidadeStatusMap[u.status] || u.status,
    // Quem pode desfazer esta reserva específica
    podeLiberar: u.status === 'negociacao'
      && (req.usuario.papel === 'admin' || u.reservadoPor === req.usuario.id)
  }));

  // Contagem sempre sobre o total, não sobre o filtro — senão o próprio
  // filtro zeraria os números que ajudam a escolher o filtro.
  const contagem = todas.reduce((acc, u) => {
    acc[u.status] = (acc[u.status] || 0) + 1;
    return acc;
  }, {});

  const statusFiltro = req.query.status || 'todos';
  const pavimentoFiltro = req.query.pavimento || 'todos';

  const unidades = todas.filter((u) =>
    (statusFiltro === 'todos' || u.status === statusFiltro) &&
    (pavimentoFiltro === 'todos' || String(u.pavimento || '') === pavimentoFiltro)
  );

  const pavimentos = [...new Set(todas.map((u) => u.pavimento).filter(Boolean))];

  res.render('espelho', {
    empreendimentos,
    empreendimentoSelecionado,
    unidades,
    total: todas.length,
    contagem,
    pavimentos,
    statusFiltro,
    pavimentoFiltro,
    // Para reservar é preciso escolher um cliente que já exista
    clientes: db.prepare('SELECT id, nome, cpfCnpj FROM clientes ORDER BY nome').all(),
    erro: req.query.erro || null,
    aviso: req.query.aviso || null
  });
});

function voltarParaEspelho(req, res, chave, valor) {
  const qs = new URLSearchParams({ empreendimento: req.body.empreendimento || '' });
  if (valor) qs.set(chave, valor);
  res.redirect(`/espelho?${qs}`);
}

router.post('/unidades/:id/reservar', (req, res) => {
  try {
    const r = reservas.reservar({
      unidadeId: req.params.id,
      clienteId: req.body.clienteId,
      usuario: req.usuario
    });
    voltarParaEspelho(req, res, 'aviso', `Unidade ${r.unidade} reservada para ${r.cliente}.`);
  } catch (e) {
    voltarParaEspelho(req, res, 'erro', e.message);
  }
});

router.post('/unidades/:id/liberar', (req, res) => {
  try {
    const r = reservas.liberar({ unidadeId: req.params.id, usuario: req.usuario });
    voltarParaEspelho(req, res, 'aviso', `Unidade ${r.unidade} voltou a ficar livre.`);
  } catch (e) {
    voltarParaEspelho(req, res, 'erro', e.message);
  }
});

router.get('/clientes', (req, res) => {
  const ehAdmin = req.usuario.papel === 'admin';

  const clientes = db.prepare(`
    SELECT cl.*,
           COALESCE(e.nome, 'Não vinculado') as empreendimentoNome,
           COALESCE(u.numero, 'Não vinculada') as unidadeNumero,
           us.nome AS criadoPorNome
    FROM clientes cl
    LEFT JOIN empreendimentos e ON cl.empreendimentoId = e.id
    LEFT JOIN unidades u ON cl.unidadeId = u.id
    LEFT JOIN usuarios us ON us.id = cl.criadoPor
  `).all().map((c) => {
    // Corretor vê a carteira inteira, mas o contato só de quem ele trouxe:
    // telefone e e-mail alheios são o ativo comercial do outro corretor.
    const meu = ehAdmin || c.criadoPor === req.usuario.id;
    return {
      ...c,
      meu,
      telefone: meu ? c.telefone : formato.mascararContato(c.telefone),
      email: meu ? c.email : formato.mascararContato(c.email)
    };
  });

  res.render('clientes', { clientes, erro: req.query.erro || null });
});

// Cadastro manual: a outra porta de entrada de cliente, além do formulário.
// O CPF/CNPJ é a chave que liga esse cadastro à resposta do formulário depois.
router.post('/clientes', (req, res) => {
  const { nome, cpfCnpj, telefone, email, tipo, observacoes } = req.body;
  if (!(nome || '').trim()) {
    return res.redirect(`/clientes?erro=${encodeURIComponent('Informe o nome do cliente.')}`);
  }
  const documento = formato.formatarCpfCnpj(cpfCnpj);

  // Compara só os dígitos: "12345678900" e "123.456.789-00" são a mesma
  // pessoa, e cadastros antigos podem estar sem pontuação.
  const jaExiste = documento ? db.prepare(`
    SELECT nome FROM clientes
    WHERE REPLACE(REPLACE(REPLACE(cpfCnpj, '.', ''), '-', ''), '/', '') = ?
  `).get(formato.somenteDigitos(documento)) : null;

  if (jaExiste) {
    return res.redirect(
      `/clientes?erro=${encodeURIComponent(`Já existe um cliente com esse CPF/CNPJ: ${jaExiste.nome}`)}`
    );
  }

  db.prepare(
    'INSERT INTO clientes (nome, cpfCnpj, telefone, email, tipo, observacoes, criadoPor) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run([nome, documento, telefone || null, email || null, tipo || 'Comprador', observacoes || null, req.usuario.id]);
  res.redirect('/clientes');
});

/**
 * A tela de edição mostra telefone e e-mail sem máscara — se qualquer corretor
 * pudesse abri-la, esconder o contato na listagem não serviria de nada. Então
 * corretor só edita o que ele mesmo cadastrou.
 */
function podeEditarCliente(req, cliente) {
  return req.usuario.papel === 'admin' || cliente.criadoPor === req.usuario.id;
}

router.get('/clientes/:id/editar', (req, res) => {
  const cliente = db.prepare('SELECT * FROM clientes WHERE id = ?').get(parseInt(req.params.id));
  if (!cliente) return res.status(404).send('Cliente não encontrado');

  if (!podeEditarCliente(req, cliente)) {
    return res.status(403).render('sem-permissao', { area: `o cadastro de ${cliente.nome}` });
  }

  res.render('cliente-editar', { cliente, erro: req.query.erro || null });
});

router.post('/clientes/:id', (req, res) => {
  const id = parseInt(req.params.id);
  const { nome, cpfCnpj, telefone, email, tipo, observacoes } = req.body;

  const atual = db.prepare('SELECT * FROM clientes WHERE id = ?').get(id);
  if (!atual) return res.status(404).send('Cliente não encontrado');
  if (!podeEditarCliente(req, atual)) {
    return res.status(403).render('sem-permissao', { area: `o cadastro de ${atual.nome}` });
  }

  if (!(nome || '').trim()) {
    return res.redirect(`/clientes/${id}/editar?erro=${encodeURIComponent('Informe o nome do cliente.')}`);
  }
  const documento = formato.formatarCpfCnpj(cpfCnpj);
  const conflito = documento ? db.prepare(`
    SELECT nome FROM clientes
    WHERE REPLACE(REPLACE(REPLACE(cpfCnpj, '.', ''), '-', ''), '/', '') = ? AND id <> ?
  `).get([formato.somenteDigitos(documento), id]) : null;

  if (conflito) {
    return res.redirect(
      `/clientes/${id}/editar?erro=${encodeURIComponent(`Outro cliente já usa esse CPF/CNPJ: ${conflito.nome}`)}`
    );
  }
  // A qualificação alimenta os contratos e, no fim da operação, o termo de
  // quitação e o distrato. Normalmente chega pelo formulário; aqui dá para
  // completar ou corrigir à mão.
  const QUALIFICACAO = ['nacionalidade', 'estadoCivil', 'profissao', 'rg', 'orgaoEmissorRg',
    'endereco', 'cep', 'conjugeNome', 'conjugeCpf', 'conjugeRg', 'conjugeOrgaoEmissorRg',
    'conjugeNacionalidade', 'conjugeProfissao', 'conjugeEstadoCivil', 'conjugeEmail'];

  const colunas = ['nome', 'cpfCnpj', 'telefone', 'email', 'tipo', 'observacoes', ...QUALIFICACAO];
  const valores = [
    nome, documento, telefone || null, email || null, tipo || 'Comprador', observacoes || null,
    ...QUALIFICACAO.map((c) => {
      const v = String(req.body[c] ?? '').trim();
      // Campo ausente no formulário enviado não apaga o que já estava lá.
      return c in req.body ? (v || null) : (atual[c] ?? null);
    })
  ];

  db.prepare(`UPDATE clientes SET ${colunas.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`)
    .run([...valores, id]);
  res.redirect('/clientes');
});

// Mostra o que será removido junto, antes de confirmar
router.get('/clientes/:id/excluir', (req, res) => {
  const cliente = db.prepare('SELECT * FROM clientes WHERE id = ?').get(parseInt(req.params.id));
  if (!cliente) return res.status(404).send('Cliente não encontrado');
  res.render('cliente-excluir', { cliente, impacto: exclusao.impactoCliente(cliente.id) });
});

router.post('/clientes/:id/excluir', (req, res) => {
  exclusao.excluirCliente(req.params.id);
  res.redirect('/clientes');
});

router.post('/contratos/:id/excluir', (req, res) => {
  exclusao.excluirContrato(req.params.id);
  res.redirect('/contratos');
});

// ---------- Envio de documento existente ----------
function dadosDoFormularioDeEnvio(req) {
  return {
    clientes: db.prepare('SELECT id, nome, cpfCnpj FROM clientes ORDER BY nome').all(),
    empreendimentos: db.prepare('SELECT id, nome FROM empreendimentos ORDER BY nome').all(),
    unidades: db.prepare('SELECT id, numero, empreendimentoId, status FROM unidades ORDER BY empreendimentoId, numero').all(),
    tipos: upload.TIPOS_DOCUMENTO,
    extensoes: upload.EXTENSOES,
    tamanhoMaximoMb: Math.round(upload.TAMANHO_MAXIMO / (1024 * 1024)),
    clientePreSelecionado: req.query.cliente || '',
    contratoPreSelecionado: req.query.contrato || '',
    // Contratos aguardando documento, por cliente — o upload pode satisfazê-los
    pendentesPorCliente: db.prepare(`
      SELECT id, nome, clienteId FROM contratos WHERE status IN ('pendente', 'em_preenchimento') ORDER BY created_at
    `).all(),
    erro: req.query.erro || null
  };
}

router.get('/documentos/enviar', (req, res) => {
  res.render('documento-enviar', dadosDoFormularioDeEnvio(req));
});

router.post('/documentos/enviar', (req, res) => {
  upload.receber(req, res, (erroUpload) => {
    if (erroUpload) {
      const msg = erroUpload.code === 'LIMIT_FILE_SIZE' ? `Arquivo maior que ${Math.round(upload.TAMANHO_MAXIMO / (1024 * 1024))} MB.` : erroUpload.message;
      return res.redirect(`/documentos/enviar?erro=${encodeURIComponent(msg)}`);
    }
    if (!req.file) {
      return res.redirect(`/documentos/enviar?erro=${encodeURIComponent('Escolha um arquivo.')}`);
    }
    try {
      if (!req.body.tipo) throw new Error('Escolha o tipo do documento.');
      const vinculos = upload.resolverVinculos(req.body);
      const r = upload.registrar({ vinculos, tipo: req.body.tipo, arquivo: req.file, contratoId: req.body.contratoId, usuarioId: req.usuario.id });
      // Se atendeu um contrato que estava aguardando, leva de volta para lá
      res.redirect(r.contratoAtendido ? '/contratos?anexado=1' : '/documentos?enviado=1');
    } catch (err) {
      // Falhou depois de gravar o arquivo: remove para não deixar órfão
      try {
        fs.unlinkSync(req.file.path);
      } catch (_) {}
      res.redirect(`/documentos/enviar?erro=${encodeURIComponent(err.message)}`);
    }
  });
});

router.post('/documentos/:id/excluir', (req, res) => {
  exclusao.excluirDocumento(req.params.id);
  res.redirect('/documentos');
});

router.get('/contratos', (req, res) => {
  const empreendimentos = db.prepare('SELECT * FROM empreendimentos').all();
  const clientes = db.prepare('SELECT * FROM clientes').all();
  const unidades = db.prepare('SELECT * FROM unidades').all();
  // Cada situação diz o que está acontecendo e qual é o próximo passo.
  const situacoes = {
    pendente: { rotulo: 'Aguardando', explica: 'Esperando o formulário ser preenchido, ou o documento assinado ser enviado.', cor: 'amarelo' },
    // Situação da época do Google Forms; só aparece em operação antiga.
    em_preenchimento: { rotulo: 'Em preenchimento', explica: 'O documento está sendo montado.', cor: 'azul' },
    gerado: { rotulo: 'Gerado', explica: 'Documento pronto, criado pelo sistema.', cor: 'verde' },
    anexado: { rotulo: 'Anexado', explica: 'Documento enviado pela equipe, não gerado pelo sistema.', cor: 'verde' },
    disponivel: { rotulo: 'Disponível', explica: '', cor: 'cinza' }
  };
  // Documentos de verdade, para a operação parar de mentir sobre o que mostra
  const documentosPorContrato = {};
  // Com quem gerou ou anexou (nome e papel). ORDER BY id: se um contrato tiver
  // mais de um registro, vale o último.
  db.prepare(`
    SELECT d.id, d.contratoId, d.caminho, d.origem, d.nome, d.data,
           us.nome AS porNome, us.papel AS porPapel
    FROM documentos d
    LEFT JOIN usuarios us ON us.id = d.usuarioId
    WHERE d.contratoId IS NOT NULL
    ORDER BY d.id
  `).all().forEach((d) => {
    const relativo = String(d.caminho || '').replace(/^\/storage\//, '');
    documentosPorContrato[d.contratoId] = { ...d, disponivel: Boolean(relativo) && fs.existsSync(path.join(caminhos.STORAGE, relativo)) };
  });
  const contratosEnriquecidos = db.prepare(`
    SELECT ct.*, cl.nome as clienteNome, e.nome as empreendimentoNome, u.numero as unidadeNumero FROM contratos ct LEFT JOIN clientes cl ON ct.clienteId = cl.id LEFT JOIN empreendimentos e ON ct.empreendimentoId = e.id LEFT JOIN unidades u ON ct.unidadeId = u.id
  `).all().map((c) => {
    const s = situacoes[c.status] || { rotulo: c.status, explica: '', cor: 'cinza' };
    return {
      ...c,
      statusLabel: s.rotulo,
      statusExplica: s.explica,
      statusCor: s.cor,
      documento: documentosPorContrato[c.id] || null
    };
  });
  const operacoesMap = {};
  contratosEnriquecidos.forEach((c) => {
    const key = `${c.clienteId}-${c.unidadeId}`;
    if (!operacoesMap[key]) {
      operacoesMap[key] = {
        operacaoId: key,
        clienteId: c.clienteId,
        unidadeId: c.unidadeId,
        clienteNome: c.clienteNome,
        unidadeNumero: c.unidadeNumero,
        empreendimentoNome: c.empreendimentoNome,
        dataInicio: c.created_at ? c.created_at.split('T')[0] : '-',
        categoriaOperacao: c.categoria,
        contratos: []
      };
    }
    operacoesMap[key].contratos.push(c);
  });
  const prontos = (c) => ['gerado', 'anexado'].includes(c.status);
  const operacoes = Object.values(operacoesMap).map((op) => {
    const concluidos = op.contratos.filter(prontos).length;
    const aguardando = op.contratos.filter((c) => c.status === 'pendente').length;
    return { ...op, concluidos, total: op.contratos.length, aguardando, statusGeral: concluidos === op.contratos.length ? 'Concluído' : 'Em andamento' };
  });
  res.render('contratos', {
    operacoes, clientes, empreendimentos, unidades,
    // Os sete numa lista só. Os de encerramento não viram pendente: a rota
    // os gera na hora. Corretor não os enxerga — o distrato desfaz venda.
    formularioTipos: Object.keys(require('../services/formulario').DOCS),
    catalogo: res.locals.ehAdmin
      ? documentoSvc.CATALOGO
      : documentoSvc.CATALOGO.filter((m) => m.origem === 'formulario'),
    conjuntos: documentoSvc.OPERACOES,
    anexado: Boolean(req.query.anexado),
    criados: parseInt(req.query.criados) || 0,
    repetidos: req.query.repetidos || null,
    aviso: req.query.aviso || null,
    erro: req.query.erro || null
  });
});

router.post('/contratos/iniciar', async (req, res) => {
  const { clienteId, empreendimentoId, unidadeId, observacoes } = req.body;
  const operacaoId = `op-${Date.now()}`;

  // A tela manda os tipos marcados. Um só vem como string; vários, como array.
  const marcados = [].concat(req.body.tipos || []).map((t) => String(t).trim()).filter(Boolean);

  // Só entra o que tem modelo. Nome desconhecido viraria contrato pendente
  // para sempre, porque o gerador não acharia o .docx.
  const porTipo = new Map(documentoSvc.CATALOGO.map((m) => [m.tipo, m]));
  const templates = marcados.filter((t) => porTipo.has(t)).map((t) => porTipo.get(t));
  const recusados = marcados.filter((t) => !porTipo.has(t));

  // Descartar em silêncio é como a tela antiga criava contrato impossível de
  // gerar: alguém marcava, o sistema respondia "ok" e o documento nunca vinha.
  if (recusados.length) {
    return res.redirect('/contratos?erro=' + encodeURIComponent(
      `Não existe modelo para: ${recusados.join(', ')}. Nada foi criado.`
    ));
  }

  if (!templates.length) {
    return res.redirect('/contratos?erro=' + encodeURIComponent('Escolha ao menos um documento.'));
  }

  // --- documentos de encerramento ---
  //
  // Quitação e distrato aparecem na mesma lista dos outros, mas não viram
  // pendente esperando formulário: são montados na hora, do cadastro e do
  // financeiro. As travas abaixo existem porque um encerra a operação.
  const deEncerramento = templates.filter((t) => t.origem === 'sistema');
  const deFormulario = templates.filter((t) => t.origem === 'formulario');

  if (deEncerramento.length) {
    if (!res.locals.ehAdmin) {
      return res.redirect('/contratos?erro=' + encodeURIComponent(
        'Termo de quitação e distrato são emitidos pela administração.'
      ));
    }
    if (deFormulario.length) {
      return res.redirect('/contratos?erro=' + encodeURIComponent(
        'Documento de encerramento é emitido sozinho — um abre a operação, o outro encerra. Nada foi criado.'
      ));
    }
    if (deEncerramento.length > 1) {
      return res.redirect('/contratos?erro=' + encodeURIComponent(
        'Quitação e distrato se excluem: um declara o pagamento integral, o outro desfaz a venda.'
      ));
    }

    const alvo = { clienteId, unidadeId: unidadeId || null, usuarioId: req.usuario.id };
    try {
      if (deEncerramento[0].tipo === encerramento.QUITACAO) {
        const r = await encerramento.gerarQuitacao(alvo);
        return res.redirect('/contratos?aviso=' + encodeURIComponent(
          `Termo de quitação gerado com ${r.parcelas} parcela(s) no quadro de pagamentos.`
        ));
      }
      const r = await encerramento.gerarDistrato(alvo);
      const partes = ['Distrato gerado.'];
      if (r.unidadeLiberada) partes.push(`Unidade ${r.unidadeLiberada} voltou para livre.`);
      if (r.parcelasCanceladas) partes.push(`${r.parcelasCanceladas} parcela(s) cancelada(s) no financeiro.`);
      return res.redirect('/contratos?aviso=' + encodeURIComponent(partes.join(' ')));
    } catch (e) {
      return res.redirect('/contratos?erro=' + encodeURIComponent(e.message));
    }
  }

  const ins = db.prepare(
    'INSERT INTO contratos (id, nome, categoria, status, empreendimentoId, unidadeId, clienteId) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  // A operação é agrupada por cliente+unidade, então marcar de novo um tipo que
  // já está lá acrescentaria uma segunda linha do mesmo documento. Só entra o
  // que ainda não existe para esta dupla.
  const jaExistem = new Set(
    db.prepare(
      'SELECT nome FROM contratos WHERE clienteId = ? AND ' + (unidadeId ? 'unidadeId = ?' : 'unidadeId IS NULL')
    ).all(unidadeId ? [parseInt(clienteId), parseInt(unidadeId)] : [parseInt(clienteId)])
      .map((c) => String(c.nome).trim())
  );

  const novos = templates.filter((t) => !jaExistem.has(t.tipo));
  const repetidos = templates.filter((t) => jaExistem.has(t.tipo));

  const criados = novos.map((template, i) => {
    const id = `${operacaoId}-${i}`;
    ins.run([ id, template.tipo, template.categoria, 'pendente', empreendimentoId, unidadeId ? parseInt(unidadeId) : null, parseInt(clienteId) ]);
    return { id, nome: template.tipo };
  });
  if (unidadeId) {
    db.prepare('UPDATE unidades SET status = ?, clienteId = ? WHERE id = ?').run([ 'negociacao', parseInt(clienteId), parseInt(unidadeId) ]);
  }
  const qs = new URLSearchParams();
  if (criados.length) qs.set('criados', criados.length);
  // Silenciar a repetição faria a tela parecer que ignorou o clique.
  if (repetidos.length) qs.set('repetidos', repetidos.map((t) => t.tipo).join(' · '));
  res.redirect(`/contratos${qs.toString() ? `?${qs}` : ''}`);
});

router.get('/financeiro', (req, res) => {
  const empreendimentos = db.prepare('SELECT * FROM empreendimentos').all();
  const empreendimentoId = req.query.empreendimento || 'todos';

  // Empreendimento sozinho não identifica o pagamento — a unidade e o cliente
  // vêm junto para dizer de quem é cada parcela.
  const SELECAO = `
    SELECT f.*,
           COALESCE(e.nome, 'Não vinculado') as empreendimentoNome,
           u.numero as unidadeNumero,
           c.nome   as clienteNome
    FROM financeiro f
    LEFT JOIN empreendimentos e ON f.empreendimentoId = e.id
    LEFT JOIN unidades u        ON f.unidadeId = u.id
    LEFT JOIN clientes c        ON f.clienteId = c.id
  `;

  // Alterado para filtrar apenas lançamentos do tipo 'entrada' (recebimentos)
  const financeiroComRelacionamento = empreendimentoId !== 'todos'
    ? db.prepare(`${SELECAO} WHERE f.empreendimentoId = ? AND f.tipo = 'entrada'`).all(empreendimentoId)
    : db.prepare(`${SELECAO} WHERE f.tipo = 'entrada'`).all();

  const lancamentos = financeiroComRelacionamento
    .map(financeiro.enriquecer)
    .map((item) => ({ ...item, tipoLabel: financeiroTipoMap[item.tipo] || item.tipo }))
    .sort((a, b) => String(b.data || '').localeCompare(String(a.data || '')));
    
  const filtro = req.query.situacao;
  const visiveis = ['previsto', 'atrasado', 'recebido', 'cancelado'].includes(filtro)
    ? lancamentos.filter((l) => l.situacao === filtro)
    : lancamentos;
  
  // Listas do lançamento manual. A unidade traz o empreendimento junto para
  // que o select possa ser agrupado sem uma segunda consulta.
  const unidades = db.prepare(`
    SELECT u.id, u.numero, u.empreendimentoId, COALESCE(e.nome, 'Sem empreendimento') as empreendimentoNome
    FROM unidades u
    LEFT JOIN empreendimentos e ON u.empreendimentoId = e.id
    ORDER BY empreendimentoNome, u.numero
  `).all();
  const clientes = db.prepare('SELECT id, nome FROM clientes ORDER BY nome').all();

  res.render('financeiro', {
    financeiro: visiveis,
    totais: financeiro.totais(lancamentos),
    unidades,
    clientes,
    contagem: {
      previsto: lancamentos.filter((l) => l.situacao === 'previsto').length,
      atrasado: lancamentos.filter((l) => l.situacao === 'atrasado').length,
      recebido: lancamentos.filter((l) => l.situacao === 'recebido').length,
      cancelado: lancamentos.filter((l) => l.situacao === 'cancelado').length
    },
    empreendimentos,
    empreendimentoSelecionado: empreendimentoId,
    situacaoSelecionada: filtro || 'todas',
    erro: req.query.erro || null
  });
});

// ---------- Ações do financeiro ----------
function voltarParaFinanceiro(req, res, erro) {
  const qs = new URLSearchParams();
  if (req.body.empreendimento || req.query.empreendimento) {
    qs.set('empreendimento', req.body.empreendimento || req.query.empreendimento);
  }
  if (erro) qs.set('erro', erro);
  res.redirect(`/financeiro${qs.toString() ? `?${qs}` : ''}`);
}

router.post('/financeiro/:id/receber', (req, res) => {
  financeiro.confirmarRecebimento(req.params.id, req.body.dataRecebimento);
  voltarParaFinanceiro(req, res);
});

router.post('/financeiro/:id/desfazer', (req, res) => {
  financeiro.desfazerRecebimento(req.params.id);
  voltarParaFinanceiro(req, res);
});

router.post('/financeiro', (req, res) => {
  try {
    financeiro.criar(req.body);
    voltarParaFinanceiro(req, res);
  } catch (err) {
    voltarParaFinanceiro(req, res, err.message);
  }
});

router.post('/financeiro/:id', (req, res) => {
  try {
    financeiro.atualizar(req.params.id, req.body);
    voltarParaFinanceiro(req, res);
  } catch (err) {
    voltarParaFinanceiro(req, res, err.message);
  }
});

router.post('/financeiro/:id/excluir', (req, res) => {
  financeiro.excluir(req.params.id);
  voltarParaFinanceiro(req, res);
});

// Formulário interno de contrato. Registrado aqui, depois da lista de
// permissões, para passar pelo mesmo porteiro que o resto das páginas.
router.use(require('./emitir'));

module.exports = router;
