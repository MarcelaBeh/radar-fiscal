/**
 * Extractors: transformam o corpo (HTML/XML) de uma fonte em uma lista de itens.
 *
 * Contrato de um extractor:   (corpo: string, { url, fonte }) => Item[]
 *
 * Item = {
 *   id        identificador LÓGICO e estável (ex.: "NT 2025.002", token do link)
 *   titulo    texto exibido no alerta
 *   link      URL direta
 *   data      "YYYY-MM-DD" ou null
 *   resumo    texto curto opcional
 *   revisao   string que MUDA quando o item é atualizado (versão, hash...).
 *             Vazia = não rastrear atualizações (só itens novos).
 *   rotulo    como exibir a revisão ("v1.53") - aparece em "v1.52 → v1.53"
 * }
 *
 * Por que extrair itens e não comparar a página inteira?
 * Páginas ASP.NET trazem __VIEWSTATE/tokens, banners, contadores e horários que
 * mudam a cada requisição. Olhando só para os itens (título, data, link), o
 * monitor ignora todo esse ruído e não gera falsos positivos.
 */
import * as cheerio from 'cheerio';
import {
  limpar, cortar, hash, chaveTexto, extrairData, extrairVersao, dataIsoBR,
} from './utils.js';

// ===========================================================================
// Helpers de link e identidade
// ===========================================================================

/** Resolve href relativo; devolve null para "#", javascript:, mailto: etc. */
export function absoluto(href, base) {
  const h = String(href ?? '').trim();
  if (!h || h === '#' || /^(javascript|mailto|tel):/i.test(h)) return null;
  try {
    const u = new URL(h, base);
    u.hash = '';
    return u.toString();
  } catch {
    return null;
  }
}

/**
 * Id estável a partir do link. Os portais da NF-e identificam o documento por um
 * token (`conteudo=` / `Informe=`), que pode vir com espaço (um "+" decodificado):
 * normalizamos para não gerar id diferente a cada requisição.
 */
export function idPorLink(href) {
  try {
    const u = new URL(href);
    const token = u.searchParams.get('conteudo') ?? u.searchParams.get('Informe');
    if (token) return `${u.pathname.split('/').pop().toLowerCase()}:${token.replace(/\s/g, '+')}`;
    return u.pathname + u.search;
  } catch {
    return String(href);
  }
}

const RE_CODIGO_NT = /\b(NT|Nota\s+T[eé]cnica|IT|Informe\s+T[eé]cnico)\b[^\d\n]{0,14}?(\d{4})[.\-/]?(\d{3})(?!\d)/i; // (?!\d) e não \b: "NT2023.002_v1.02" tem "_" colado
const RE_PACOTE = /Pacote\s+de\s+Libera[cç][aã]o\s*(?:n[ºo°.]*\s*)?(\d{3}[a-z]?)/i;

/**
 * Identidade de Notas Técnicas / Informes Técnicos: "NT 2025.002".
 * Várias versões (v1.50, v1.53...) viram o MESMO item com revisões diferentes,
 * o que permite avisar "Atualizado: v1.50 → v1.53".
 */
export function identNota({ titulo, data }) {
  const m = RE_CODIGO_NT.exec(titulo);
  if (!m) return null;
  const prefixo = /^n/i.test(m[1]) ? 'NT' : 'IT';
  const nfce = /NFC-?e/i.test(m[0]) ? ' NFC-e' : ''; // "Nota Técnica NFC-e 2014.001" != NT 2014.001 da NF-e
  const versao = extrairVersao(titulo);
  return {
    id: `${prefixo}${nfce} ${m[2]}.${m[3]}`,
    versao,
    revisao: `${versao ? `v${versao}` : ''}|${data ?? ''}`,
    rotulo: versao ? `v${versao}` : '',
  };
}

