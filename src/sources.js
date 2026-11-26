/**
 * ===========================================================================
 *  FONTES MONITORADAS  (é aqui que você adiciona/remove coisas)
 * ===========================================================================
 *
 * Campos de cada fonte:
 *   id           identificador único e estável (é a chave no data/state.json)
 *   nome         nome exibido nos alertas
 *   docs         documentos fiscais: 'NF-e' | 'NFC-e' | 'MDF-e' | 'NFS-e' | 'Geral'
 *                (o título do item pode estreitar a lista, ex.: citar só "NFC-e")
 *   tipo         fixa o tipo do item ('Nota Técnica', 'Schema XML'...).
 *                Omita para deduzir pelo título; use `tipoPadrao` como reserva.
 *   url          página, feed RSS/Atom...
 *   extrair      extractor (veja src/extractors.js): lista(), feed(), pagina()...
 *   limite       só considera os N primeiros itens (na ordem da página). 0 = todos.
 *                Páginas mostram o mais novo primeiro, então 30–40 já sobra.
 *   filtro       RegExp: só passa o que casar com título+resumo
 *   excluir      RegExp: descarta o que casar
 *   prioridade   'normal' (padrão) | 'baixa'  (alta é deduzida pelas palavras abaixo)
 *   minItens     abaixo disso a fonte é considerada QUEBRADA (padrão 1): protege
 *                contra seletor desatualizado devolvendo lista vazia "com sucesso"
 *   falhasParaAlertar  execuções falhas seguidas antes de avisar (padrão 3)
 *   enabled      false desliga a fonte sem apagar a configuração
 *   http         { timeoutMs, tentativas, relaxedTls, headers }
 *                relaxedTls: true => aceita certificado/TLS ruim (comum na SEFAZ)
 */
import {
  lista, feed, pagina, atualizacoesNfse,
  identNota, identPacote, resumoDoParagrafo, linkDownloadSvrs, textoLimpo,
} from './extractors.js';
import { chaveTexto, cortar, limpar } from './utils.js';

// ---------------------------------------------------------------------------
// Palavras que elevam um item a prioridade ALTA (🚨 vermelho no Discord)
// ---------------------------------------------------------------------------
export const PRIORIDADE_ALTA =
  /obrigatoriedade|prazo|adiament|prorroga|altera[cç][aã]o em datas|datas? de implanta|em produ[cç][aã]o|vig[eê]ncia|revoga|rejei[cç][aã]o|split payment|cnpj alfanum|ato (conjunto|t[eé]cnico)|calend[aá]rio/i;

/** Filtro para agregadores genéricos: só o que for fiscal. */
const FILTRO_FISCAL =
  /NF-?e|NFC-?e|MDF-?e|NFS-?e|nota fiscal|notas fiscais|reforma tribut|\bIBS\b|\bCBS\b|\bSPED\b|\bCT-?e\b|SEFAZ|tribut|fiscal/i;

// ---------------------------------------------------------------------------
// Atalhos de URL
// ---------------------------------------------------------------------------
const PORTAL_NFE = 'https://www.nfe.fazenda.gov.br/portal';
const SVRS = 'https://dfe-portal.svrs.rs.gov.br';
const NFSE = 'https://www.gov.br/nfse/pt-br';
const nfeConteudo = (token) => `${PORTAL_NFE}/listaConteudo.aspx?tipoConteudo=${token}`;

// ---------------------------------------------------------------------------
// Fábricas (evitam repetir seletores)
// ---------------------------------------------------------------------------

/**
 * Portal SVRS (MDF-e, NFC-e, NF-e): avisos e notícias usam
 *   <article class="conteudo-lista__item"> + <time> + <h2><a id="#3022">
 * O id numérico do <a> é o identificador estável do aviso.
 */
