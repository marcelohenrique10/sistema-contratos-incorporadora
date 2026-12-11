const AdmZip = require('adm-zip');

const DOC_XML = 'word/document.xml';

function escaparXml(valor) {
  return String(valor ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function lerDocumentoXml(caminho) {
  const zip = new AdmZip(caminho);
  return { zip, xml: zip.readAsText(DOC_XML) };
}

function gravarDocumentoXml(zip, xml, destino) {
  zip.updateFile(DOC_XML, Buffer.from(tirarComentarios(zip, xml), 'utf8'));
  zip.writeZip(destino);
}

// Partes do .docx que guardam os comentários (balões na margem do Word).
const PARTES_DE_COMENTARIO = ['word/comments.xml', 'word/commentsExtended.xml',
  'word/commentsIds.xml', 'word/commentsExtensible.xml'];

/**
 * Tira os comentários do Word do documento gerado.
 *
 * Os modelos vieram com anotações internas de quem montou o texto
 * ("Colocar na automação...", "o cliente pediu..."), e o Word as mostra na
 * margem do contrato que vai para o comprador. Ficam no modelo, que é
 * material de trabalho; no documento gerado, não.
 *
 * As partes não são apagadas, só esvaziadas: o document.xml.rels e o
 * [Content_Types].xml apontam para elas, e parte faltando o Word acusa como
 * arquivo corrompido.
 */
function tirarComentarios(zip, xml) {
  PARTES_DE_COMENTARIO.forEach((nome) => {
    const parte = zip.getEntry(nome);
    if (!parte) return;
    const conteudo = zip.readAsText(parte);
    // Mantém a declaração e o elemento raiz (com os namespaces), sem filhos.
    const vazio = conteudo.replace(/(<([\w:]+)\b(?:"[^"]*"|[^>"])*?>)[\s\S]*<\/\2>\s*$/,
      (_, abre, raiz) => `${abre}</${raiz}>`);
    zip.updateFile(nome, Buffer.from(vazio, 'utf8'));
  });
  return xml
    .replace(/<w:comment(?:RangeStart|RangeEnd)\b[^>]*\/>/g, '')
    // a referência mora num <w:r> só dela; sai o run inteiro
    .replace(/<w:r(?:\s[^>]*)?>(?:(?!<\/w:r>)[\s\S])*?<w:commentReference\b[^>]*\/>(?:(?!<\/w:r>)[\s\S])*?<\/w:r>/g, '')
    .replace(/<w:commentReference\b[^>]*\/>/g, '');
}

// Troca os [PLACEHOLDER] pelos valores. O que não tiver valor vira string
// vazia, para não sobrar colchete no documento entregue ao cliente.
function substituirPlaceholders(xml, valores) {
  return xml.replace(/\[([A-Z0-9_]+)\]/g, (original, chave) => {
    if (!(chave in valores)) return original;
    return escaparXml(valores[chave]);
  });
}

function listarPlaceholders(xml) {
  const semTags = xml.replace(/<[^>]+>/g, '');
  return [...new Set(semTags.match(/\[[A-Z0-9_]+\]/g) || [])];
}

// ---------- Parágrafos ----------

const RE_PARAGRAFO = /<w:p[ >][\s\S]*?<\/w:p>/g;

function textoDoParagrafo(paragrafoXml) {
  return (paragrafoXml.match(/<w:t(?:\s[^>]*)?>[^<]*<\/w:t>/g) || [])
    .map((t) => t.replace(/<[^>]+>/g, ''))
    .join('');
}

function paragrafos(xml) {
  const lista = [];
  let m;
  RE_PARAGRAFO.lastIndex = 0;
  while ((m = RE_PARAGRAFO.exec(xml))) {
    lista.push({ inicio: m.index, fim: m.index + m[0].length, xml: m[0], texto: textoDoParagrafo(m[0]) });
  }
  return lista;
}

/**
 * Remove os parágrafos cujo texto contém algum dos placeholders informados
 * (por prefixo: 'INTERMEDIADORA_' pega todos os campos da intermediadora).
 *
 * É assim que um bloco opcional some por inteiro do documento, título
 * incluído, em vez de sair com os rótulos e os campos vazios. Se o bloco
 * estava entre duas linhas em branco, uma delas sai junto, para não ficar
 * um buraco duplo no lugar.
 */
