// Ponta a ponta dos ajustes do contrato (intermediadora, incorporação,
// observações), com o app de verdade num banco e storage descartáveis.
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const RAIZ = require('path').join(__dirname, '..');
const AdmZip = require(path.join(RAIZ, 'node_modules', 'adm-zip'));
const AQUI = __dirname;
const DB = path.join(AQUI, 'aj.db');
const STORAGE = path.join(AQUI, 'aj-storage');
const PORTA = 3461;
const BASE = `http://127.0.0.1:${PORTA}`;

let falhas = 0;
const ok = (d, c, extra) => { if (!c) falhas++; console.log((c ? '  ok  ' : ' FALHA ') + d + (!c && extra ? '\n        -> ' + String(extra).slice(0, 400) : '')); };

fs.rmSync(DB, { force: true }); fs.rmSync(DB + '.lock', { recursive: true, force: true });
// Banco de demonstração (clientes e contratos fictícios); o imobiliaria.db
// do repositório é a semente limpa de produção, sem cliente nem usuário.
fs.copyFileSync(path.join(RAIZ, 'testes', 'dados', 'banco-demo.db'), DB);
fs.rmSync(STORAGE, { recursive: true, force: true });
process.env.DB_PATH = DB;
process.env.STORAGE_DIR = STORAGE;
process.chdir(RAIZ);
let OUTRA = null;
{
  const db = require(path.join(RAIZ, 'database'));
  const hash = (s) => { const sal = crypto.randomBytes(16).toString('hex'); return sal + ':' + crypto.scryptSync(s, sal, 64).toString('hex'); };
  db.prepare("UPDATE usuarios SET senhaHash=? WHERE login='admin'").run([hash('senha-admin-teste')]);
  db.prepare("INSERT INTO usuarios (nome, login, senhaHash, papel, ativo) VALUES ('Carla Corretora','carla@incorporadora.example',?,'corretor',1)")
    .run([hash('senha-corretor-teste')]);
  global.JOAO = db.prepare("SELECT id FROM clientes WHERE nome LIKE 'João%'").get().id;
  // Outra operação com compra e venda, para ver a intermediadora sugerida
  OUTRA = db.prepare(`SELECT clienteId, unidadeId FROM contratos
    WHERE nome LIKE 'Contrato de Promessa%' AND clienteId <> ? AND unidadeId IS NOT NULL LIMIT 1`).get(JOAO);
  db.close();
}

const app = spawn(process.execPath, ['app.js'], {
  cwd: RAIZ, env: { ...process.env, PORT: String(PORTA), DB_PATH: DB, STORAGE_DIR: STORAGE }, stdio: ['ignore', 'pipe', 'pipe']
});
let logApp = '';
app.stdout.on('data', (d) => { logApp += d; });
app.stderr.on('data', (d) => { logApp += d; });

async function esperarSubir() {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(BASE + '/login'); if (r.ok) return; } catch (_) { /* subindo */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('o app não subiu:\n' + logApp);
}

async function entrar(login, senha) {
  const r = await fetch(BASE + '/login', { method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ login, senha, destino: '/' }) });
  const c = (r.headers.getSetCookie() || []).map((x) => x.split(';')[0]).join('; ');
  if (!c) throw new Error('login falhou: ' + login);
  return c;
}

function corpo(campos) {
  const b = new URLSearchParams();
  Object.entries(campos).forEach(([k, v]) => [].concat(v).forEach((x) => b.append(k, x)));
  return b;
}

const INCORPORACAO = {
  registroIncorporacao: 'R-5 da Matrícula nº 31.000 do Cartório de Campinas.',
  patrimonioAfetacao: 'AV-6 da Matrícula nº 31.000 do Cartório de Campinas.',
  enderecoImovel: 'Rua das Acácias, 100, Bairro Jardim, Campinas/SP, CEP 13000-000.',
  alvaraConstrucao: '777/2025', dataEntrega: '2029-06-30', dataOrcamento: '2025-09-01',
  tipoPadronizado: '101', areasSubRogadas: 'das Lojas nº 01 e 02, e suas vagas de garagem'
};

