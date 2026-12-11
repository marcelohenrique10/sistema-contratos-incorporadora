// Testa os ajustes do Contrato de Promessa direto no gerador.
// Rodar com DB_PATH e STORAGE_DIR apontando para cópias descartáveis.
const R = require('path').join(__dirname, '..') + '/';
const AdmZip = require(R + 'node_modules/adm-zip');
const { gerarDocumento } = require(R + 'services/documento');

let falhas = 0;
const ok = (d, c, extra) => { if (!c) falhas++; console.log((c ? '  ok  ' : ' FALHA ') + d + (!c && extra ? '\n        -> ' + String(extra).slice(0, 300) : '')); };

function paragrafos(caminho) {
  const xml = new AdmZip(caminho).readAsText('word/document.xml');
  return (xml.match(/<w:p[ >][\s\S]*?<\/w:p>/g) || []).map((p) =>
    (p.match(/<w:t(?:\s[^>]*)?>[^<]*<\/w:t>/g) || []).map((t) => t.replace(/<[^>]+>/g, '')).join('')
      .replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
}

const EMP = {
  nome: 'Residencial Mirante', razaoSocial: 'MIRANTE EMPREENDIMENTO IMOBILIARIO SPE LTDA', cnpj: '12.345.678/0001-95',
  endereco: 'Rua das Acácias, 100', cep: '13000-000', socioAdmin: 'Carlos Ramos', email: 'a@b.com',
  registroIncorporacao: 'R-9 da Matrícula nº 99.999 do Cartório de Teste.',
  patrimonioAfetacao: 'AV-8 da Matrícula nº 99.999 do Cartório de Teste.',
  enderecoImovel: 'Rua das Acácias, 100, Bairro Jardim, Campinas/SP, CEP 13000-000.',
  alvaraConstrucao: '555/2025', dataEntrega: '2028-12-31', dataOrcamento: '2025-08-15',
  tipoPadronizado: '101', areasSubRogadas: 'dos apartamentos 101 e 102, e suas vagas de garagem'
};

function documento(extra = {}) {
  return {
    tipo: 'Contrato de Promessa de Compra e Venda',
    dadosGerais: { dataDocumento: '2026-10-26' },
    comprador: { nome: 'Fulano de Teste', cpf: '529.982.247-25', nacionalidade: 'brasileiro', estadoCivil: 'Solteiro(a)',
      profissao: 'engenheiro', rg: '123', orgaoEmissorRg: 'SSP/ES', endereco: 'Rua A, 1', cep: '29000-000', telefone: '27 9' },
    conjuge: null, testemunhas: [],
    compraVenda: {
      unidade: { tipo: 'apartamento', numero: '1001', numeroExtenso: 'mil e um', vagasGaragem: '2', numerosVagas: '1 e 2',
        areaPrivativa: '97', areaConstrucao: '120', fracaoIdeal: '0,05', descricaoPlanta: '3 quartos' },
      precoTotal: 'R$ 500.000,00', precoExtenso: 'quinhentos mil reais',
      valorFracaoIdeal: 'R$ 100.000,00', valorFracaoIdealExtenso: 'cem mil reais',
      valorCustoConstrucao: 'R$ 400.000,00', valorCustoConstrucaoExtenso: 'quatrocentos mil reais',
      formaAquisicao: 'Parcelado',
      parcelas: [{ tipo: 'Sinal', vencimentoInicial: '01/11/2026', valorUnitario: 'R$ 500.000,00', quantidade: '1',
        percentual: '100%', reajustavel: 'Não', formaPagamento: 'Dinheiro' }],
      ...extra.compraVenda
    },
    ...extra.raiz
  };
}

async function gerar(doc, emp = EMP) {
  const r = await gerarDocumento({ documento: doc, empreendimento: emp, empreendimentoId: 'teste' });
  return { ...r, ps: paragrafos(r.caminhoAbsoluto) };
}

(async () => {
  // ---------------------------------------------------- 1. sem intermediadora, sem observação
  let r = await gerar(documento());
  let texto = r.ps.join('\n');
  console.log('\n1. Sem intermediadora e sem observações');
  ok('nenhum placeholder sobrando', !/\[[A-Z0-9_]+\]/.test(texto), texto.match(/\[[A-Z0-9_]+\]/g));
  ok('o título INTERMEDIADORA sumiu', !r.ps.some((p) => p.trim() === 'INTERMEDIADORA'));
  const xmlGerado = new AdmZip(r.caminhoAbsoluto).readAsText('word/document.xml');
  ok('texto vermelho do modelo sai preto', !/w:color w:val="ff0000"/i.test(xmlGerado) && /w:color w:val="000000"/.test(xmlGerado));
  // O modelo trazia "arquivado na [Junta Comercial ..." (colchete solto, tirado em 17/11/2026).
  ok('parte I sem colchete solto: "arquivado na Junta Comercial"', texto.includes('arquivado na Junta Comercial do Estado de São Paulo')
    && !/\[(?![A-Z0-9_]+\])/.test(texto.replace(/\[[A-Z0-9_]+\]/g, '')), (texto.match(/[^\n]{0,40}\[Junta[^\n]{0,20}/) || [])[0]);
  ok('o texto da intermediadora sumiu', !/HORIZONTE|Fernanda Lima|4321-J/.test(texto));
  ok('"doravante denominada simplesmente INTERMEDIADORA" sumiu', !/simplesmente INTERMEDIADORA/.test(texto));
  const iPartes = r.ps.findIndex((p) => /PROMISSÁRIOS COMPRADORES, doravante/.test(p));
  const iII = r.ps.findIndex((p) => /^II - DA INCORPORA/.test(p.trim()));
  const entre = r.ps.slice(iPartes, iII);
  let maxVazios = 0, seq = 0;
  entre.forEach((p) => { seq = p.trim() ? 0 : seq + 1; maxVazios = Math.max(maxVazios, seq); });
  ok(`sem buraco duplo no lugar do bloco (máx. ${maxVazios} linha em branco seguida)`, maxVazios <= 1);
  ok('Obs. 1 continua', /Obs\.: 1\) As partes ajustam que o vencimento/.test(texto));
  ok('não há observação 2', !/^2\) /m.test(texto));
  ok('não sobrou a permuta do apartamento 1605', !/1605|Villaggio|350\.000/.test(texto));
  ok('aviso não acusa intermediadora nem observação', !r.placeholdersSemValor.some((c) => /INTERMEDIADORA|OBS_/.test(c)),
    r.placeholdersSemValor);
  ok('aviso sem nenhum campo em branco', r.placeholdersSemValor.length === 0, r.placeholdersSemValor);

  console.log('\n   Item II e cláusula 3');
  ok('registro da incorporação', texto.includes('Registro da Incorporação: R-9 da Matrícula nº 99.999'));
  ok('patrimônio de afetação', texto.includes('Patrimônio de Afetação: AV-8 da Matrícula'));
  ok('endereço do imóvel vem do cadastro', texto.includes('Endereço do Imóvel: Rua das Acácias, 100, Bairro Jardim'));
  ok('o endereço do modelo sumiu do item II', !/Endereço do Imóvel: Lotes 06/.test(texto));
  ok('alvará', texto.includes('Alvará de Construção nº: 555/2025'));
  ok('data de entrega em dd/mm/aaaa', texto.includes('entrega do Imóvel: 31/12/2028.'));
  ok('3.2: data do orçamento', texto.includes('aos preços vigentes em 15/08/2025, para o tipo padronizado 101 (Cento e um),'));
  ok('3.3: áreas sub-rogadas com o artigo certo', texto.includes('ao pagamento do custo de construção dos apartamentos 101 e 102, e suas vagas de garagem, subrogando'));
  ok('3.3: sem as lojas do modelo', !/Lojas nº 01/.test(texto));

  // ---------------------------------------------------- 2. com intermediadora e duas observações
  r = await gerar(documento({
    compraVenda: { observacaoEspecial: 'Primeira observação de teste.\n\n3) Segunda observação, já numerada errado.' },
    raiz: { intermediadora: { razaoSocial: 'IMOBILIÁRIA TESTE LTDA', cnpj: '11.222.333/0001-81', creci: '1234-J',
      endereco: 'Rua B, 2, CEP 29.000-000, Campinas-SP', representante: 'Maria Teste',
      representanteQualificacao: 'sócia, brasileira, casada, corretora de imóveis, CRECI-ES 999-F' } }
  }));
  texto = r.ps.join('\n');
  console.log('\n2. Com intermediadora e duas observações');
  ok('título INTERMEDIADORA presente', r.ps.some((p) => p.trim() === 'INTERMEDIADORA'));
  ok('frase completa da intermediadora',
    texto.includes('IMOBILIÁRIA TESTE LTDA, pessoa jurídica de direito privado, inscrita no CNPJ sob nº 11.222.333/0001-81, com CRECI jurídico nº 1234-J, com sede na Rua B, 2, CEP 29.000-000, Campinas-SP, neste ato representada por Maria Teste, sócia, brasileira, casada, corretora de imóveis, CRECI-ES 999-F, doravante denominada simplesmente INTERMEDIADORA.'),
    r.ps.find((p) => /IMOBILIÁRIA TESTE/.test(p)));
  ok('observação 2', r.ps.some((p) => p.trim() === '2) Primeira observação de teste.'));
  ok('observação 3 renumerada', r.ps.some((p) => p.trim() === '3) Segunda observação, já numerada errado.'));
  ok('linha em branco do meio ignorada', !r.ps.some((p) => /^\d\) $/.test(p)));
  ok('nenhum placeholder sobrando', !/\[[A-Z0-9_]+\]/.test(texto));
  ok('aviso sem campos em branco', r.placeholdersSemValor.length === 0, r.placeholdersSemValor);

  // ---------------------------------------------------- 3. representante sem qualificação
  r = await gerar(documento({ raiz: { intermediadora: { razaoSocial: 'X LTDA', cnpj: '1', creci: '2', endereco: 'Rua C', representante: 'João' } } }));
  texto = r.ps.join('\n');
  console.log('\n3. Intermediadora sem a qualificação do representante');
  ok('a frase fecha depois do nome, sem vírgula dupla', texto.includes('representada por João, doravante denominada'));
  ok('o aviso aponta a qualificação em branco', r.placeholdersSemValor.includes('INTERMEDIADORA_REPRESENTANTE_QUALIFICACAO'));

  // ---------------------------------------------------- 4. empreendimento sem os dados novos
  r = await gerar(documento(), { ...EMP, registroIncorporacao: null, alvaraConstrucao: '', areasSubRogadas: null });
  console.log('\n4. Empreendimento sem os dados da incorporação');
  ok('o aviso aponta o que falta no cadastro',
    ['INCORPORACAO_REGISTRO', 'ALVARA_CONSTRUCAO', 'AREAS_SUB_ROGADAS'].every((c) => r.placeholdersSemValor.includes(c)),
    r.placeholdersSemValor);

  // ---------------------------------------------------- 5. tipo padronizado em texto livre
  r = await gerar(documento(), { ...EMP, tipoPadronizado: 'R8-N' });
  console.log('\n5. Tipo padronizado que não é número');
  ok('passa como está', r.ps.join('\n').includes('para o tipo padronizado R8-N,'));

  // ---------------------------------------------------- 6. cônjuge opcional, nos 4 modelos que têm o bloco
  const CONJUGE = { nome: 'Beltrana de Teste', cpf: '111.444.777-35', nacionalidade: 'brasileira', profissao: 'médica',
    rg: '456', orgaoEmissorRg: 'SSP/ES' };
  const MODELOS_COM_CONJUGE = ['Contrato de Promessa de Compra e Venda', 'Anexo ao Contrato de Promessa de Compra e Venda',
    'Termo de Anuência com Outorga de Poderes', 'Termo de Ciência e Anuência para Empréstimo'];
  for (const tipo of MODELOS_COM_CONJUGE) {
    console.log(`\n6. ${tipo}`);
    r = await gerar(documento({ raiz: { tipo } }));
    texto = r.ps.join('\n');
    const assinaturas = r.ps.filter((p) => p.includes('Fulano de Teste') && !/,|Nome:/.test(p));
    const tracos = r.ps.filter((p, i) => /^_+/.test(p) && (r.ps[i + 1] || '').includes('Fulano de Teste'));
    ok('sem cônjuge: o bloco "Cônjuge:" sumiu', !/Cônjuge:|CPF: Nacionalidade:|RG nº: Órgão:/.test(texto),
      r.ps.filter((p) => /Cônjuge:|Nacionalidade:/.test(p)));
    ok('sem cônjuge: nenhuma assinatura de CÔNJUGE', !/CÔNJUGE/.test(texto));
    ok('sem cônjuge: as linhas de assinatura ficam só com o comprador',
      assinaturas.length > 0 && assinaturas.every((p) => p.trim() === 'Fulano de Teste'), assinaturas);
    ok('sem cônjuge: o traço da assinatura ficou um só',
      tracos.length === assinaturas.length && tracos.every((p) => /^_+$/.test(p)), tracos);
    ok('sem cônjuge: o rótulo COMPRADOR continua', r.ps.some((p) => p.trim() === 'COMPRADOR'));
    ok('sem cônjuge: telefone do comprador continua', /Telefone: 27 9/.test(texto));
    ok('sem cônjuge: nenhum placeholder sobrando', !/\[[A-Z0-9_]+\]/.test(texto), texto.match(/\[[A-Z0-9_]+\]/g));
    if (tipo === 'Contrato de Promessa de Compra e Venda') {
      ok('sem cônjuge: aviso sem campos em branco', r.placeholdersSemValor.length === 0, r.placeholdersSemValor);
    }
    let maxV = 0; let s = 0;
    // Da qualificação até o primeiro parágrafo depois dela (a capa tem linhas em branco de propósito)
    const iQual = r.ps.findIndex((p) => /PROMISSÁRIOS COMPRADORES, doravante/.test(p));
    r.ps.slice(iQual, iQual + 12).forEach((p) => { s = p.trim() ? 0 : s + 1; maxV = Math.max(maxV, s); });
    ok(`sem cônjuge: sem buraco duplo no lugar do bloco (máx. ${maxV})`, maxV <= 1);

    r = await gerar(documento({ raiz: { tipo, conjuge: CONJUGE } }));
    texto = r.ps.join('\n');
    ok('com cônjuge: bloco completo', /Cônjuge: Beltrana de Teste/.test(texto) && /CPF: 111\.444\.777-35/.test(texto)
      && /Profissão: médica/.test(texto));
    ok('com cônjuge: assinatura lado a lado', r.ps.some((p) => /^Fulano de Teste\s+Beltrana de Teste\s*$/.test(p)));
    ok('com cônjuge: rótulo CÔNJUGE', /COMPRADOR\s*CÔNJUGE/.test(texto));
  }

  // ---------------------------------------------------- 8. comentários internos do Word
  console.log('\n8. Comentários do modelo não vão para o documento gerado');
  for (const doc of [documento(), documento({ raiz: { conjuge: CONJUGE } })]) {
    r = await gerar(doc);
    const z = new AdmZip(r.caminhoAbsoluto);
    const corpo = z.readAsText('word/document.xml');
    const comentarios = z.readAsText('word/comments.xml');
    const extendidos = z.readAsText('word/commentsExtended.xml');
    const rotulo = doc.conjuge ? 'com cônjuge' : 'sem cônjuge';
    ok(`${rotulo}: nenhuma marca de comentário no texto`, !/<w:comment(Reference|RangeStart|RangeEnd)\b/.test(corpo),
      corpo.match(/<w:comment\w*[^>]*>/g));
    ok(`${rotulo}: comments.xml existe e está vazio`, /<w:comments\b[^>]*><\/w:comments>$/.test(comentarios.trim())
      && !/<w:comment /.test(comentarios), comentarios.slice(-200));
    ok(`${rotulo}: commentsExtended.xml vazio`, !/<w15:commentEx /.test(extendidos), extendidos.slice(-200));
    ok(`${rotulo}: nenhuma anotação interna no arquivo`, !/automação|o cliente pediu/.test(corpo + comentarios));
    ok(`${rotulo}: o texto do contrato continua`, r.ps.some((p) => p.startsWith('Cônjuge:')) === Boolean(doc.conjuge)
      && r.ps.some((p) => /II - DA INCORPORA/.test(p)));
  }
  const modelo = new AdmZip(R + 'templates/contrato-promessa-compra-venda.docx').readAsText('word/comments.xml');
  ok('o modelo público não traz comentários internos', (modelo.match(/<w:comment /g) || []).length === 0);

  // ---------------------------------------------------- 7. distrato com e sem cônjuge
  // Achado no teste em produção (17/11/2026): sem cônjuge, saía
  // "casado com , , , , inscrita no CPF sob o nº  e portadora do RG nº ...".
  const DISTRATO = 'Cancelamento do Termo de Adesão Preliminar';
  r = await gerar({ ...documento(), tipo: DISTRATO });
  console.log('\n7. Distrato sem cônjuge');
  const qualif = r.ps.find((p) => p.startsWith('Fulano de Teste, ')) || '';
  ok('qualificação no singular, sem "casado com"', qualif.includes('e-mail: , residente e domiciliado na Rua A, 1')
    && !/casado com|inscrita|residentes|, ,  ,/.test(qualif), qualif);
  ok('"Investidor" e "Sócio Participante" no singular', qualif.endsWith('doravante denominado "Investidor" ou "Sócio Participante".'), qualif);
  ok('assinatura do cônjuge sai (nome e rótulo)', !r.ps.some((p) => p.trim() === 'CÔNJUGE') && r.ps.some((p) => p.trim() === 'INVESTIDOR'));
  ok('nenhum placeholder sobrando', !/\[[A-Z0-9_]+\]/.test(r.ps.join('\n')), r.ps.join('\n').match(/\[[A-Z0-9_]+\]/g));
  // Linha de assinatura = parágrafo com borda e sem texto.
  const linhasDeAssinatura = (caminho) => (new AdmZip(caminho).readAsText('word/document.xml')
    .match(/<w:p[ >][\s\S]*?<\/w:p>/g) || []).filter((p) => /w:pBdr/.test(p) && !/<w:t[ >]/.test(p)).length;
  const linhasSem = linhasDeAssinatura(r.caminhoAbsoluto);

  r = await gerar({ ...documento({ raiz: { conjuge: { nome: 'Beltrana Cônjuge', cpf: '935.411.347-80', nacionalidade: 'brasileira',
    estadoCivil: 'Casado(a)', profissao: 'médica', rg: '456', email: 'b@c.com' } } }), tipo: DISTRATO });
  console.log('\n7b. Distrato com cônjuge (como antes)');
  const qualif2 = r.ps.find((p) => p.startsWith('Fulano de Teste, ')) || '';
  ok('"casado com" a cônjuge, no plural', qualif2.includes('casado com Beltrana Cônjuge, brasileira, Casado(a), médica')
    && qualif2.includes('residentes e domiciliados') && qualif2.includes('"Investidores"'), qualif2);
  ok('assinatura do cônjuge continua', r.ps.some((p) => p.trim() === 'Beltrana Cônjuge') && r.ps.some((p) => p.trim() === 'CÔNJUGE'));
  const linhasCom = linhasDeAssinatura(r.caminhoAbsoluto);
  ok('sem cônjuge, sai exatamente a linha de assinatura dele', linhasSem === linhasCom - 1, `${linhasSem} sem, ${linhasCom} com`);

  // ---------------------------------------------------- 8. pessoa jurídica
  // Achado no teste em produção: saía "CPF: 11.222.333/0001-81" e os
  // rótulos de pessoa física vazios.
  console.log('\n8. Comprador pessoa jurídica nos 4 documentos de compra e venda');
  for (const tipo of ['Contrato de Promessa de Compra e Venda', 'Anexo ao Contrato de Promessa de Compra e Venda',
    'Termo de Anuência com Outorga de Poderes', 'Termo de Ciência e Anuência para Empréstimo']) {
    const pj = documento();
    pj.tipo = tipo;
    pj.comprador = { pessoaJuridica: true, nome: 'Empresa Teste Ltda', cpf: '11.222.333/0001-81', nacionalidade: '', estadoCivil: '',
      profissao: '', rg: '', orgaoEmissorRg: '', endereco: 'Rua B, 2', cep: '29000-000', telefone: '27 3' };
    r = await gerar(pj);
    const curto = tipo.split(' ').slice(0, 3).join(' ');
    ok(`${curto}: "CNPJ: 11.222.333/0001-81" sozinho na linha`, r.ps.some((p) => p.trim() === 'CNPJ: 11.222.333/0001-81'),
      r.ps.filter((p) => /11\.222/.test(p)));
    // O bloco do comprador: Nome, CNPJ e já o endereço. ("CPF:" e
    // "Nacionalidade:" aparecem em outros lugares: testemunhas, sócio da vendedora.)
    const iNome = r.ps.findIndex((p) => p.trim() === 'Nome: Empresa Teste Ltda');
    const bloco = r.ps.slice(iNome, iNome + 3).map((p) => p.trim());
    ok(`${curto}: Nome, CNPJ e endereço, sem rótulos de pessoa física`, iNome >= 0 && bloco[1] === 'CNPJ: 11.222.333/0001-81'
      && bloco[2].startsWith('Endereço para correspondência: Rua B, 2'), bloco);
    ok(`${curto}: aviso sem campos em branco`, r.placeholdersSemValor.length === 0, r.placeholdersSemValor);
  }
  // ---------------------------------------------------- 9. SCP: linhas de parcela não usadas
  // Achado no teste em produção: "12 campo(s) em branco" num termo certo,
  // só porque Mensal/Intermediária/Anual/Chaves não foram usadas.
  console.log('\n9. Termo SCP só com Entrada');
  const scp = (parcelas) => ({ ...documento(), tipo: 'Termo de Adesão Preliminar SCP',
    comprador: { ...documento().comprador, email: 'f@t.com' },
    scp: { valorEntrada: 'R$ 50.000,00', numeroUnidades: '902' },
    compraVenda: { unidade: documento().compraVenda.unidade, parcelas } });
  r = await gerar(scp([{ tipo: 'Entrada', vencimentoInicial: '25/11/2026', valorUnitario: 'R$ 50.000,00', quantidade: '1' }]));
  ok('linhas não usadas não entram no aviso de campo em branco', !r.placeholdersSemValor.some((c) => c.startsWith('SCP_')),
    r.placeholdersSemValor);
  ok('elas ficam como "não se aplica" (12 campos)', r.placeholdersNaoAplicaveis.filter((c) => c.startsWith('SCP_')).length === 12,
    r.placeholdersNaoAplicaveis);
  r = await gerar(scp([{ tipo: 'Entrada', vencimentoInicial: '25/11/2026', valorUnitario: 'R$ 50.000,00', quantidade: '1' },
    { tipo: 'Mensal', vencimentoInicial: '25/12/2026', valorUnitario: 'sem número', quantidade: '10' }]));
  ok('linha usada com valor vazio continua sendo cobrada', r.placeholdersSemValor.includes('SCP_MENSAL_VALOR'), r.placeholdersSemValor);

  // ---------------------------------------------------- 10. Quitação com gênero neutro
  console.log('\n10. Termo de Quitação: "inscrito(a)", sem feminino fixo');
  r = await gerar({ tipo: 'Termo de Quitação de Obrigações', dadosGerais: { dataDocumento: '17/11/2026' },
    comprador: { ...documento().comprador, email: 'f@t.com' },
    encerramento: { lancamentos: [{ categoria: 'Sinal', valor: 1000, data: '2026-11-20', dataRecebimento: '2026-11-17', situacao: 'recebido' }],
      total: 'R$ 1.000,00', totalExtenso: 'mil reais', saldo: 'R$ 0,00', dataQuitacao: '17 de novembro de 2026' } });
  const qualQuit = r.ps.find((p) => p.startsWith('INVESTIDOR: Fulano de Teste')) || '';
  ok('inscrito(a), portador(a), domiciliado(a)', qualQuit.includes('inscrito(a) no CPF') && qualQuit.includes('portador(a) do RG')
    && qualQuit.includes('residente e domiciliado(a) na') && !/inscrita|portadora|domiciliada/.test(qualQuit), qualQuit);

  r = await gerar(documento());
  ok('pessoa física continua com "CPF:" e Nacionalidade', r.ps.some((p) => /^CPF: 529\.982\.247-25\s*Nacionalidade: brasileiro/.test(p.trim())));

  console.log(falhas ? `\n${falhas} falha(s)` : '\nTudo certo');
  process.exit(falhas ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
