# Sistema de Contratos para Incorporadora

Sistema web que tira a geração de contratos imobiliários do Word manual: o
corretor escolhe o cliente e a unidade, confere os dados num formulário e o
sistema gera os documentos da venda prontos para assinatura, já com preço,
parcelas por extenso, cônjuge, intermediadora e dados da incorporação.

> **Versão de portfólio.** Desenvolvido em 2026 na **Ejota (Empresa Júnior
> PUC-Rio)** para uma incorporadora real. Esta é uma cópia anonimizada,
> publicada com autorização: a marca, o empreendimento, os CNPJs e as pessoas
> são fictícios, e o texto jurídico dos modelos de contrato foi retirado (é do
> cliente). O código e a estrutura são os do projeto entregue.

![Dashboard](docs/img/01-dashboard.jpg)

## O problema

A incorporadora vendia unidades de cada empreendimento por meio de corretores,
e cada venda pedia de três a sete documentos (promessa de compra e venda, anexo,
termos de anuência, adesão a SCP, quitação, distrato). Tudo era preenchido à mão
em modelos do Word: dado copiado errado, CNPJ de um empreendimento indo parar no
contrato de outro, valores sem o extenso, cláusula de cônjuge sobrando quando o
comprador era solteiro.

## O que eu construí

- **Geração de documentos a partir de modelos `.docx`**: placeholders
  (`[COMPRADOR_NOME]`, `[PRECO_TOTAL_EXTENSO]`...) preenchidos com os dados do
  cadastro e do formulário. O gerador também reescreve a estrutura do documento:
  tira o bloco do cônjuge e a coluna de assinatura quando não há cônjuge, monta
  as tabelas de condições de pagamento a partir das parcelas, troca "CPF" por
  "CNPJ" quando o comprador é pessoa jurídica e remove os comentários internos
  dos modelos. Saída em Word e, com LibreOffice no servidor, em PDF.
- **Espelho de vendas**: as unidades de cada empreendimento por situação (livre,
  em negociação, vendida, permutada), com reserva pelo celular.
- **Operações e contratos**: cada venda é uma operação com os documentos que
  ela precisa. Conjuntos prontos ("Compra e venda", "Com financiamento",
  "Adesão à SCP") marcam os documentos certos.
- **Financeiro**: as parcelas de cada contrato viram lançamentos (recebido, a
  vencer, atrasado), com filtros por empreendimento e lançamento manual.
- **Perfis de acesso**: administrador e corretor. O corretor abre no espelho,
  gera documentos e não muda os dados do empreendimento.
- **Aviso por e-mail** quando um contrato fica pronto, para quem gerou e para os
  administradores.
- **Backup e restauração** pela própria tela: cópia automática a cada intervalo,
  download em `.zip` e restauração com cópia de segurança do estado anterior e
  proteção contra caminhos maliciosos no arquivo.
- **Validações** de CPF, CNPJ e CEP, valores por extenso e datas no formato dos
  contratos.

| Espelho de vendas | Gerar documentos |
| --- | --- |
| ![Espelho de vendas](docs/img/02-espelho-de-vendas.jpg) | ![Gerar documentos](docs/img/04-gerar-documentos.jpg) |
| **Contratos** | **Financeiro** |
| ![Contratos](docs/img/03-contratos.jpg) | ![Financeiro](docs/img/05-financeiro.jpg) |

## Como foi entregue

- Levantamento com o cliente a partir dos modelos que ele já usava, mapeando
  cada campo para um placeholder único (o vocabulário está em
  [`templates/README.md`](templates/README.md)).
- Implantação no Render, com banco e documentos num disco persistente
  (`DADOS_DIR`), sem mudança de código entre o computador e a produção.
- Testes em produção com a equipe do cliente; os achados viraram casos de
  teste (estão marcados nos testes com a data).
- Manual do usuário e guia de manutenção entregues ao cliente (não incluídos
  aqui, por terem a marca dele).

## Stack

Node.js 24 · Express 5 · EJS · SQLite (`node-sqlite3-wasm`) · `adm-zip` para
ler e reescrever o `.docx` · Nodemailer · Multer. Sem framework de front-end: as
telas são renderizadas no servidor e funcionam no celular.

```
app.js            servidor, sessão e rotas
routes/           páginas, emissão, usuários, backup, login
services/         regras: geração do documento, formulário, financeiro,
                  backup, aviso por e-mail, validação, valores por extenso
templates/        modelos .docx com os placeholders
views/            telas (EJS)
testes/           testes de ponta a ponta e do gerador
```

## Rodar localmente

```bash
npm install
cp .env.example .env      # defina APP_SENHA e SESSION_SECRET
npm start                 # http://localhost:3000
```

Na primeira subida, o sistema cria o usuário `admin` com a senha de
`APP_SENHA` e preenche dados de exemplo. Para uma base maior de demonstração:

```bash
mkdir dados-local && cp testes/dados/banco-demo.db dados-local/imobiliaria.db
```

## Testes

```bash
npm test
```

Roda 185 verificações em três suítes, cada uma num banco descartável: o gerador
de contratos, o fluxo completo pelo servidor (login, formulário, geração,
permissões do corretor) e o aviso por e-mail. O teste de backup
(`testes/backup-http.test.js`) roda contra um servidor no ar e está descrito no
próprio arquivo.

## Equipe

Fiz 57 dos 68 commits do projeto (abril a dezembro de 2026), do back-end às
telas, os modelos, a implantação e a documentação. Dois colegas da Ejota
participaram da estrutura inicial, e o gerente de projeto da Ejota fez a ponte
com o cliente.