const envioJoao = (ids, extra = {}) => ({
  tipoPessoa: 'pf', dataDocumento: '2026-10-26',
  nome: 'João Silva Bosh', cpfCnpj: '110.761.527-59', nacionalidade: 'brasileiro', estadoCivil: 'Casado(a)',
  profissao: 'comerciante', rg: '1.733.908', orgaoEmissorRg: 'SSP/ES', endereco: 'Rua Dom Pedro II, 77, Campinas/SP',
  cep: '29190-100', telefone: '(27) 98822-3390', email: 'joao@email.com',
  tipoImovel: 'apartamento', vagasGaragem: '2', numerosVagas: '31 e 32', areaPrivativa: '80,25', areaConstrucao: '95,00',
  fracaoIdeal: '0,0150', descricaoPlanta: '2 quartos',
  precoTotal: '500.000,00', valorFracaoIdeal: '125.000,00', valorCustoConstrucao: '375.000,00', formaAquisicao: 'Parcelado',
  parcelaTipo: ['Sinal', 'Chaves'], parcelaValor: ['150.000,00', '350.000,00'], parcelaQtd: ['1', '1'],
  parcelaVencimento: ['2026-11-10', '2027-12-10'], parcelaReajustavel: ['Não', 'Sim'], parcelaIndice: ['', 'INCC'],
  parcelaForma: ['Transferência/PIX', 'Apartamento'],
  contratoIds: ids, ...extra
});

async function textoDoDocx(url, H) {
  const r = await fetch(BASE + url, { headers: H });
  const xml = new AdmZip(Buffer.from(await r.arrayBuffer())).readAsText('word/document.xml');
  return (xml.match(/<w:p[ >][\s\S]*?<\/w:p>/g) || []).map((p) =>
    (p.match(/<w:t(?:\s[^>]*)?>[^<]*<\/w:t>/g) || []).map((t) => t.replace(/<[^>]+>/g, '')).join('')).join('\n');
}

async function enviar(caminho, H, campos) {
  const r = await fetch(BASE + caminho, { method: 'POST', redirect: 'manual',
    headers: { ...H, 'Content-Type': 'application/x-www-form-urlencoded' }, body: corpo(campos) });
  return { status: r.status, destino: r.headers.get('location') || '', html: await r.text() };
}

async function contratoGerado(destino, H) {
  const res = await (await fetch(BASE + destino, { headers: H })).text();
  const url = [...res.matchAll(/href="(\/storage\/[^"]+\.docx)"/g)].map((m) => m[1])
    .find((u) => /contrato-de-promessa/.test(u));
  return url ? textoDoDocx(url, H) : '';
}

