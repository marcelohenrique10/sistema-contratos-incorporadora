const db = require('../database');
const { gerarDocumento } = require('./documento');
const { registrarRecebiveis } = require('./recebiveis');

/**
 * Emissão de um documento: gera o arquivo, registra na tela de Documentos,
 * marca o contrato como gerado, guarda a qualificação no cliente e cria o
 * cronograma de recebíveis.
 *
 * Um caminho só para isso, chamado pelo formulário interno
 * (`services/formulario.js`).
 */

/**
 * Guarda no cliente a qualificação que veio no documento.
 *
 * Só preenche o que está vazio: o cadastro manual, feito por alguém da
 * equipe, vale mais do que uma resposta de formulário reprocessada.
 */
function guardarQualificacao(clienteId, documento) {
  const c = documento.comprador || {};
  const j = documento.conjuge || {};

  const campos = {
    nacionalidade: c.nacionalidade, estadoCivil: c.estadoCivil, profissao: c.profissao,
    rg: c.rg, orgaoEmissorRg: c.orgaoEmissorRg, endereco: c.endereco, cep: c.cep,
    conjugeNome: j.nome, conjugeCpf: j.cpf, conjugeRg: j.rg,
    conjugeOrgaoEmissorRg: j.orgaoEmissorRg, conjugeNacionalidade: j.nacionalidade,
    conjugeProfissao: j.profissao, conjugeEstadoCivil: j.estadoCivil, conjugeEmail: j.email
  };

  const comValor = Object.entries(campos).filter(([, v]) => String(v || '').trim());
  if (!comValor.length) return;

  const sets = comValor.map(([k]) => `${k} = COALESCE(NULLIF(${k}, ''), ?)`).join(', ');
  db.prepare(`UPDATE clientes SET ${sets} WHERE id = ?`)
    .run([...comValor.map(([, v]) => String(v).trim()), clienteId]);
}

async function emitir({ documento, empreendimentoId, unidadeId, unidadeNumero, clienteId, contratoId, comRecebiveis = true, usuarioId = null }) {
  const empreendimento = empreendimentoId
    ? db.prepare('SELECT * FROM empreendimentos WHERE id = ?').get(empreendimentoId)
    : null;

  const resultado = await gerarDocumento({ documento, empreendimento, empreendimentoId, unidadeNumero });
  const faltando = resultado.placeholdersSemValor;
  const tipo = documento.tipo;

  const insercao = db.prepare(
    'INSERT INTO documentos (tipo, nome, empreendimentoId, unidadeId, clienteId, caminho, data, contratoId, origem, camposSemValor, usuarioId) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run([
    tipo,
    `${tipo} - ${(documento.comprador || {}).nome || 'sem nome'}`,
    empreendimentoId || null,
    unidadeId ? parseInt(unidadeId) : null,
    clienteId ? parseInt(clienteId) : null,
    resultado.caminhoPublico,
    new Date().toISOString().slice(0, 10),
    contratoId || null,
    'gerado',
    JSON.stringify(faltando),
    usuarioId
  ]);

  if (contratoId) {
    db.prepare('UPDATE contratos SET status = ? WHERE id = ?').run(['gerado', contratoId]);
  }

  // A qualificação que acabou de entrar no documento fica guardada no
  // cliente. É dela que a quitação e o distrato vivem, meses depois,
  // quando não há mais formulário a preencher.
  if (clienteId) guardarQualificacao(parseInt(clienteId), documento);

  // As parcelas do contrato viram cronograma de recebíveis no financeiro.
  const recebiveis = comRecebiveis
    ? registrarRecebiveis({ contratoId, empreendimentoId, compraVenda: documento.compraVenda })
    : { lancamentos: 0, total: 0 };

  return {
    id: Number(insercao.lastInsertRowid),
    arquivo: resultado.caminhoPublico,
    camposSemValor: faltando,
    camposNaoAplicaveis: resultado.placeholdersNaoAplicaveis,
    recebiveis
  };
}

module.exports = { emitir };