//
// Com `{ exclusivo: true }`, só sai o parágrafo em que TODOS os placeholders
// são do bloco. É o caso do cônjuge: os parágrafos "Cônjuge: ..." saem, mas a
// qualificação do Distrato, que fala do comprador e do cônjuge na mesma frase,
// fica — apagá-la levaria o comprador junto.
function removerParagrafosCom(xml, prefixos, { exclusivo = false } = {}) {
  if (!prefixos.length) return xml;
  const lista = paragrafos(xml);
  const doBloco = (ph) => prefixos.some((p) => ph.startsWith(`[${p}`));
  const temMarcador = (texto) => {
    const phs = texto.match(/\[[A-Z0-9_]+\]/g) || [];
    return exclusivo ? phs.length > 0 && phs.every(doBloco) : phs.some(doBloco);
  };

  const remover = new Set();
  lista.forEach((p, i) => { if (temMarcador(p.texto)) remover.add(i); });

  const vazio = (i) => lista[i] && !lista[i].texto.trim();
  // Colado: só espaço entre um parágrafo e outro (nada de tabela no meio)
  const colados = (a, b) => lista[a] && lista[b] && !xml.slice(lista[a].fim, lista[b].inicio).trim();

  [...remover].forEach((i) => {
    if (remover.has(i + 1)) return; // não é o fim do bloco
    let primeiro = i;
    while (remover.has(primeiro - 1)) primeiro--;
    if (vazio(primeiro - 1) && vazio(i + 1) && colados(primeiro - 1, primeiro) && colados(i, i + 1)) {
      remover.add(i + 1);
    }
  });

  let resultado = xml;
  [...remover].sort((a, b) => b - a).forEach((i) => {
    resultado = resultado.slice(0, lista[i].inicio) + resultado.slice(lista[i].fim);
  });
  return resultado;
}

/**
 * Corta o parágrafo na primeira "coluna": guarda o texto até o primeiro
 * vão (tabulação ou dois espaços seguidos) depois de algum texto, e esvazia
 * o resto. As caixas de texto ficam (vazias), para não mexer na formatação.
 *
 * As linhas de assinatura dos modelos põem comprador e cônjuge lado a lado
 * no MESMO parágrafo, separados por tabulações e espaços:
 *   "______________          ______________"
 *   "[COMPRADOR_NOME]<tab><tab>   [CONJUGE_NOME]"
 *   "COMPRADOR<tab><tab><tab><tab>CÔNJUGE"
 */
function manterPrimeiraColuna(paragrafoXml) {
  let viuTexto = false;
  let cortando = false;
  return paragrafoXml.replace(/(<w:t(?:\s[^>]*)?>)([^<]*)(<\/w:t>)|<w:tab\/>/g, (tok, abre, texto, fecha) => {
    const ehTab = abre === undefined;
    if (cortando) return ehTab ? '' : abre + fecha;
    if (ehTab) {
      if (viuTexto) { cortando = true; return ''; }
      return tok;
    }
    const inicio = viuTexto ? 0 : texto.search(/\S/);
    if (inicio < 0) return tok; // só espaço antes do primeiro texto: recuo, fica
    const vao = texto.slice(inicio).search(/\s{2,}/);
    viuTexto = true;
    if (vao < 0) return tok;
    cortando = true;
    return abre + texto.slice(0, inicio + vao) + fecha;
  });
}

/**
 * Tira a segunda coluna das linhas de assinatura em que `[CHAVE]` aparece
 * ao lado de outro placeholder (ver `manterPrimeiraColuna`): a linha do
 * nome, o traço logo acima e o rótulo logo abaixo.
 *
 * Só age quando há outro placeholder imediatamente antes de `[CHAVE]` —
 * "Cônjuge: [CONJUGE_NOME]" não é coluna, é rótulo e valor.
 */
function removerSegundaColuna(xml, chave) {
  const marcador = `[${chave}]`;
  const lista = paragrafos(xml);
  const alvos = new Set();
  lista.forEach((p, i) => {
    const pos = p.texto.indexOf(marcador);
    if (pos < 0 || !/\]\s*$/.test(p.texto.slice(0, pos))) return;
    alvos.add(i);
    const antes = lista[i - 1];
    const depois = lista[i + 1];
    if (antes && /^_+\s+_+\s*$/.test(antes.texto)) alvos.add(i - 1);
    if (depois && /^[A-ZÀ-Ý\s]+$/.test(depois.texto) && depois.texto.trim()) alvos.add(i + 1);
  });

  let resultado = xml;
  [...alvos].sort((a, b) => b - a).forEach((i) => {
    resultado = resultado.slice(0, lista[i].inicio) + manterPrimeiraColuna(lista[i].xml) + resultado.slice(lista[i].fim);
  });
  return resultado;
}