(async () => {
  try {
    await esperarSubir();
    const admin = { Cookie: await entrar('admin', 'senha-admin-teste') };
    const carla = { Cookie: await entrar('carla@incorporadora.example', 'senha-corretor-teste') };

    const contratos = await (await fetch(BASE + '/contratos', { headers: admin })).text();
    const caminho = (contratos.match(new RegExp('href="(/operacoes/' + JOAO + '/[0-9]+/emitir)')) || [])[1];
    const telaAdmin = await (await fetch(BASE + caminho, { headers: admin })).text();
    const ids = [...telaAdmin.matchAll(/name="contratoIds" value="([^"]+)"/g)].map((m) => m[1]);
    const idCv = (telaAdmin.match(/name="contratoIds" value="([^"]+)" data-chave="cv"/) || [])[1];

    console.log('=== empreendimento sem os dados da incorporação ===');
    const telaCarla = await (await fetch(BASE + caminho, { headers: carla })).text();
    ok('corretor vê os dados só para leitura', /<dl class="leitura">/.test(telaCarla) && !/name="registroIncorporacao"/.test(telaCarla));
    ok('e vê o que falta marcado', (telaCarla.match(/não preenchido/g) || []).length === 8);
    let r = await enviar(caminho, carla, envioJoao([idCv]));
    ok('corretor não gera e é mandado ao administrador', r.status === 422 && /Peça a um administrador/.test(r.html), r.status);

    ok('administrador vê os campos para preencher', /name="registroIncorporacao"/.test(telaAdmin) && /name="areasSubRogadas"/.test(telaAdmin));
    r = await enviar(caminho, admin, envioJoao([idCv]));
    ok('administrador sem os dados: 422 apontando os campos', r.status === 422 && /Informe: alvará de construção nº/.test(r.html), r.status);

    console.log('\n=== recusas ===');
    r = await enviar(caminho, admin, envioJoao([idCv], { ...INCORPORACAO, intermediadoraConsta: '1' }));
    ok('intermediadora marcada sem dados: recusa', r.status === 422 && /Informe a razão social da intermediadora/.test(r.html), r.status);
    r = await enviar(caminho, admin, envioJoao([idCv], { ...INCORPORACAO,
      observacoesPagamento: 'As partes ajustam ... do [descreva o imóvel: tipo, número, endereço completo e CEP].' }));
    ok('texto de permuta com lacuna: recusa', r.status === 422 && /Complete as lacunas/.test(r.html), r.status);
    ok('e o texto digitado volta no campo', /\[descreva o imóvel/.test(r.html));

    console.log('\n=== admin gera com intermediadora e observações ===');
    r = await enviar(caminho, admin, envioJoao(ids, { ...INCORPORACAO,
      intermediadoraConsta: '1', intermediadoraRazaoSocial: 'IMOBILIÁRIA HORIZONTE LTDA', intermediadoraCnpj: '98765432000198',
      intermediadoraCreci: '4321-J', intermediadoraEndereco: 'Avenida Central, 500 - Sala 10, CEP 13.000-100, Campinas-SP',
      intermediadoraRepresentante: 'Fernanda Lima Souza',
      intermediadoraQualificacao: 'sócia, brasileira, solteira, administradora e corretora de imóveis, inscrita no CRECI sob o nº 0000-F',
      observacoesPagamento: 'As partes ajustam que a correção INCC sobre o débito de R$ 350.000,00 referente a permuta serão aplicados tanto sobre o saldo devedor quanto da valorização do apartamento 1605, Av. Central, 320, Campinas-SP.\nO comprador pode antecipar as chaves sem multa.' }));
    ok('gera (302)', r.status === 302, r.status + ' ' + r.html.match(/<li>[^<]*/g));
    const telaResultado = await (await fetch(BASE + r.destino, { headers: admin })).text();
    ok('sem e-mail configurado, o resultado avisa e os documentos continuam lá',
      /O aviso por e-mail não saiu/.test(telaResultado) && /ainda não está configurado/.test(telaResultado)
      && /documentos prontos/.test(telaResultado));
    let doc = await contratoGerado(r.destino, admin);
    ok('contrato com a intermediadora', doc.includes('IMOBILIÁRIA HORIZONTE LTDA, pessoa jurídica de direito privado, inscrita no CNPJ sob nº 98.765.432/0001-98, com CRECI jurídico nº 4321-J, com sede na Avenida Central, 500 - Sala 10, CEP 13.000-100, Campinas-SP, neste ato representada por Fernanda Lima Souza, sócia,'));
    ok('observação 2 com a permuta', /\n2\) As partes ajustam que a correção INCC sobre o débito de R\$ 350\.000,00/.test(doc));
    ok('observação 3', /\n3\) O comprador pode antecipar as chaves sem multa\./.test(doc));
    ok('item II com os dados digitados', doc.includes('Alvará de Construção nº: 777/2025') && doc.includes('entrega do Imóvel: 30/06/2029.'));
    ok('3.2 e 3.3', doc.includes('vigentes em 01/09/2025, para o tipo padronizado 101 (Cento e um),')
      && doc.includes('construção das Lojas nº 01 e 02, e suas vagas de garagem, subrogando'));
    ok('nenhum placeholder sobrando', !/\[[A-Z0-9_]+\]/.test(doc), doc.match(/\[[A-Z0-9_]+\]/g));

    const telaEmp = await (await fetch(BASE + '/empreendimentos/mirante/editar', { headers: admin })).text();
    ok('o que o admin digitou foi salvo no empreendimento', /name="alvaraConstrucao"\s+value="777\/2025"/.test(telaEmp));
    ok('a tela do empreendimento mostra os 8 campos', ['registroIncorporacao', 'patrimonioAfetacao', 'enderecoImovel',
      'alvaraConstrucao', 'dataEntrega', 'dataOrcamento', 'tipoPadronizado', 'areasSubRogadas']
      .every((n) => telaEmp.includes(`name="${n}"`)));

    console.log('\n=== reabrir ===');
    const reaberta = await (await fetch(BASE + caminho, { headers: admin })).text();
    ok('intermediadora volta marcada', /name="intermediadoraConsta" value="1" id="intermediadoraConsta" checked/.test(reaberta));
    ok('com os dados', /name="intermediadoraCreci"[^>]*value="4321-J"/.test(reaberta));
    ok('observações voltam', /O comprador pode antecipar/.test(reaberta));

    if (OUTRA) {
      const outra = await (await fetch(BASE + `/operacoes/${OUTRA.clienteId}/${OUTRA.unidadeId}/emitir`, { headers: admin })).text();
      ok('outra venda: dados da intermediadora sugeridos', /name="intermediadoraRazaoSocial"[^>]*value="IMOBILIÁRIA HORIZONTE/.test(outra));
      ok('mas a caixa vem desmarcada', /id="intermediadoraConsta" (?!checked)/.test(outra) && !/id="intermediadoraConsta" checked/.test(outra));
    } else {
      console.log('  (sem outra operação com compra e venda no banco de teste: sugestão não testada)');
    }

    console.log('\n=== corretor gera, sem conseguir mudar o empreendimento ===');
    r = await enviar(caminho, carla, envioJoao([idCv], { registroIncorporacao: 'ALTERADO PELO CORRETOR', alvaraConstrucao: '0/0000' }));
    ok('corretor gera (302)', r.status === 302, r.status);
    doc = await contratoGerado(r.destino, carla);
    ok('o contrato usa o cadastro, não o que o corretor mandou', doc.includes('Alvará de Construção nº: 777/2025') && !/ALTERADO PELO CORRETOR/.test(doc));
    ok('sem intermediadora, o bloco some', !/INTERMEDIADORA|HORIZONTE/.test(doc));
    ok('sem observação, só a 1)', !/\n2\) /.test(doc) && /Obs\.: 1\)/.test(doc));
    // Quem gerou aparece na operação, com o papel (pedido de 17/11/2026).
    const telaContratos = await (await fetch(BASE + '/contratos', { headers: admin })).text();
    ok('Contratos mostra "gerado por Carla Corretora (Corretor)"',
      /gerado por\s*<strong[^>]*>Carla Corretora<\/strong>\s*\(Corretor\)/.test(telaContratos));
    const telaEmp2 = await (await fetch(BASE + '/empreendimentos/mirante/editar', { headers: admin })).text();
    ok('o cadastro do empreendimento continua intacto', /name="alvaraConstrucao"\s+value="777\/2025"/.test(telaEmp2));

    console.log('\n=== editar pelo cadastro do empreendimento ===');
    const form = new URLSearchParams({ nome: 'Residencial Mirante', status: 'ativo', alvaraConstrucao: '888/2026' });
    await fetch(BASE + '/empreendimentos/mirante', { method: 'POST', redirect: 'manual', headers: { ...admin, 'Content-Type': 'application/x-www-form-urlencoded' }, body: form });
    const telaEmp3 = await (await fetch(BASE + '/empreendimentos/mirante/editar', { headers: admin })).text();
    ok('salvar pela tela do empreendimento grava', /name="alvaraConstrucao"\s+value="888\/2026"/.test(telaEmp3));

    console.log('\n=== SCP: aporte em branco e asteriscos (achados no teste em produção, 17/11/2026) ===');
    // A única operação com Termo SCP no banco-demo: cliente 36, unidade 4.
    const caminhoScp = '/operacoes/36/4/emitir';
    const telaScp = await (await fetch(BASE + caminhoScp, { headers: admin })).text();
    const idScp = (telaScp.match(/name="contratoIds" value="([^"]+)" data-chave="scp"/) || [])[1];
    ok('profissão e RG com asterisco ligado ao SCP', /Profissão <span class="obrig" data-obrig-para="[^"]*\bscp\b/.test(telaScp)
      && /RG <span class="obrig" data-obrig-para="[^"]*\bscp\b/.test(telaScp));
    // Desde 17/11/2026 o SCP também pede a qualificação completa: o Distrato e
    // a Quitação leem nacionalidade e estado civil do cadastro.
    ok('nacionalidade com asterisco também no SCP', /Nacionalidade <span class="obrig" data-obrig-para="[^"]*\bscp\b/.test(telaScp));
    ok('valor do aporte sem asterisco fixo', /Valor do aporte \(R\$\)<\/label>/.test(telaScp));
    const envioScp = (extra = {}) => ({
      tipoPessoa: 'pf', dataDocumento: '2026-11-17', nome: 'Investidor Teste', cpfCnpj: '529.982.247-25',
      nacionalidade: 'brasileiro', estadoCivil: 'Solteiro(a)', orgaoEmissorRg: 'SSP/ES',
      profissao: 'engenheiro', rg: '1234567', endereco: 'Rua de Teste, 1, Campinas/SP',
      parcelaTipo: ['Entrada', 'Mensal'], parcelaValor: ['10.000,00', '1.000,00'], parcelaQtd: ['1', '12'],
      parcelaVencimento: ['2026-12-01', '2027-01-01'], parcelaReajustavel: ['Não', 'Não'], parcelaIndice: ['', ''],
      parcelaForma: ['Transferência/PIX', 'Transferência/PIX'], contratoIds: [idScp], ...extra
    });
    r = await enviar(caminhoScp, admin, envioScp({ valorAporte: '' }));
    ok('aporte em branco gera, com a soma das parcelas', r.status === 302, r.status + ' ' + (r.html.match(/<small class="erro-campo">[^<]*/g) || ''));
    const reabertaScp = await (await fetch(BASE + caminhoScp, { headers: admin })).text();
    ok('e o formulário reabre com o aporte usado (R$ 22.000,00)', /name="valorAporte"[^>]*value="22\.000,00"/.test(reabertaScp));
    r = await enviar(caminhoScp, admin, envioScp({ valorAporte: '', parcelaTipo: [], parcelaValor: [], parcelaQtd: [],
      parcelaVencimento: [], parcelaReajustavel: [], parcelaIndice: [], parcelaForma: [] }));
    ok('sem aporte e sem parcelas: recusa', r.status === 422 && /Informe ao menos uma parcela/.test(r.html), r.status);
    r = await enviar(caminhoScp, admin, envioScp({ valorAporte: '', profissao: '', rg: '' }));
    ok('SCP sem profissão e RG: recusa apontando os dois', r.status === 422 && /Informe a profissão/.test(r.html) && /Informe o RG/.test(r.html), r.status);
    r = await enviar(caminhoScp, admin, envioScp({ nacionalidade: '', estadoCivil: '' }));
    ok('SCP sem nacionalidade e estado civil: recusa', r.status === 422 && /Informe a nacionalidade/.test(r.html) && /Informe o estado civil/.test(r.html), r.status);

    console.log('\n=== pessoa jurídica, à vista (achados no teste em produção, 17/11/2026) ===');
    const pjAVista = (extra = {}) => envioJoao([idCv], { ...INCORPORACAO, tipoPessoa: 'pj', nome: 'Empresa Teste Ltda',
      cpfCnpj: '11.222.333/0001-81', nacionalidade: '', estadoCivil: '', profissao: '', rg: '', orgaoEmissorRg: '',
      formaAquisicao: 'À vista', formaPagamentoAVista: 'Transferência/PIX', parcelaTipo: [], parcelaValor: [], parcelaQtd: [],
      parcelaVencimento: [], parcelaReajustavel: [], parcelaIndice: [], parcelaForma: [], ...extra });
    r = await enviar(caminho, admin, pjAVista());
    ok('à vista sem data do pagamento: recusa', r.status === 422 && /Informe a data do pagamento à vista/.test(r.html), r.status);
    r = await enviar(caminho, admin, pjAVista({ dataPagamentoAVista: '2026-12-01' }));
    ok('PJ à vista gera (302)', r.status === 302, r.status + ' ' + (r.html.match(/<small class="erro-campo">[^<]*/g) || ''));
    const resPj = await (await fetch(BASE + r.destino, { headers: admin })).text();
    ok('sem aviso de nacionalidade, RG etc. em branco', !/COMPRADOR_(NACIONALIDADE|ESTADO_CIVIL|PROFISSAO|RG|ORGAO)/.test(resPj),
      (resPj.match(/campo\(s\) em branco[^<]*/g) || []).join(' '));
    ok('à vista lança 1 parcela no Financeiro', /1 parcela\(s\) lançada\(s\) no Financeiro/.test(resPj));
    const telaContratos2 = await (await fetch(BASE + '/contratos', { headers: admin })).text();
    const nomeAdmin = (telaContratos2.match(/gerado por\s*<strong[^>]*>([^<]+)<\/strong>\s*\(Admin\)/) || [])[1];
    ok('gerado de novo pelo admin: "gerado por <admin> (Admin)"', Boolean(nomeAdmin), nomeAdmin);
    doc = await contratoGerado(r.destino, admin);
    ok('contrato: Nome, CNPJ e endereço, sem rótulos de pessoa física',
      /Nome: Empresa Teste Ltda\s*\nCNPJ: 11\.222\.333\/0001-81\s*\nEndereço para correspondência/.test(doc),
      (doc.match(/Nome: Empresa[\s\S]{0,200}/) || [])[0]);
    const fin = await (await fetch(BASE + '/financeiro', { headers: admin })).text();
    ok('Financeiro mostra o pagamento à vista de R$ 500.000,00', /Pagamento à vista — venc\. 01\/12\/2026/.test(fin)
      && /R\$\s*500\.000,00/.test(fin));
  } catch (e) {
    falhas++;
    console.error(e);
  } finally {
    app.kill();
    console.log(falhas ? `\n${falhas} FALHA(S)` : '\nTudo certo');
    if (/Error|erro ao/i.test(logApp)) console.log('--- log do app ---\n' + logApp.slice(-1500));
    process.exit(falhas ? 1 : 0);
  }
})();