function svrsComunicados({ sistema, secao, docs }) {
  const rotulo = secao === 'Avisos' ? 'Avisos' : 'Notícias';
  return {
    id: `svrs-${sistema.toLowerCase()}-${secao.toLowerCase()}`,
    nome: `SVRS ${docs[0]} - ${rotulo}`,
    docs,
    tipo: secao === 'Avisos' ? 'Aviso' : 'Notícia',
    url: `${SVRS}/${sistema}/${secao}`,
    limite: 25,
    http: { timeoutMs: 40_000 }, // /Noticias chega a 3 MB (imagens embutidas)
    extrair: lista({
      itens: 'article.conteudo-lista__item',
      titulo: 'h2 a',
      data: 'time',
      // O HTML do SVRS aninha <p><p>: o 1º <p> fica vazio, então junta todos.
      // É aqui que vêm as datas de implantação ("postergadas de 16-nov PARA 14-DEZ").
      resumo: ({ $el }) => textoLimpo($el.find('p')),
      id: ({ $el }) => $el.find('h2 a').attr('id')?.replace('#', ''),
      link: ({ id, url }) => (id ? `${new URL(url).origin}/${sistema}/${secao}/${id}` : url),
    }),
  };
}

/** Releases (Atom) de um repositório do GitHub: sinal de que a biblioteca se adaptou. */
function githubReleases(repo, docs, extra = {}) {
  const projeto = repo.split('/')[1];
  return {
    id: `gh-${projeto.toLowerCase()}`,
    nome: `GitHub ${repo} - releases`,
    docs,
    tipo: 'Release de biblioteca',
    url: `https://github.com/${repo}/releases.atom`,
    // O título do Atom vem como "v5.2.11: Merge pull request #1406..." - vira "sped-nfe v5.2.11".
    extrair: feed({
      transformar: (item) => {
        const tag = decodeURIComponent(item.link.split('/releases/tag/')[1] ?? '');
        if (!tag) return item;
        const nota = item.titulo.startsWith(tag) ? item.titulo.slice(tag.length).replace(/^[:\s]+/, '') : item.titulo;
        return { ...item, titulo: `${projeto} ${tag}`, rotulo: tag, resumo: cortar(nota || item.resumo, 300) };
      },
    }),
    limite: 10,
    ...extra,
  };
}

/** Páginas de documentação do gov.br/nfse (links para PDF/XLSX/ZIP/XSD). */
function nfseDocumentacao({ id, nome, caminho, tipoPadrao = 'Documentação' }) {
  return {
    id,
    nome,
    docs: ['NFS-e'],
    tipoPadrao,
    url: `${NFSE}/biblioteca/documentacao-tecnica/${caminho}`,
    limite: 0, // a página não é ordenada por data: olha tudo
    extrair: lista({
      itens: '#content-core a[href]',
      ignorar: ({ $el }) => {
        const href = $el.attr('href') ?? '';
        return limpar($el.text()).length < 8                       // "aqui", "link"...
          || /^mailto:/i.test(href)
          || !/\.(pdf|xlsx?|zip|xsd|docx?)(\?|$)|documentacao-tecnica\//i.test(href);
      },
      revisao: 'titulo', // título contém a versão: mudou o título => atualizado
    }),
  };
}

