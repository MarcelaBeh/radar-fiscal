/**
 * Testes offline (sem rede): rodam com `npm test`.
 * Os HTMLs abaixo são trechos REDUZIDOS das estruturas reais dos portais; se um
 * portal mudar o layout, atualize o trecho e o seletor correspondente em sources.js.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import {
  extrairData, extrairVersao, compararVersoes, detectarDocs, classificarTipo, unirDocs, juntarLinhas, limpar, chaveTexto,
} from '../src/utils.js';
import {
  lista, feed, pagina, identNota, identPacote, atualizacoesNfse, linkDownloadSvrs, textoLimpo, resumoDoParagrafo, idPorLink,
} from '../src/extractors.js';
import { compararFonte, atualizarSaude, itensRecentes, removerFontesOrfas } from '../src/state.js';
import { agruparAlertas, criarAlerta, deduplicar } from '../src/pipeline.js';
import {
  lotesDiscord, mensagensTelegram, escaparHtml, enviarAlertas,
} from '../src/notifier.js';

const URL_NFE = 'https://www.nfe.fazenda.gov.br/portal/listaConteudo.aspx?tipoConteudo=X&AspxAutoDetectCookieSupport=1';

// ---------------------------------------------------------------------------
// utils
// ---------------------------------------------------------------------------
test('datas: formatos usados pelos portais e armadilhas de versão', () => {
  assert.equal(extrairData('Publicada em 30/10/2026'), '2026-10-30');
  assert.equal(extrairData('Publicado em 26/10/26'), '2026-10-26');
  assert.equal(extrairData('Ato nº 7, de 11 de novembro DE 2026'), '2026-11-11');
  assert.equal(extrairData('Anexo VIII versão 1.02.00 (26/10/2026)'), '2026-10-26'); // 1.02.00 NÃO é data
  assert.equal(extrairData('Anexo v1.02.00'), null);
});

test('versões: v1.53, v.1.20, _v1.02, versão 7.00', () => {
  assert.equal(extrairVersao('Nota Técnica 2025.002 v1.53'), '1.53');
  assert.equal(extrairVersao('Nota Técnica 2025.002.v.1.20'), '1.20');
  assert.equal(extrairVersao('Nota Técnica NT2023.002_v1.02'), '1.02');
  assert.equal(extrairVersao('Manual versão 7.00'), '7.00');
  assert.equal(extrairVersao('Nota Técnica 2026.008'), null);
  assert.ok(compararVersoes('1.53', '1.9') > 0);
  assert.equal(compararVersoes('1.0', '1'), 0);
});

test('documentos fiscais: estreita pelo texto e nunca confunde NFC-e com NF-e', () => {
  assert.deepEqual(detectarDocs('Regras para NF-e/NFC-e', ['NF-e', 'NFC-e']), ['NF-e', 'NFC-e']);
  assert.deepEqual(detectarDocs('Somente NFC-e', ['NF-e', 'NFC-e']), ['NFC-e']);
  assert.deepEqual(detectarDocs('Sem menção', ['NF-e', 'NFC-e']), ['NF-e', 'NFC-e']);
  assert.deepEqual(detectarDocs('DANFE e MDFe', ['Geral']), ['MDF-e']);
  assert.deepEqual(detectarDocs('Notícia qualquer', ['Geral']), ['Geral']);
  assert.deepEqual(unirDocs(['MDF-e'], ['NF-e'], ['Geral']), ['NF-e', 'MDF-e']);
  assert.equal(classificarTipo('Schemas XML NF-e - Pacote de Liberação nº 010h'), 'Schema XML');
  assert.equal(classificarTipo('Qualquer coisa', 'Documento'), 'Documento');
});

test('juntarLinhas preserva quebras e informa o que sobrou', () => {
  const r = juntarLinhas(['a'.repeat(40), 'b'.repeat(40), 'c'.repeat(40)], 100);
  assert.match(r, /\n/);
  assert.match(r, /… e mais \d+/);
});

// ---------------------------------------------------------------------------
// extractors
// ---------------------------------------------------------------------------
const HTML_NT = `<html><body><div class="menu"><a href="listaConteudo.aspx?x=1">Notas Técnicas</a></div><div>
<p><a target="_blank" href="exibirArquivo.aspx?conteudo=PVjdIcA/H2s="><span class="tituloConteudo">Nota Técnica 2026.008 v1.01 - Publicada em 30/10/2026</span></a><br />Divulga campos.<br />- NF-e: item<br /></p>
<p><a href="exibirArquivo.aspx?conteudo=cjp9G N7Xew="><span class="tituloConteudo">Nota Técnica NT2023.002_v1.02 - Publicada em 27/10/2026</span></a><br />Eliminação.</p>
<p><a href="exibirArquivo.aspx?conteudo=AAA="><span class="tituloConteudo">Nota Técnica 2025.002.v.1.20 - Publicada em 30/07/2025</span></a></p>
<p><a href="exibirArquivo.aspx?conteudo=BBB="><span class="tituloConteudo">Nota Técnica 2025.002 v1.53 - Publicada em 30/10/2026</span></a></p>
</div></body></html>`;

const extratorNt = lista({
  itens: 'a[href*="exibirArquivo.aspx"]',
  titulo: ({ $el }) => $el.text(),
  resumo: resumoDoParagrafo,
  identidade: identNota,
});

test('portal NF-e: id lógico "NT aaaa.nnn", versão, data e link absoluto', () => {
  const itens = extratorNt(HTML_NT, { url: URL_NFE });
  assert.equal(itens.length, 4); // o link do menu (listaConteudo) é ignorado
  assert.deepEqual(
    itens.map((i) => [i.id, i.rotulo, i.data]),
    [['NT 2026.008', 'v1.01', '2026-10-30'], ['NT 2023.002', 'v1.02', '2026-10-27'], ['NT 2025.002', 'v1.20', '2025-07-30'], ['NT 2025.002', 'v1.53', '2026-10-30']],
  );
  assert.equal(itens[0].titulo, 'Nota Técnica 2026.008 v1.01'); // sem o sufixo "Publicada em"
  assert.equal(itens[0].resumo, 'Divulga campos. - NF-e: item'); // <br> vira espaço
  assert.equal(itens[0].link, 'https://www.nfe.fazenda.gov.br/portal/exibirArquivo.aspx?conteudo=PVjdIcA/H2s=');
  // duas versões do mesmo NT: o dedupe fica com a mais nova => "NT 2025.002 v1.53"
  const unicos = deduplicar(itens);
  assert.equal(unicos.length, 3);
  assert.equal(unicos.find((i) => i.id === 'NT 2025.002').rotulo, 'v1.53');
});

test('título: remove o sufixo "Publicado em" em todas as variações dos portais', () => {
  const t = (titulo) => lista({ itens: 'a', titulo: ({ $el }) => $el.text(), link: ({ url }) => url })(`<a>${titulo}</a>`, { url: 'https://x/' })[0].titulo;
  assert.equal(t('Nota Técnica 2026.008 v1.01 - Publicada em 30/10/2026'), 'Nota Técnica 2026.008 v1.01');
  assert.equal(t('Schemas XML NF-e - Pacote de Liberação nº 010h v.1.03 (Publicado em 13/11/2026)'), 'Schemas XML NF-e - Pacote de Liberação nº 010h v.1.03');
  assert.equal(t('Schema dos eventos da NT 2025.002 - RTC (ZIP). Publicado em 27/07/2026'), 'Schema dos eventos da NT 2025.002 - RTC (ZIP)');
  assert.equal(t('Pacote 010d_v.1.03(ZIP) CNPJ - NT 2026.004.v.1.01- (Publicado em 10/07/2026)'), 'Pacote 010d_v.1.03(ZIP) CNPJ - NT 2026.004.v.1.01');
  assert.equal(t('Título sem sufixo, mas com ponto final.'), 'Título sem sufixo, mas com ponto final.'); // não mexe no que não tem sufixo
});

test('texto: invisíveis e acentos são tratados sem depender de caracteres literais no código', () => {
  assert.equal(limpar('a​b﻿ c  d'), 'ab c d');
  assert.equal(chaveTexto('Ação – Notícia'), 'acao noticia');
});

test('sources.js carrega, tem ids únicos e extractors são funções', async () => {
  const { fontes } = await import('../src/sources.js');
  const ids = fontes.map((f) => f.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const f of fontes) {
    assert.ok(f.id && f.nome && f.url && typeof f.extrair === 'function', `fonte inválida: ${f.id}`);
    assert.doesNotThrow(() => new URL(f.url), `url inválida em ${f.id}`);
  }
});

test('token com espaço (+ decodificado) gera o mesmo id', () => {
  assert.equal(idPorLink('https://x/portal/exibirArquivo.aspx?conteudo=cjp9G N7Xew='), idPorLink('https://x/portal/exibirArquivo.aspx?conteudo=cjp9G+N7Xew='));
  assert.equal(idPorLink('https://x/portal/exibirArquivo.aspx?conteudo=cjp9G%20N7Xew='), 'exibirarquivo.aspx:cjp9G+N7Xew=');
});

test('pacotes de schemas: "PL 010h" e versão', () => {
  const a = identPacote({ titulo: 'Schemas XML NF-e - Pacote de Liberação nº 010h v.1.03 - NT 2026.006 v.1.00', data: '2026-11-13' });
  assert.deepEqual([a.id, a.rotulo], ['PL 010h', 'v1.03']);
  const b = identPacote({ titulo: 'Schemas XML NF-e/NFC-e - Pacote de Liberação 010e_v.1.02 (ZIP) - NT 2025.002', data: null });
  assert.deepEqual([b.id, b.rotulo], ['PL 010e', 'v1.02']);
  assert.equal(identPacote({ titulo: 'Esquema dos eventos da NT 2025.002 v.1.40', data: null }), null);
});

const HTML_SVRS = `<section class="conteudo-lista"><article class="conteudo-lista__item"><header>
<time class="conteudo-lista__item__datahora" datetime="12/11/2026"> 12/11/2026 </time>
<h2 class="conteudo-lista__item__titulo"><a id="#3022" style="pointer-events:none" href="#">AVISO: Alteração em datas</a></h2></header>
<p><p><span>Datas postergadas de 16-nov PARA 14-DEZ:</span></p><p>- NF-e NT 2026.005</p><p>- NFe NT 2026.006</p></p></article>
<article class="conteudo-lista__item"><header><time datetime=" 07/12/2022">07/12/2022</time>
<h2 class="conteudo-lista__item__titulo"><a href="#" onclick="download_arquivo_estatico('MDFE', 2, 'PL_MDFe 300b.zip');">Schemas NT 2025.001 v 1.04</a></h2></header><p>Pacote</p></article></section>`;

test('SVRS: avisos (id do <a>, texto de <p> aninhado) e downloads (onclick)', () => {
  const avisos = lista({
    itens: 'article.conteudo-lista__item', titulo: 'h2 a', data: 'time',
    resumo: ({ $el }) => textoLimpo($el.find('p')),
    id: ({ $el }) => $el.find('h2 a').attr('id')?.replace('#', ''),
    link: ({ id, url }) => (id ? `${new URL(url).origin}/Mdfe/Avisos/${id}` : url),
  })(HTML_SVRS, { url: 'https://dfe-portal.svrs.rs.gov.br/Mdfe/Avisos' });
  assert.equal(avisos[0].id, '3022');
  assert.equal(avisos[0].link, 'https://dfe-portal.svrs.rs.gov.br/Mdfe/Avisos/3022');
  assert.equal(avisos[0].data, '2026-11-12');
  assert.equal(avisos[0].resumo, 'Datas postergadas de 16-nov PARA 14-DEZ: - NF-e NT 2026.005 - NFe NT 2026.006'); // linhas não colam

  const docs = lista({ itens: 'article.conteudo-lista__item', titulo: 'h2 a', data: 'time', link: linkDownloadSvrs })(HTML_SVRS, { url: 'https://dfe-portal.svrs.rs.gov.br/Mdfe/Documentos' });
  assert.equal(docs[1].link, 'https://dfe-portal.svrs.rs.gov.br/MDFE/DownloadArquivoEstatico/?sistema=MDFE&tipoArquivo=2&nomeArquivo=PL_MDFe%20300b.zip');
  assert.equal(docs[1].data, '2022-12-07');
});

test('feed: RSS (CDATA) e Atom (GitHub)', () => {
  const rss = `<?xml version="1.0"?><rss><channel><title>Blog</title><link>https://b/</link>
    <item><title><![CDATA[NFS-e SP: novo layout]]></title><link>https://b/nfse-sp/</link><pubDate>Tue, 24 Nov 2026 19:00:53 +0000</pubDate><guid isPermaLink="false">https://b/?p=1</guid>
    <description><![CDATA[<p>Resumo <b>em</b> HTML</p>]]></description></item></channel></rss>`;
  const [r] = feed()(rss, { url: 'https://b/feed' });
  assert.deepEqual([r.id, r.titulo, r.link, r.data, r.resumo], ['https://b/?p=1', 'NFS-e SP: novo layout', 'https://b/nfse-sp/', '2026-11-24', 'Resumo em HTML']);

  const atom = `<feed xmlns="http://www.w3.org/2005/Atom"><title>Releases</title><entry><id>tag:github.com,2008:Repository/1/v5.2.11</id>
    <link type="text/html" rel="alternate" href="https://github.com/x/y/releases/tag/v5.2.11"/><title>v5.2.11</title><updated>2026-11-13T20:31:48Z</updated>
    <content type="html">&lt;p&gt;Ajuste evento&lt;/p&gt;</content></entry></feed>`;
  const [a] = feed({ transformar: (i) => ({ ...i, rotulo: 'v5.2.11' }) })(atom, { url: 'https://github.com/x/y/releases.atom' });
  assert.deepEqual([a.id, a.link, a.data, a.resumo, a.rotulo], ['tag:github.com,2008:Repository/1/v5.2.11', 'https://github.com/x/y/releases/tag/v5.2.11', '2026-11-13', 'Ajuste evento', 'v5.2.11']);
});

test('pagina(): ignora ruído, detecta mudança e expõe as linhas', () => {
  const extrair = pagina({ seletor: 'main', remover: ['.banner'], descartarLinhas: [/visitas:/i, /\d{2}:\d{2}/] });
  const html = (extra, ruido) => `<body><div class="banner">Promoção ${ruido}</div><main><p>Manual v1</p><p>Visitas: ${ruido}</p><p>Atualizado 10:${ruido}</p>${extra}</main></body>`;
  const [a] = extrair(html('', '11'), { url: 'https://p/', fonte: { nome: 'Prefeitura X' } });
  const [b] = extrair(html('', '99'), { url: 'https://p/', fonte: { nome: 'Prefeitura X' } });
  const [c] = extrair(html('<p>Novo layout 2027</p>', '99'), { url: 'https://p/', fonte: { nome: 'Prefeitura X' } });
  assert.equal(a.revisao, b.revisao); // contador/horário/banner não contam
  assert.notEqual(a.revisao, c.revisao); // conteúdo novo conta
  assert.deepEqual(c.linhas, ['Manual v1', 'Novo layout 2027']);
  assert.equal(pagina({ seletor: '#nao-existe' })('<body></body>', { url: 'u' }).length, 0);
});

const HTML_NFSE = (producao) => `<div id="content-core"><table><tr><td></td><td>PRODUÇÃO</td><td>PRODUÇÃO RESTRITA</td></tr>
  <tr><td>25/11/2026</td><td>${producao}</td><td>API SEFIN: novo campo<br>Parâmetros</td></tr><tr><td>31/10/2026</td><td>Alternância de perfis</td><td>-</td></tr></table></div>`;

test('NFS-e Nacional: implantação que chega à Produção vira atualização de prioridade alta', () => {
  const antes = atualizacoesNfse(HTML_NFSE(''), { url: 'https://g/atualizacoes' });
  const depois = atualizacoesNfse(HTML_NFSE('API SEFIN: novo campo'), { url: 'https://g/atualizacoes' });
  assert.equal(antes.length, 2); // linha de cabeçalho ignorada
  assert.equal(antes[0].id, 'atualizacao-2026-11-25');
  assert.equal(antes[0].rotulo, 'Produção Restrita');
  assert.equal(antes[0].prioridade, 'normal');
  assert.equal(antes[1].rotulo, 'Produção'); // "-" na restrita é vazio
  assert.equal(depois[0].rotulo, 'Produção + Produção Restrita');
  assert.equal(depois[0].prioridade, 'alta');
  assert.notEqual(antes[0].revisao, depois[0].revisao);
});

// ---------------------------------------------------------------------------
// estado: baseline, novos, atualizados, sem "churn"
// ---------------------------------------------------------------------------
const item = (id, rev = '', extra = {}) => ({ id, titulo: `T ${id}`, link: `https://x/${id}`, data: '2026-11-01', revisao: rev, rotulo: rev, docs: ['NF-e'], tipo: 'Nota Técnica', ...extra });

test('estado: baseline é silencioso; depois só entram novos e atualizados', () => {
  const base = compararFonte(undefined, [item('A', 'v1'), item('B', 'v1')], '2026-11-26');
  assert.equal(base.baseline, true);
  assert.deepEqual([base.novos.length, base.atualizados.length], [0, 0]);
  assert.equal(base.proxima.itens.A.base, true);

  const r = compararFonte(base.proxima, [item('A', 'v2'), item('B', 'v1'), item('C', 'v1')], '2026-11-27');
  assert.deepEqual(r.novos.map((i) => i.id), ['C']);
  assert.deepEqual(r.atualizados.map((x) => [x.item.id, x.anterior.rotulo]), [['A', 'v1']]);
  assert.equal(r.proxima.itens.A.revisao, 'v2');
  assert.equal(r.proxima.itens.C.base, undefined); // C foi novidade de verdade

  // nada mudou => estado idêntico (por isso o workflow não commita à toa)
  const igual = compararFonte(r.proxima, [item('A', 'v2'), item('B', 'v1'), item('C', 'v1')], '2026-12-30');
  assert.deepEqual(igual.proxima, r.proxima);
  assert.equal(igual.novos.length + igual.atualizados.length, 0);
});

test('estado: item sem revisão nunca é "atualizado"; adoção de revisão é silenciosa', () => {
  const b = compararFonte(undefined, [item('A', ''), item('B', '')], '2026-11-26');
  const r = compararFonte(b.proxima, [item('A', ''), item('B', 'v9')], '2026-11-27');
  assert.equal(r.atualizados.length, 0);
  assert.equal(r.proxima.itens.B.revisao, 'v9');
});

test('estado: pagina() mostra só as linhas acrescentadas', () => {
  const p = (linhas, rev) => ({ ...item('pagina', rev), linhas });
  const b = compararFonte(undefined, [p(['Manual v1', 'Contato'], 'h1')], '2026-11-26');
  const r = compararFonte(b.proxima, [p(['Manual v1', 'Contato', 'Layout 2027 publicado'], 'h2')], '2026-11-27');
  assert.equal(r.atualizados.length, 1);
  assert.equal(r.atualizados[0].item.resumo, 'Novo: Layout 2027 publicado');
});

test('estado: esquece itens antigos que saíram da página (retenção)', () => {
  const b = compararFonte(undefined, [item('velho'), item('atual')], '2024-01-01');
  const r = compararFonte(b.proxima, [item('atual')], '2026-11-26');
  assert.deepEqual(Object.keys(r.proxima.itens), ['atual']);
});

test('saúde: avisa uma vez no limiar, não gera commits depois e avisa a recuperação', () => {
  const estado = { saude: {} };
  const passo = (erro) => atualizarSaude(estado, 'f', erro, { limiar: 3, hoje: '2026-11-26' });
  assert.equal(passo('timeout'), null);
  assert.equal(passo('timeout'), null);
  assert.equal(passo('timeout').tipo, 'falha'); // 3ª falha seguida
  const congelado = JSON.stringify(estado);
  assert.equal(passo('timeout'), null); // já avisado: nada novo
  assert.equal(JSON.stringify(estado), congelado); // e o estado não muda (sem commit)
  assert.equal(passo(undefined).tipo, 'recuperada');
  assert.deepEqual(estado.saude, {});
  assert.equal(passo(undefined), null);
  passo('x'); passo(undefined); // falha transitória que se recupera antes do limiar: sem aviso
  assert.deepEqual(estado.saude, {});
});

test('estado: fonte apagada do sources.js sai do estado (e do resumo semanal); desligada fica', () => {
  const estado = {
    fontes: { ativa: { itens: { 1: item('1', '', { data: '2026-11-28', visto: '2026-11-29' }) } }, apagada: { itens: { 2: item('2', '', { data: '2026-11-28', visto: '2026-11-29' }) } } },
    saude: { apagada: { falhas: 1 }, ativa: { falhas: 1 } },
  };
  // "desligada" continua no sources.js (só enabled:false), então o id é conhecido e o estado dela é preservado
  const removidas = removerFontesOrfas(estado, new Set(['ativa', 'desligada']));
  assert.deepEqual(removidas, ['apagada']);
  assert.deepEqual(Object.keys(estado.fontes), ['ativa']);
  assert.deepEqual(Object.keys(estado.saude), ['ativa']);
  assert.equal(itensRecentes(estado, 7, '2026-11-30').length, 1);
});

test('resumo semanal: usa data de publicação, ignora baseline sem data e funde duplicatas', () => {
  const estado = { fontes: {
    a: { itens: { 1: item('1', '', { data: '2026-11-24', visto: '2026-11-26' }), 2: item('2', '', { data: '2026-01-01', visto: '2026-11-26' }), 3: item('3', '', { data: null, visto: '2026-11-26', base: true }) } },
    b: { itens: { 1: item('1', '', { data: '2026-11-24', visto: '2026-11-26', docs: ['MDF-e'] }) } },
  } };
  const r = itensRecentes(estado, 7, '2026-11-26');
  assert.equal(r.length, 1);
  assert.deepEqual(r[0].docs, ['NF-e', 'MDF-e']);
});

// ---------------------------------------------------------------------------
// pipeline: agrupamento de alertas
// ---------------------------------------------------------------------------
test('alertas: o mesmo aviso em várias fontes vira um só; mesmo título na MESMA fonte não funde', () => {
  const mk = (fonteId, docs, link, titulo = 'AVISO: datas') => criarAlerta({ ...item(fonteId), titulo, docs, link, fonte: fonteId, fonteId, prioridade: 'normal', tags: [] }, 'novo');
  const r = agruparAlertas([mk('mdfe', ['MDF-e'], 'l1'), mk('nfce', ['NFC-e'], 'l2'), mk('nfe', ['NF-e'], 'l3')]);
  assert.equal(r.length, 1);
  assert.deepEqual(r[0].docs, ['NF-e', 'NFC-e', 'MDF-e']);
  assert.equal(r[0].fontes.length, 3);
  const dois = agruparAlertas([mk('gh', ['NF-e'], 'c1', 'ajustes PL_010h'), mk('gh', ['NF-e'], 'c2', 'ajustes PL_010h')]);
  assert.equal(dois.length, 2);
});

// ---------------------------------------------------------------------------
// notificador
// ---------------------------------------------------------------------------
test('Discord: respeita 10 embeds por mensagem e o limite de caracteres', () => {
  const embeds = Array.from({ length: 23 }, (_, i) => ({ title: `t${i}`, description: 'x'.repeat(100) }));
  const lotes = lotesDiscord(embeds, 'cabeçalho');
  assert.deepEqual(lotes.map((l) => l.embeds.length), [10, 10, 3]);
  assert.equal(lotes[0].content, 'cabeçalho');
  assert.equal(lotes[1].content, undefined);
  const grandes = lotesDiscord(Array.from({ length: 5 }, () => ({ title: 't', description: 'y'.repeat(2500) })));
  assert.ok(grandes.length >= 3); // 2500 × 5 > 5500 por mensagem
  assert.deepEqual(lotes[0].allowed_mentions, { parse: [] });
});

test('Telegram: escapa HTML e quebra mensagens longas', () => {
  assert.equal(escaparHtml('<a href="x">&</a>'), '&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;');
  const msgs = mensagensTelegram(Array.from({ length: 10 }, () => 'z'.repeat(1000)), 'cab');
  assert.ok(msgs.length >= 3);
  assert.ok(msgs.every((m) => m.length <= 4096));
});

test('envio: Discord com retry em 429 + Telegram, e falha de um canal não derruba o outro', async () => {
  const recebidos = [];
  let primeiro = true;
  const servidor = http.createServer((req, res) => {
    let corpo = '';
    req.on('data', (c) => { corpo += c; });
    req.on('end', () => {
      if (req.url === '/discord' && primeiro) { primeiro = false; res.writeHead(429, { 'Content-Type': 'application/json' }); return res.end('{"retry_after":0.1}'); }
      if (req.url === '/discord-quebrado') { res.writeHead(400); return res.end('erro'); }
      recebidos.push({ url: req.url, corpo: JSON.parse(corpo) });
      res.writeHead(req.url === '/discord' ? 204 : 200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise((ok) => servidor.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${servidor.address().port}`;
  const alerta = { tipoAlerta: 'atualizado', docs: ['NF-e', 'NFC-e'], tipo: 'Nota Técnica', titulo: 'NT 2025.002 <v1.53>', link: 'https://x/?a=1&b=2', data: '2026-10-30', resumo: 'r', rotulo: 'v1.53', rotuloAnterior: 'v1.50', fontes: ['Portal'], prioridade: 'normal', tags: ['Reforma Tributária'] };
  try {
    const ok = await enviarAlertas([alerta], { DISCORD_WEBHOOK_URL: `${base}/discord`, TELEGRAM_BOT_TOKEN: 'T', TELEGRAM_CHAT_ID: '-1', TELEGRAM_API_URL: base });
    assert.equal(ok.sucesso, true);
    const d = recebidos.find((r) => r.url === '/discord').corpo;
    assert.match(d.embeds[0].description, /Atualizado: v1\.50 → v1\.53/);
    assert.equal(d.embeds[0].url, 'https://x/?a=1&b=2');
    const t = recebidos.find((r) => r.url === '/botT/sendMessage').corpo;
    assert.equal(t.parse_mode, 'HTML');
    assert.match(t.text, /NT 2025\.002 &lt;v1\.53&gt;/);
    assert.match(t.text, /href="https:\/\/x\/\?a=1&amp;b=2"/);

    const parcial = await enviarAlertas([alerta], { DISCORD_WEBHOOK_URL: `${base}/discord-quebrado`, TELEGRAM_BOT_TOKEN: 'T', TELEGRAM_CHAT_ID: '-1', TELEGRAM_API_URL: base });
    assert.equal(parcial.sucesso, true);
    assert.match(parcial.canais.discord, /^erro: HTTP 400/);
    assert.equal(parcial.canais.telegram, 'ok');

    const nenhum = await enviarAlertas([alerta], {});
    assert.deepEqual([nenhum.configurado, nenhum.sucesso], [false, false]);
  } finally {
    servidor.close();
  }
});
