const fs = require('fs');
const path = require('path');
const nodemailer = require('nodemailer');
const caminhos = require('../caminhos');
const usuarios = require('./usuarios');

/**
 * Aviso de contrato gerado, por e-mail, com os documentos anexados.
 *
 * Sai direto do sistema (antes era o n8n que mandava), pela conta de e-mail
 * da incorporadora (Google Workspace), com uma "senha de app". Dois e-mails:
 *   - para quem gerou (o e-mail do login dele, ou o "Recebe aviso em");
 *   - para os administradores ativos com e-mail, dizendo quem gerou.
 *
 * O aviso é um extra: se o e-mail não estiver configurado ou falhar, o
 * contrato continua gerado e a tela diz que o aviso não saiu.
 */

const CONFIG = () => ({
  host: process.env.SMTP_HOST || 'smtp.gmail.com',
  port: parseInt(process.env.SMTP_PORTA || '587', 10),
  usuario: (process.env.SMTP_USUARIO || '').trim(),
  // A senha de app do Google vem em quatro grupos com espaço; aceita das duas formas.
  senha: (process.env.SMTP_SENHA || '').replace(/\s+/g, ''),
  remetente: (process.env.AVISO_REMETENTE || '').trim(),
  // Destino fixo: com ele, todo aviso vai só para este endereço (ou lista,
  // separada por vírgula), e ninguém precisa ter e-mail cadastrado em
  // Usuários. Foi o que a incorporadora preferiu: um e-mail da empresa recebe tudo.
  destinoFixo: (process.env.AVISO_PARA || '').split(',').map((e) => e.trim()).filter(Boolean)
});

function configurado() {
  const c = CONFIG();
  return Boolean(c.usuario && c.senha);
}

// Os testes trocam o transporte por um que só guarda as mensagens.
let transporteDeTeste = null;
function usarTransporte(t) { transporteDeTeste = t; }

function transporte() {
  if (transporteDeTeste) return transporteDeTeste;
  const c = CONFIG();
  return nodemailer.createTransport({
    host: c.host,
    port: c.port,
    secure: c.port === 465,
    auth: { user: c.usuario, pass: c.senha },
    // Sem isso, um servidor de e-mail lento seguraria a tela de resultado.
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 20000
  });
}

function remetente() {
  const c = CONFIG();
  return `"Sistema de Contratos" <${c.remetente || c.usuario}>`;
}

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function dataHora(d = new Date()) {
  return d.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'short' });
}