/** Identidade de pacotes de schemas: "PL 010h" (letra nova = pacote novo). */
export function identPacote({ titulo, data }) {
  const m = RE_PACOTE.exec(titulo);
  if (!m) return null;
  const versao = extrairVersao(titulo);
  return {
    id: `PL ${m[1].toLowerCase()}`,
    versao,
    revisao: `${versao ? `v${versao}` : ''}|${data ?? ''}`,
    rotulo: versao ? `v${versao}` : '',
  };
}

/** Texto do elemento com espaço nas quebras de linha/blocos (evita "palavraOutra"). */
export function textoLimpo($el) {
  // Copia para um contêiner próprio: assim `find` também enxerga os elementos raiz
  // da seleção (ex.: os próprios <p>) e não alteramos o documento original.
  const raiz = cheerio.load('<x></x>', null, false)('x');
  raiz.append($el.clone());
  raiz.find('br').replaceWith(' ');
  raiz.find('p, div, li, tr, td, th, h1, h2, h3, h4, h5, h6').append(' ');
  return limpar(raiz.text());
}

/** Resumo = texto do parágrafo do link, sem o próprio título (portal da NF-e). */
export function resumoDoParagrafo({ $el }) {
  const pai = $el.closest('p, li, td');
  return limpar(textoLimpo(pai).replace(limpar($el.text()), ''));
}

/**
 * Link de download dos portais SVRS, que usam
 *   onclick="download_arquivo_estatico('MDFE', 2, 'arquivo.zip')"
 * em vez de href.
 */
export function linkDownloadSvrs({ $el, url }) {
  const a = $el.find('h2 a, h3 a').first();
  const m = /download_arquivo_estatico\(\s*'([^']+)'\s*,\s*(\d+)\s*,\s*'([^']+)'\s*\)/.exec(a.attr('onclick') ?? '');
  if (!m) return a.attr('href');
  const [, sistema, tipo, arquivo] = m;
  return `${new URL(url).origin}/${sistema}/DownloadArquivoEstatico/?sistema=${sistema}&tipoArquivo=${tipo}&nomeArquivo=${encodeURIComponent(arquivo)}`;
}

/** Remove sufixos "- Publicada em 30/10/2026" / "(Publicado em ...)" do título. */
const RE_SUFIXO_PUBLICACAO = /\(?\bPublicad[oa]s?\s+em\s+[\d/.]+\)?\.?\s*$/i;

function limparTitulo(t) {
  const texto = limpar(t);
  if (!RE_SUFIXO_PUBLICACAO.test(texto)) return texto;
  // Tira o sufixo e as sobras de separador ("- ", " (", ". ") sem listar travessões
  // na regex (hífen/meia-risca/travessão em classe de caracteres viram intervalo
  // inválido se algum editor trocar um pelo outro). Preserva ")" de "(ZIP)".
  return texto.replace(RE_SUFIXO_PUBLICACAO, '').replace(/[^\p{L}\p{N})\]]+$/u, '').trim();
}

// ===========================================================================
// lista(): extractor genérico para páginas com "lista de itens"
// ===========================================================================

/**
 * Cada opção abaixo aceita um SELETOR CSS (relativo ao item) ou uma FUNÇÃO
 * `(ctx) => valor`, onde ctx = { $, $el, url, texto(sel), attr(sel, nome), titulo, data, id, link }.
 *
 * @param {object} o
 * @param {string}   o.itens       seletor de cada item da lista (obrigatório)
 * @param {string|Function} [o.titulo]   padrão: texto do item
 * @param {string|Function} [o.link]     padrão: href do próprio item (se <a>) ou do 1º <a>
 * @param {string|Function} [o.data]     padrão: 1ª data encontrada no título
 * @param {string|Function} [o.resumo]
 * @param {string|Function} [o.id]       padrão: derivado do link
 * @param {Function} [o.identidade]      ({titulo, link, data}) => {id, revisao, rotulo} | null
 * @param {'titulo'|'conteudo'|Function} [o.revisao]  como detectar "versão atualizada"
 * @param {Function} [o.ignorar]         (ctx) => true para descartar o item
 */
