# 📡 Radar Fiscal

Monitor que avisa no **Discord** e/ou **Telegram** quando sai
uma **Nota Técnica**, um **pacote de Schemas XML**, um **aviso de implantação** ou uma notícia de
**NF-e, NFC-e, MDF-e e NFS-e Padrão Nacional** 

Cada alerta mostra o documento fiscal, o tipo, a data, um resumo e o **link direto**:

```
🚨 NF-e · NFC-e · MDF-e        ♻️ NF-e · NFC-e
AVISO: Alteração em datas      Nota Técnica 2025.002 v1.53
de implantação de NTs          Atualizado: v1.50 → v1.53 • Nota Técnica • Reforma Tributária
```

## O que é monitorado

| Área | Fontes |
|---|---|
| **NF-e / NFC-e** | Portal Nacional: Informes, Notas Técnicas, Schemas (Pacotes de Liberação), Informes Técnicos (CFOP/NCM/cClassTrib) |
| **Reforma Tributária (IBS/CBS)** | Atos e Atos Técnicos RFB/CGIBS; detecção automática do tema em qualquer fonte |
| **MDF-e, NFC-e, NF-e (SVRS)** | Avisos e Notícias (datas de implantação das NTs!) + documentos do MDF-e (NT, schemas, manuais) |
| **NFS-e Nacional** | Notícias, *Atualizações e Implantações*, documentação (Produção e Prod. Restrita), RTC (NTs, anexos, XSD), APIs |
| **Bibliotecas** | nfephp (`sped-nfe`, `sped-mdfe`, `sped-da`, `sped-common`, `sped-gtin`): releases **e commits relevantes**, nfse-php, OpenAC NFSe Nacional, nfelib |
| **Agregador** | Blog TecnoSpeed (só o que for fiscal) |

`npm run fontes` lista tudo. As bibliotecas são o **sinal antecipado**: o commit *"inclusão dos schemes PL_010h"* no
`sped-nfe` aparece antes da release.

## Como funciona

1. Baixa cada fonte (timeout, retry com backoff, cookies, cabeçalhos de navegador). **Uma fonte que falha não derruba as outras.**
2. Extrai **só os itens** (título, data, link) com seletores específicos por fonte - ignora banners, `__VIEWSTATE`, contadores e horários, que são a causa clássica de falso positivo.
3. Compara com `data/state.json` e separa **novos** e **atualizados** (ex.: `NT 2025.002` de v1.50 para v1.53).
4. Junta duplicatas (o mesmo aviso aparece nos portais de MDF-e, NFC-e e NF-e: vira **um** alerta) e envia.
5. Só grava o estado se o alerta foi **entregue** (nada se perde por erro de Discord/Telegram). O workflow só faz commit se o JSON mudou.

**Primeira execução:** não envia dezenas de alertas antigos. Registra tudo como *baseline* e manda **um** resumo
("Radar Fiscal ativo" + 8 últimas publicações). Fonte adicionada depois também entra em baseline silencioso.

**Proteções:** fonte que passa a devolver 0 itens (layout mudou) é tratada como quebrada; após 3 execuções seguidas
com falha você recebe **um** aviso 🩺 (e outro quando ela voltar); mais de 10 novidades de uma só fonte viram um resumo.

## Configuração (5 passos)

1. Suba estes arquivos e confirme que `data/state.json` foi junto.
2. **Settings → Actions → General → Workflow permissions →** *Read and write permissions*.
3. **Settings → Secrets and variables → Actions → New repository secret** (use um ou os dois canais):

   | Secret | Como obter |
   |---|---|
   | `DISCORD_WEBHOOK_URL` | Canal → ⚙️ Editar canal → Integrações → Webhooks → Novo webhook → *Copiar URL* |
   | `TELEGRAM_BOT_TOKEN` | Fale com o **@BotFather** → `/newbot` → copie o token |
   | `TELEGRAM_CHAT_ID` | Mande uma mensagem ao seu bot (ou adicione-o a um grupo) e abra `https://api.telegram.org/bot<TOKEN>/getUpdates`; copie o `chat.id` (grupos são negativos) |