/** '/storage/documentos/x.docx' -> caminho no disco, só se estiver dentro do storage. */
function arquivoDoDocumento(caminhoPublico) {
  const relativo = String(caminhoPublico || '').replace(/^\/storage\//, '');
  const raiz = path.resolve(caminhos.STORAGE);
  const absoluto = path.resolve(raiz, relativo);
  if (!absoluto.startsWith(raiz + path.sep) || !fs.existsSync(absoluto)) return null;
  return absoluto;
}

function montarMensagem({ para, paraAdmin, cliente, unidade, empreendimento, usuario, gerados }) {
  const onde = [unidade ? `unidade ${unidade.numero}` : null, empreendimento ? empreendimento.nome : null]
    .filter(Boolean).join(', ');
  const assunto = `Contrato pronto — ${cliente.nome}${onde ? ` (${onde})` : ''}`;

  const itens = gerados.map((g) => `<li>${esc(g.tipo)}</li>`).join('');
  const quem = usuario ? usuario.nome : 'alguém da equipe';
  const papel = usuario ? ({ corretor: 'Corretor', admin: 'Administrador' }[usuario.papel] || '') : '';
  const comBranco = gerados.filter((g) => g.camposSemValor && g.camposSemValor.length);

  const html = `
    <div style="font-family: Arial, sans-serif; font-size: 14px; color: #16232b; line-height: 1.5;">
      <p style="margin: 0 0 12px;"><strong style="color: #0d3444;">${esc(assunto)}</strong></p>
      ${paraAdmin ? `<p style="margin: 0 0 12px;">Gerado por <strong>${esc(quem)}</strong>${papel ? ` (${esc(papel)})` : ''} em ${esc(dataHora())}.</p>` : ''}
      <p style="margin: 0 0 6px;">Os documentos estão anexados a este e-mail:</p>
      <ul style="margin: 0 0 12px;">${itens}</ul>
      ${comBranco.length ? `<p style="margin: 0 0 12px; color: #b45309;">Atenção: ${comBranco.length} documento(s) saíram com campos em branco. Confira antes de enviar para assinatura.</p>` : ''}
      <p style="margin: 16px 0 0; font-size: 12px; color: #5b6b76;">
        Os anexos têm dados pessoais do cliente. Não encaminhe para fora da empresa.<br>
        Mensagem automática do Sistema de Contratos.
      </p>
    </div>`;

  const texto = [
    assunto,
    paraAdmin ? `Gerado por ${quem}${papel ? ` (${papel})` : ''} em ${dataHora()}.` : '',
    'Documentos anexados:',
    ...gerados.map((g) => `- ${g.tipo}`),
    comBranco.length ? `Atenção: ${comBranco.length} documento(s) com campos em branco.` : '',
    '',
    'Os anexos têm dados pessoais do cliente. Não encaminhe para fora da empresa.'
  ].filter((l) => l !== '').join('\n');

  const anexos = gerados
    .map((g) => ({ g, arquivo: arquivoDoDocumento(g.arquivo) }))
    .filter((x) => x.arquivo)
    .map(({ g, arquivo }) => ({ filename: `${g.tipo} - ${cliente.nome}${path.extname(arquivo)}`, path: arquivo }));

  return { from: remetente(), to: para, subject: assunto, html, text: texto, attachments: anexos };
}

/**
 * Manda os avisos de uma emissão. Nunca lança erro: devolve o que aconteceu,
 * para a tela de resultado mostrar.
 */
async function avisarContratoGerado({ cliente, unidade, empreendimento, usuario, gerados }) {
  const resultado = { enviados: [], falhas: [], motivo: null };
  if (!gerados || !gerados.length) return resultado;

  if (!configurado()) {
    resultado.motivo = 'O envio de e-mail ainda não está configurado no servidor.';
    return resultado;
  }

  const fixo = CONFIG().destinoFixo;
  if (fixo.length) {
    // Um e-mail só, com "Gerado por", para o endereço fixo. O e-mail de quem
    // gerou não importa aqui, então não há falha por falta dele.
    try {
      await transporte().sendMail(montarMensagem({ para: fixo.join(', '), paraAdmin: true, cliente, unidade, empreendimento, usuario, gerados }));
      resultado.enviados.push({ papel: 'destino fixo', para: fixo.join(', ') });
    } catch (erro) {
      console.error(`Aviso por e-mail para ${fixo.join(', ')} falhou: ${erro.message}`);
      resultado.falhas.push({ papel: fixo.join(', '), erro: traduzirErro(erro) });
    }
    return resultado;
  }

  const doUsuario = usuarios.emailDe(usuario);
  // Quem gerou já recebe o seu; não precisa receber o dos administradores também.
  const admins = [...new Set(usuarios.emailsDeAdmins())].filter((e) => e !== doUsuario);

  const envios = [];
  if (doUsuario) envios.push({ para: doUsuario, paraAdmin: false, papel: 'quem gerou' });
  if (admins.length) envios.push({ para: admins.join(', '), paraAdmin: true, papel: 'administradores' });

  if (!doUsuario) resultado.falhas.push({ papel: 'quem gerou', erro: 'seu usuário não tem e-mail cadastrado' });
  if (!envios.length) {
    resultado.motivo = 'Nenhum destinatário com e-mail cadastrado.';
    return resultado;
  }

  const t = transporte();
  for (const envio of envios) {
    try {
      await t.sendMail(montarMensagem({ ...envio, cliente, unidade, empreendimento, usuario, gerados }));
      resultado.enviados.push({ papel: envio.papel, para: envio.para });
    } catch (erro) {
      console.error(`Aviso por e-mail para ${envio.papel} falhou: ${erro.message}`);
      resultado.falhas.push({ papel: envio.papel, erro: traduzirErro(erro) });
    }
  }
  return resultado;
}

function traduzirErro(erro) {
  const m = String((erro && erro.message) || erro);
  if (/Invalid login|Username and Password not accepted|535/i.test(m)) return 'o servidor de e-mail recusou o usuário ou a senha de app';
  if (/ETIMEDOUT|ECONNREFUSED|ENOTFOUND|timeout/i.test(m)) return 'não foi possível conectar ao servidor de e-mail';
  return m.slice(0, 160);
}

// Para a tela de Usuários: com destino fixo, o e-mail de cada pessoa não é usado.
function destinoFixo() {
  return CONFIG().destinoFixo;
}

module.exports = { configurado, avisarContratoGerado, montarMensagem, usarTransporte, destinoFixo };