export function lista(o) {
  if (!o?.itens) throw new Error('lista(): a opção "itens" é obrigatória');
  const valor = (spec, ctx) => {
    if (typeof spec === 'function') return spec(ctx);
    if (typeof spec === 'string') return ctx.texto(spec);
    return undefined;
  };

  return (corpo, { url }) => {
    const $ = cheerio.load(corpo);
    const resultado = [];

    $(o.itens).each((_, el) => {
      const $el = $(el);
      const ctx = {
        $, $el, url,
        texto: (sel) => limpar($el.find(sel).first().text()),
        attr: (sel, nome) => $el.find(sel).first().attr(nome) ?? '',
      };
      if (o.ignorar?.(ctx)) return;

      // título e data
      const tituloBruto = limpar(valor(o.titulo, ctx) ?? $el.text());
      if (!tituloBruto) return;
      ctx.data = extrairData(valor(o.data, ctx)) ?? extrairData(tituloBruto);
      ctx.titulo = limparTitulo(tituloBruto);

      // id (quando a opção `id` existe) e link
      const idExplicito = valor(o.id, ctx);
      ctx.id = idExplicito || undefined;
      let href;
      if (typeof o.link === 'function') href = o.link(ctx);
      else if (typeof o.link === 'string') href = ctx.attr(o.link, 'href');
      else href = el.name === 'a' ? $el.attr('href') : $el.find('a[href]').first().attr('href');
      const link = absoluto(href, url);
      ctx.link = link ?? url;

      // identidade e revisão
      const ident = o.identidade?.({ titulo: tituloBruto, link: ctx.link, data: ctx.data }) ?? null;
      let revisao = ident?.revisao ?? '';
      if (!ident) {
        if (o.revisao === 'titulo') revisao = chaveTexto(ctx.titulo);
        else if (o.revisao === 'conteudo') revisao = hash(limpar($el.text()));
        else if (typeof o.revisao === 'function') revisao = o.revisao(ctx) ?? '';
      }
      // item sem link próprio e sem id explícito: o título é a única identidade
      const idPadrao = link ? idPorLink(link) : `t:${hash(chaveTexto(ctx.titulo))}`;

      resultado.push({
        id: ident?.id ?? ctx.id ?? idPadrao,
        titulo: ctx.titulo,
        link: ctx.link,
        data: ctx.data,
        resumo: cortar(valor(o.resumo, ctx) ?? '', 500),
        revisao,
        rotulo: ident?.rotulo ?? '',
        versao: ident?.versao ?? null,
      });
    });
    return resultado;
  };
}

// ===========================================================================
// feed(): RSS 2.0 e Atom (blogs, releases/commits do GitHub)
// ===========================================================================

function textoSemHtml(html) {
  return limpar(cheerio.load(`<div>${html}</div>`).text());
}

/**
 * @param {object} [o]
 * @param {Function} [o.transformar] (item) => item  - ajusta título/resumo de cada entrada
 */
export function feed({ transformar } = {}) {
  return (corpo) => {
    const $ = cheerio.load(corpo, { xmlMode: true });
    const itens = [];
    $('item, entry').each((_, el) => {
      const $e = $(el);
      const filho = (nome) => limpar($e.children(nome).first().text());
      const titulo = filho('title');
      const link = $e.children('link[rel="alternate"]').attr('href')
        || $e.children('link').first().attr('href')
        || filho('link');
      if (!titulo || !link) return;

      const dataTxt = filho('pubDate') || filho('updated') || filho('published') || filho('dc\\:date');
      const parsed = new Date(dataTxt);
      const data = Number.isNaN(parsed.getTime()) ? extrairData(dataTxt) : dataIsoBR(parsed);
      const bruto = $e.children('description, summary, content').first().text();

      const item = {
        id: filho('guid') || filho('id') || link,
        titulo,
        link,
        data,
        resumo: cortar(textoSemHtml(bruto), 300),
        revisao: '',
        rotulo: '',
      };
      itens.push(transformar ? transformar(item) : item);
    });
    return itens;
  };
}