/**
 * Aplica `transformar(xmlDoParagrafo)` em cada parágrafo cujo texto passe em
 * `teste(texto)`. Devolve { xml, alterados } — quem chama confere se achou o
 * que esperava, em vez de seguir com o modelo diferente do previsto.
 */
function transformarParagrafos(xml, teste, transformar) {
  const lista = paragrafos(xml);
  let resultado = xml;
  let alterados = 0;
  [...lista].reverse().forEach((p) => {
    if (!teste(p.texto)) return;
    alterados++;
    resultado = resultado.slice(0, p.inicio) + transformar(p.xml) + resultado.slice(p.fim);
  });
  return { xml: resultado, alterados };
}

/**
 * Repete o parágrafo que contém `[CHAVE]`, uma cópia para cada texto, com a
 * formatação do original. Lista vazia remove o parágrafo.
 *
 * Usado nas observações do quadro de pagamento: quantas houver, cada uma
 * no seu parágrafo.
 */
function repetirParagrafo(xml, chave, textos) {
  const marcador = `[${chave}]`;
  const alvo = paragrafos(xml).find((p) => p.texto.includes(marcador));
  if (!alvo) return xml;
  if (!textos.length) return removerParagrafosCom(xml, [chave]);

  const copias = textos.map((texto) => alvo.xml.replace(marcador, escaparXml(texto)));
  return xml.slice(0, alvo.inicio) + copias.join('') + xml.slice(alvo.fim);
}

// ---------- Tabelas ----------

function extrairLinhas(tabelaXml) {
  return tabelaXml.match(/<w:tr(?: [^>]*)?>[\s\S]*?<\/w:tr>/g) || [];
}

function extrairCelulas(linhaXml) {
  return linhaXml.match(/<w:tc>[\s\S]*?<\/w:tc>/g) || [];
}

// Escreve `texto` na primeira caixa de texto da célula e esvazia as demais,
// preservando a formatação original (fonte, alinhamento, bordas).
function definirTextoCelula(celulaXml, texto) {
  let primeira = true;
  return celulaXml.replace(/(<w:t(?: [^>]*)?>)([\s\S]*?)(<\/w:t>)/g, (_, abre, __, fecha) => {
    if (primeira) {
      primeira = false;
      const tag = abre.includes('xml:space') ? abre : abre.replace('<w:t', '<w:t xml:space="preserve"');
      return `${tag}${escaparXml(texto)}${fecha}`;
    }
    return `${abre}${fecha}`;
  });
}

// `textos` é posicional, uma entrada por célula. null/undefined mantém a
// célula intacta — usado nas células mescladas, que não têm texto próprio.
function definirTextosLinha(linhaXml, textos) {
  let i = 0;
  return linhaXml.replace(/<w:tc>[\s\S]*?<\/w:tc>/g, (celula) => {
    const texto = textos[i++];
    return texto === undefined || texto === null ? celula : definirTextoCelula(celula, texto);
  });
}

// Substitui o miolo da primeira tabela do documento pelas linhas informadas,
// mantendo as propriedades da tabela (<w:tblPr>, <w:tblGrid>).
function substituirLinhasDaPrimeiraTabela(xml, novasLinhas) {
  return substituirLinhasDaTabela(xml, 0, novasLinhas);
}

/**
 * O mesmo, para a tabela de índice `indice`.
 *
 * O Termo de Quitação usa tabela também no cabeçalho e no bloco de
 * assinaturas, então "a primeira" não serve — a de pagamentos é a segunda.
 */
function substituirLinhasDaTabela(xml, indice, novasLinhas) {
  const tabelas = xml.match(/<w:tbl>[\s\S]*?<\/w:tbl>/g) || [];
  const original = tabelas[indice];
  if (!original) return xml;
  const primeiraLinha = original.search(/<w:tr(?: [^>]*)?>/);
  const cabecalho = original.slice(0, primeiraLinha);

  const nova = `${cabecalho}${novasLinhas.join('')}</w:tbl>`;
  return xml.replace(original, nova);
}

module.exports = {
  lerDocumentoXml,
  gravarDocumentoXml,
  substituirPlaceholders,
  listarPlaceholders,
  removerParagrafosCom,
  removerSegundaColuna,
  manterPrimeiraColuna,
  transformarParagrafos,
  paragrafos,
  repetirParagrafo,
  extrairLinhas,
  extrairCelulas,
  definirTextoCelula,
  definirTextosLinha,
  substituirLinhasDaPrimeiraTabela,
  substituirLinhasDaTabela,
  escaparXml
};