4. **Actions → Radar Fiscal → Run workflow**: primeiro marque **`testar_notificacao`** (confirma os secrets), depois rode **sem marcar nada**: ele faz o baseline, commita o `state.json` e manda o resumo inicial.
5. Pronto. Roda **seg–sex às 07h, 12h e 17h (Brasília)** e manda o **resumo semanal** na sexta às 17h30. Para mudar, edite os `cron` em `.github/workflows/monitor.yml` (são em UTC).

> ⚠️ **Confira o primeiro run.** Alguns portais públicos bloqueiam IPs fora do Brasil, e os runners do GitHub ficam nos EUA.
> Abra o *Summary* do job: ele lista cada fonte com ✅/❌. Se alguma estiver ❌ de forma permanente, veja "Limitações".

## Rodando no seu computador

Roteiro de teste, na ordem (o `.env` precisa estar preenchido; veja `.env.example`):

```bash
npm install
npm run dry-run                                  # 1) baixa tudo e mostra o que enviaria (não envia, não grava)
npm run local -- --testar-notificacao            # 2) mensagem de teste no Discord/Telegram
npm run local -- --amostra=5                     # 3) manda as 5 publicações mais recentes DE VERDADE (formato real)
npm run local -- --estado=teste.json             # 4) baseline em arquivo de teste + resumo "Radar Fiscal ativo"
npm run local -- --estado=teste.json             # 5) de novo: "Nenhuma novidade" (comportamento normal)
```

Para ver um **alerta de novidade de verdade**: depois do passo 4, abra `teste.json`, apague um bloco de item
(ex.: `"NT 2026.008": { ... }` dentro de `nfe-notas-tecnicas`) e rode o passo 5. O item chega como 🆕.
Para ver um **"atualizado"**, troque o valor de `"revisao"` de um item por qualquer outro texto.

Outros comandos: `npm run dry-run -- --only=nfe-notas` (só fontes cujo id começa assim), `npm run fontes`,
`npm run resumo-semanal`, `npm test`. O `--estado=teste.json` (ou `STATE_FILE=...`) usa um arquivo de estado
separado, sem mexer no `data/state.json` que vai para o GitHub.

## Adicionando prefeituras e provedores de NFS-e

Tudo em [src/sources.js](src/sources.js): copie um bloco, ajuste e rode `npm run dry-run -- --only=<id>`.
Há exemplos desligados (`enabled: false`) no fim do arquivo. Escolha o extractor mais estável que a fonte permitir:

**1) A prefeitura/provedor tem RSS?** (o melhor caso)
```js
{
  id: 'prefeitura-sp-nfse',                 // único e estável (é a chave no state.json)
  nome: 'Prefeitura de São Paulo - NFS-e',
  docs: ['NFS-e'],
  url: 'https://exemplo.prefeitura.sp.gov.br/nfse/feed/',
  extrair: feed(),
  filtro: /nfs-?e|nota fiscal de servi/i,   // opcional: só passa o que casar
}
```

**2) Página com lista de itens** (notícias, tabela de documentos): descreva o item com seletores CSS.
```js
{
  id: 'prefeitura-bh-nfse',
  nome: 'Prefeitura de BH - NFS-e',
  docs: ['NFS-e'],
  tipo: 'Prefeitura',
  url: 'https://prefeitura.exemplo.gov.br/nfse/noticias',
  limite: 20,                                // olha só os 20 primeiros da página
  extrair: lista({
    itens: 'ul.noticias li',                 // cada item da lista
    titulo: 'a',                             // seletor relativo ao item (ou função)
    link: 'a',
    data: '.data',                           // se omitir, procura dd/mm/aaaa no título
    resumo: 'p',
  }),
  // http: { relaxedTls: true },             // se aparecer erro de certificado
}
```
Opções do `lista()`: `itens` (obrigatório), `titulo`, `link`, `data`, `resumo`, `id`, `revisao`, `identidade`, `ignorar`.
Cada uma aceita **seletor CSS** ou **função** `({ $el, texto, attr, url, ... }) => valor`.
`revisao: 'titulo'` faz o item aparecer como **atualizado** se o título mudar (ex.: "v1.0" → "v1.1").