// ===========================================================================
// pagina(): página SEM lista (ex.: prefeituras) - detecta mudança de conteúdo
// ===========================================================================

/**
 * Gera UM item cuja revisão é o hash do texto da região escolhida. Também
 * devolve as `linhas`, que o monitor usa para mostrar o que foi ACRESCENTADO.
 *
 * @param {object} o
 * @param {string}   [o.seletor='body']  região estável da página (evite o body inteiro!)
 * @param {string[]} [o.remover]         seletores a descartar (banners, contadores...)
 * @param {RegExp[]} [o.descartarLinhas] linhas dinâmicas a ignorar (horas, "visitas: 123"...)
 * @param {string}   [o.titulo]
 */
export function pagina(o = {}) {
  const { seletor = 'body', remover = [], descartarLinhas = [], titulo } = o;
  return (corpo, { url, fonte }) => {
    const $ = cheerio.load(corpo);
    $(['script', 'style', 'noscript', 'iframe', ...remover].join(',')).remove();
    const raiz = $(seletor).first();
    if (!raiz.length) return [];

    const html = (raiz.html() ?? '').replace(/<\/(p|div|li|tr|h[1-6]|td|section|article)>|<br\s*\/?>/gi, '$&\n');
    const linhas = cheerio.load(`<x>${html}</x>`).text()
      .split('\n').map(limpar).filter(Boolean)
      .filter((l) => !descartarLinhas.some((re) => re.test(l)));
    if (!linhas.length) return [];

    return [{
      id: 'pagina',
      titulo: titulo ?? `Página atualizada: ${fonte?.nome ?? url}`,
      link: url,
      data: null,
      resumo: '',
      revisao: hash(linhas.join('\n')),
      rotulo: '',
      linhas,
    }];
  };
}

// ===========================================================================
// Extractor específico: NFS-e Nacional > "Atualizações e Implantações"
// ===========================================================================

/**
 * A página tem uma tabela (data | Produção | Produção Restrita). Cada linha é um
 * item. A revisão é o hash das duas colunas: quando uma implantação sai de
 * "Produção Restrita" e chega em "Produção", o item aparece como ATUALIZADO
 * ("Produção Restrita → Produção + Produção Restrita") - aviso de que a mudança
 * já vale para os contribuintes.
 */
export function atualizacoesNfse(corpo, { url }) {
  const $ = cheerio.load(corpo);
  const itens = [];
  const usados = new Map();

  $('#content-core table tr').each((_, tr) => {
    const celulas = $(tr).children('td, th').map((__, td) => textoLimpo($(td))).get();
    const data = extrairData(celulas[0]);
    if (!data) return; // cabeçalho da tabela
    const vazio = (s) => !/[\p{L}\p{N}]/u.test(s ?? ''); // "", "-" ou só símbolos = célula vazia
    const [, producao = '', restrita = ''] = celulas;

    const ambientes = [!vazio(producao) && 'Produção', !vazio(restrita) && 'Produção Restrita'].filter(Boolean);
    const n = (usados.get(data) ?? 0) + 1;
    usados.set(data, n);

    itens.push({
      id: `atualizacao-${data}${n > 1 ? `-${n}` : ''}`,
      titulo: `NFS-e Nacional: implantação (${ambientes.join(' + ') || 'a definir'})`,
      link: url,
      data,
      resumo: cortar([
        !vazio(producao) && `PRODUÇÃO: ${producao}`,
        !vazio(restrita) && `PROD. RESTRITA: ${restrita}`,
      ].filter(Boolean).join(' | '), 500),
      revisao: hash(`${producao}||${restrita}`),
      rotulo: ambientes.join(' + ') || 'a definir',
      // Só vira 🚨 quando chega à PRODUÇÃO (Produção Restrita é ambiente de testes).
      prioridade: ambientes.includes('Produção') ? 'alta' : 'normal',
    });
  });
  return itens;
}