// ===========================================================================
// LISTA DE FONTES
// ===========================================================================
export const fontes = [
  // -------------------------------------------------------------------------
  // NF-e / NFC-e - Portal Nacional (nfe.fazenda.gov.br)
  // Páginas ASP.NET: exigem cookie (tratado em http.js). Os links são
  // exibirArquivo.aspx?conteudo=<token>; o <a> contém .tituloConteudo.
  // -------------------------------------------------------------------------
  {
    id: 'nfe-informes',
    nome: 'Portal NF-e - Informes (home)',
    docs: ['NF-e', 'NFC-e'],
    tipo: 'Informe',
    url: `${PORTAL_NFE}/principal.aspx`,
    // Só a grade de informes: ignora banners, contadores e o __VIEWSTATE da página.
    extrair: lista({
      itens: '#ctl00_ContentPlaceHolder1_gdvInformes tr',
      titulo: 'a.linkInformes',
      link: 'a.linkInformes',
      data: 'a[id$="hlkDataInforme"]',
    }),
  },
  {
    id: 'nfe-notas-tecnicas',
    nome: 'Portal NF-e - Notas Técnicas',
    docs: ['NF-e', 'NFC-e'],
    tipo: 'Nota Técnica',
    url: nfeConteudo('04BIflQt1aY='),
    limite: 40,
    extrair: lista({
      itens: 'a[href*="exibirArquivo.aspx"]',
      titulo: ({ $el }) => $el.text(),
      resumo: resumoDoParagrafo,
      identidade: identNota, // "NT 2025.002" + versão => detecta "v1.52 → v1.53"
    }),
  },
  {
    id: 'nfe-schemas',
    nome: 'Portal NF-e - Schemas XML (Pacotes de Liberação)',
    docs: ['NF-e', 'NFC-e'],
    tipo: 'Schema XML',
    url: nfeConteudo('BMPFMBoln3w='),
    limite: 30,
    extrair: lista({
      itens: 'a[href*="exibirArquivo.aspx"]',
      titulo: ({ $el }) => $el.text(),
      resumo: resumoDoParagrafo,
      identidade: identPacote, // "PL 010h"; sem PL no título cai no token do link
      revisao: 'titulo',
    }),
  },
  {
    id: 'nfe-informes-tecnicos',
    nome: 'Portal NF-e - Informes Técnicos (tabelas CFOP/NCM/cClassTrib)',
    docs: ['NF-e', 'NFC-e'],
    tipo: 'Informe Técnico',
    url: nfeConteudo('hXzemuyNHW4='),
    limite: 30,
    extrair: lista({
      itens: 'a[href*="exibirArquivo.aspx"]',
      titulo: ({ $el }) => $el.text(),
      resumo: resumoDoParagrafo,
      identidade: identNota,
    }),
  },
  {
    id: 'rtc-atos-rfb-cgibs',
    nome: 'Portal NF-e - Atos RFB/CGIBS (Reforma Tributária)',
    docs: ['NF-e', 'NFC-e', 'MDF-e', 'NFS-e'],
    tipo: 'Legislação',
    url: nfeConteudo('ECxaPvwFHQE='),
    extrair: lista({
      itens: 'a[href*="exibirArquivo.aspx"]',
      titulo: ({ $el }) => $el.text(),
      resumo: resumoDoParagrafo,
      revisao: 'titulo',
    }),
  },
  {
    id: 'rtc-atos-tecnicos-rfb-cgibs',
    nome: 'Portal NF-e - Atos Técnicos RFB/CGIBS (Reforma Tributária)',
    docs: ['NF-e', 'NFC-e', 'MDF-e', 'NFS-e'],
    tipo: 'Legislação',
    url: nfeConteudo('hXHrw4cadF8='),
    extrair: lista({
      itens: 'a[href*="exibirArquivo.aspx"]',
      titulo: ({ $el }) => $el.text(),
      resumo: resumoDoParagrafo,
      revisao: 'titulo',
    }),
  },

  // -------------------------------------------------------------------------
  // SVRS (dfe-portal.svrs.rs.gov.br) - MDF-e, NFC-e e NF-e
  // Avisos/Notícias trazem as DATAS DE IMPLANTAÇÃO das NTs: informação operacional crítica.
  // Os mesmos avisos aparecem nos 3 portais; o monitor junta duplicatas num alerta só.
  // -------------------------------------------------------------------------
  svrsComunicados({ sistema: 'Mdfe', secao: 'Avisos', docs: ['MDF-e'] }),
  svrsComunicados({ sistema: 'Mdfe', secao: 'Noticias', docs: ['MDF-e'] }),
  svrsComunicados({ sistema: 'Nfce', secao: 'Avisos', docs: ['NFC-e'] }),
  svrsComunicados({ sistema: 'Nfce', secao: 'Noticias', docs: ['NFC-e'] }),
  svrsComunicados({ sistema: 'Nfe', secao: 'Avisos', docs: ['NF-e'] }),
  svrsComunicados({ sistema: 'Nfe', secao: 'Noticias', docs: ['NF-e'] }),
  {
    // Para o MDF-e o SVRS é a fonte primária de manuais, NTs, schemas e tabelas.
    // (Para NF-e/NFC-e os documentos vêm do Portal Nacional acima; ligar também o
    //  /Nfce/Documentos duplicaria alertas.)
    id: 'svrs-mdfe-documentos',
    nome: 'SVRS MDF-e - Documentos (NT, Schemas, Manuais)',
    docs: ['MDF-e'],
    tipoPadrao: 'Documento',
    url: `${SVRS}/Mdfe/Documentos`,
    limite: 0,
    extrair: lista({
      itens: 'article.conteudo-lista__item',
      titulo: 'h2 a',
      data: 'time',
      resumo: 'p',
      link: linkDownloadSvrs, // vem do onclick="download_arquivo_estatico(...)"
      // arquivo reenviado com a mesma URL mas outra data/título => "atualizado"
      revisao: ({ titulo, data }) => `${data ?? ''}|${chaveTexto(titulo)}`,
    }),
  },

  // -------------------------------------------------------------------------
  // NFS-e Padrão Nacional (gov.br/nfse)
  // -------------------------------------------------------------------------
  {
    id: 'nfse-noticias',
    nome: 'NFS-e Nacional - Notícias',
    docs: ['NFS-e'],
    tipo: 'Notícia',
    url: `${NFSE}/noticias`,
    limite: 20,
    extrair: lista({
      itens: '#content-core li:has(h2.titulo a)',
      titulo: 'h2.titulo a',
      link: 'h2.titulo a',
      data: '.descricao .data',
      resumo: '.descricao',
    }),
  },
  {
    // Tabela data | Produção | Produção Restrita: avisa quando uma implantação
    // chega ao ambiente de PRODUÇÃO (item vira "atualizado").
    id: 'nfse-atualizacoes',
    nome: 'NFS-e Nacional - Atualizações e Implantações',
    docs: ['NFS-e'],
    tipo: 'Implantação',
    url: `${NFSE}/biblioteca/documentacao-tecnica/atualizacoes-e-implantacoes`,
    limite: 15,
    extrair: atualizacoesNfse,
  },
  nfseDocumentacao({ id: 'nfse-doc-atual', nome: 'NFS-e Nacional - Documentação atual (Produção)', caminho: 'documentacao-atual' }),
  nfseDocumentacao({ id: 'nfse-doc-restrita', nome: 'NFS-e Nacional - Documentação (Produção Restrita)', caminho: 'producao-restrita' }),
  nfseDocumentacao({ id: 'nfse-doc-rtc', nome: 'NFS-e Nacional - RTC (IBS/CBS): NTs, anexos e XSD', caminho: 'rtc' }),
  {
    // Página só com links para os Swagger das APIs (texto = própria URL): não há
    // "itens" com título, então monitoramos o TEXTO e mostramos as URLs acrescentadas.
    id: 'nfse-doc-apis',
    nome: 'NFS-e Nacional - APIs (Prod. Restrita e Produção)',
    docs: ['NFS-e'],
    tipo: 'Documentação',
    url: `${NFSE}/biblioteca/documentacao-tecnica/apis-prod-restrita-e-producao`,
    extrair: pagina({
      seletor: '#content-core',
      titulo: 'NFS-e Nacional: a página de APIs foi atualizada (nova API ou ambiente)',
    }),
  },

  // -------------------------------------------------------------------------
  // Ecossistema nfephp - quando a biblioteca que usamos se atualiza
  // Releases = versão pronta para uso. Commits = sinal ANTECIPADO (ex.: "inclusão
  // dos schemes PL_010h" aparece dias antes da release).
  // -------------------------------------------------------------------------
  githubReleases('nfephp-org/sped-nfe', ['NF-e', 'NFC-e'], { nome: 'nfephp sped-nfe - releases', tipo: 'Release nfephp' }),
  githubReleases('nfephp-org/sped-mdfe', ['MDF-e'], { nome: 'nfephp sped-mdfe - releases', tipo: 'Release nfephp' }),
  githubReleases('nfephp-org/sped-da', ['NF-e', 'NFC-e', 'MDF-e'], { nome: 'nfephp sped-da (DANFE/DAMDFE) - releases', tipo: 'Release nfephp' }),
  githubReleases('nfephp-org/sped-common', ['NF-e', 'NFC-e', 'MDF-e'], { nome: 'nfephp sped-common - releases', tipo: 'Release nfephp' }),
  githubReleases('nfephp-org/sped-gtin', ['NF-e', 'NFC-e'], { nome: 'nfephp sped-gtin - releases', tipo: 'Release nfephp' }),
  {
    id: 'gh-sped-nfe-commits',
    nome: 'nfephp sped-nfe - commits relevantes (sinal antecipado)',
    docs: ['NF-e', 'NFC-e'],
    tipo: 'Commit nfephp',
    prioridade: 'baixa',
    url: 'https://github.com/nfephp-org/sped-nfe/commits/master.atom',
    extrair: feed(),
    limite: 20,
    // Só commits que falam de NT/schema/PL/Reforma Tributária; descarta "Merge pull request".
    filtro: /NT\s?20\d{2}|\bPL_?\d{3}|sch[ei]ma|\bIBS\b|\bCBS\b|\bRTC\b|reforma|gTrib|cClassTrib|evento|leiaute|layout|cnpj alfa|split|vers[aã]o/i,
    excluir: /^Merge (pull request|branch)/i,
  },

  // -------------------------------------------------------------------------
  // Outras bibliotecas e agregadores (sinal complementar, prioridade baixa)
  // -------------------------------------------------------------------------
  githubReleases('nfse-nacional/nfse-php', ['NFS-e'], { nome: 'nfse-nacional/nfse-php - releases', prioridade: 'baixa' }),
  githubReleases('OpenAC-Net/OpenAC.Net.NFSe.Nacional', ['NFS-e'], { nome: 'OpenAC NFSe Nacional - releases', prioridade: 'baixa' }),
  githubReleases('akretion/nfelib', ['NF-e', 'MDF-e', 'NFS-e'], { nome: 'akretion/nfelib (bindings dos schemas) - releases', prioridade: 'baixa' }),
  {
    id: 'blog-tecnospeed',
    nome: 'Blog TecnoSpeed (agregador)',
    docs: ['Geral'],
    tipo: 'Notícia',
    prioridade: 'baixa',
    url: 'https://blog.tecnospeed.com.br/feed/',
    extrair: feed(),
    limite: 15,
    filtro: FILTRO_FISCAL,
  },

  // -------------------------------------------------------------------------
  // EXEMPLOS DESLIGADOS - copie, ajuste e troque `enabled` para true
  // -------------------------------------------------------------------------
  {
    // Prefeitura/provedor SEM lista estruturada: monitora o TEXTO de uma região da
    // página e mostra as linhas acrescentadas. Escolha um seletor estável e descarte
    // linhas dinâmicas (data de hoje, contador de visitas...).
    id: 'exemplo-prefeitura-pagina',
    enabled: false,
    nome: 'Prefeitura de Exemplo - NFS-e (página)',
    docs: ['NFS-e'],
    tipo: 'Prefeitura',
    url: 'https://prefeitura.exemplo.gov.br/nfse/novidades',
    extrair: pagina({
      seletor: 'main .conteudo',
      remover: ['.banner', '.visitas', 'nav', 'footer'],
      descartarLinhas: [/\d{2}:\d{2}(:\d{2})?/, /visitas?:/i],
      titulo: 'Prefeitura de Exemplo: página de NFS-e foi atualizada',
    }),
    http: { relaxedTls: true },
  },
  {
    // Prefeitura/provedor com feed RSS (o mais simples e mais estável).
    id: 'exemplo-prefeitura-rss',
    enabled: false,
    nome: 'Provedor Exemplo - Notícias NFS-e (RSS)',
    docs: ['NFS-e'],
    url: 'https://provedor.exemplo.com.br/noticias/feed/',
    extrair: feed(),
    filtro: /nfs-?e|nota fiscal de servi/i,
  },
  {
    // Documentos específicos da NFC-e no SVRS (já cobertos pelo Portal Nacional).
    id: 'svrs-nfce-documentos',
    enabled: false,
    nome: 'SVRS NFC-e - Documentos',
    docs: ['NFC-e'],
    tipoPadrao: 'Documento',
    url: `${SVRS}/Nfce/Documentos`,
    limite: 30,
    extrair: lista({
      itens: 'article.conteudo-lista__item',
      titulo: 'h2 a',
      data: 'time',
      resumo: 'p',
      link: linkDownloadSvrs,
      revisao: ({ titulo, data }) => `${data ?? ''}|${chaveTexto(titulo)}`,
    }),
  },
];