**3) Página sem lista nenhuma** (um texto que de vez em quando muda): monitore o texto de uma região e veja as linhas acrescentadas.
```js
extrair: pagina({
  seletor: 'main .conteudo',                 // região estável - evite o <body> inteiro
  remover: ['.banner', 'footer'],
  descartarLinhas: [/\d{2}:\d{2}/, /visitas?:/i],   // horários, contadores...
}),
```

**Como achar os seletores:** abra a página → F12 → clique com o botão direito no item → *Inspecionar*.
O que importa é o seletor do **item repetido**, não o da página inteira. Se a página só carrega a lista por JavaScript
(a lista não aparece em *Exibir código-fonte*), procure o endereço da API na aba *Network* e use-o como `url`.

## Ajustes comuns (todos em `src/sources.js`)

| Quero... | Faça |
|---|---|
| Desligar uma fonte | `enabled: false` |
| Mais/menos palavras em 🚨 prioridade alta | edite `PRIORIDADE_ALTA` |
| Acompanhar outra lib que **eu** uso | copie `githubReleases('dono/repo', ['NF-e'])` (ex.: `nfephp-org/sped-cte`). Só funciona para repositórios que publicam *Releases* no GitHub - confira em `github.com/dono/repo/releases.atom` |
| Receber alerta de falha mais cedo/tarde | `falhasParaAlertar: 1` na fonte (padrão: 3) |
| Limitar rajadas | variável `MAX_ALERTAS_POR_FONTE` (padrão 10) |
| Desligar o resumo inicial | variável `RESUMO_INICIAL=false` |

## Limitações (sem enrolação)

- **Bloqueio de IP estrangeiro**: se algum portal oficial recusar o runner do GitHub, a fonte aparece ❌ no *Summary* e você é avisado 🩺. Alternativas: usar o agregador/RSS equivalente ou rodar um *self-hosted runner* num servidor no Brasil.
- **Layout dos portais muda**: os seletores foram validados nas páginas reais em 26/11/2026. Se um quebrar, você recebe o aviso 🩺; ajuste o seletor em `sources.js` (os testes em `test/` mostram a estrutura esperada). Os IDs `tipoConteudo=` do Portal NF-e também podem mudar.
- **Arquivo trocado sem mudar título/data/link** (mesmo URL) não é detectado. Para pacotes críticos, vale conferir o hash no download.
- **GitHub pausa agendamentos após 60 dias sem atividade** no repositório. Como o `state.json` é commitado a cada novidade, isso não costuma acontecer; se acontecer, reative em *Actions*.
- O GitHub pode atrasar execuções agendadas em alguns minutos nos horários de pico.
- Custo: ~1 min por execução. Em repositório público é grátis sem limite; em privado, ~70 min dos 2.000 min/mês gratuitos.

## Estrutura

```
src/sources.js     fontes e seletores (o que você edita)
src/extractors.js  lista(), feed(), pagina() e extractors específicos
src/http.js        download: timeout, retry, cookies, charset, TLS opcional
src/state.js       baseline, novos/atualizados, saúde das fontes, resumo semanal
src/pipeline.js    dedupe, enriquecimento e agrupamento de alertas
src/notifier.js    Discord e Telegram (limites de tamanho, 429, escape de HTML)
src/index.js       orquestração e linha de comando
data/state.json    memória do monitor (commitada pelo workflow)
test/              testes offline com trechos reais dos portais
```
