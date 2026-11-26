/**
 * Regras puras de normalização de itens e de montagem de alertas
 * (sem rede e sem disco: fáceis de testar).
 */
import {
  chaveTexto, classificarPrioridade, classificarTipo, compararVersoes, cortar,
  detectarDocs, detectarTags, unirDocs,
} from './utils.js';

const PESO_PRIORIDADE = { alta: 0, normal: 1, baixa: 2 };

/** Mantém a versão/data mais nova quando a página lista o mesmo id várias vezes. */
export function deduplicar(itens) {
  const maisNovo = (a, b) => {
    if ((a.data ?? '') !== (b.data ?? '')) return (a.data ?? '') > (b.data ?? '');
    return compararVersoes(a.versao, b.versao) > 0;
  };
  const mapa = new Map();
  for (const it of itens) {
    const atual = mapa.get(it.id);
    if (!atual || maisNovo(it, atual)) mapa.set(it.id, it);
  }
  return [...mapa.values()];
}

/** Acrescenta documento fiscal, tipo, prioridade e temas ao item. */
export function enriquecer(item, fonte, regexAlta) {
  const texto = `${item.titulo} ${item.resumo ?? ''}`;
  return {
    ...item,
    docs: detectarDocs(texto, fonte.docs),
    tipo: fonte.tipo ?? classificarTipo(item.titulo, fonte.tipoPadrao),
    // O extractor pode fixar a prioridade do item; senão vale a da fonte + palavras-chave.
    prioridade: item.prioridade ?? classificarPrioridade(texto, fonte.prioridade ?? 'normal', regexAlta),
    tags: detectarTags(texto),
    fonte: fonte.nome,
    fonteId: fonte.id,
  };
}

/** Aplica filtro/excluir/limite de uma fonte (nessa ordem). */
export function filtrarItens(itens, fonte) {
  let saida = itens;
  if (fonte.filtro) saida = saida.filter((i) => fonte.filtro.test(`${i.titulo} ${i.resumo}`));
  if (fonte.excluir) saida = saida.filter((i) => !fonte.excluir.test(i.titulo));
  if (fonte.limite) saida = saida.slice(0, fonte.limite);
  return saida;
}

export function criarAlerta(item, tipoAlerta, anterior) {
  return {
    tipoAlerta,
    chave: `${tipoAlerta}|${chaveTexto(item.titulo)}|${item.data ?? ''}`,
    docs: item.docs,
    tipo: item.tipo,
    titulo: item.titulo,
    link: item.link,
    data: item.data,
    resumo: item.resumo,
    rotulo: item.rotulo,
    rotuloAnterior: anterior?.rotulo,
    fontes: [item.fonte],
    fonteId: item.fonteId,
    prioridade: item.prioridade,
    tags: item.tags,
  };
}

/** Muitas novidades de uma só fonte = provável mudança de layout: manda 1 resumo em vez de uma enxurrada. */
export function alertaEmLote(fonte, alertas) {
  return {
    tipoAlerta: 'lote',
    chave: `lote|${fonte.id}`,
    docs: unirDocs(...alertas.map((a) => a.docs)),
    tipo: 'Vários itens',
    titulo: `${alertas.length} novidades em ${fonte.nome}`,
    link: fonte.url,
    data: null,
    resumo: cortar(alertas.slice(0, 6).map((a) => a.titulo).join(' • '), 500),
    fontes: [fonte.nome],
    fonteId: fonte.id,
    prioridade: 'normal',
    tags: [],
  };
}

/**
 * Une o mesmo aviso publicado em várias fontes (ex.: SVRS MDF-e + NFC-e + NF-e).
 * Itens com o mesmo título DENTRO da mesma fonte são distintos e não são fundidos.
 */
export function agruparAlertas(alertas) {
  const mapa = new Map();
  for (const a of alertas) {
    let existente = mapa.get(a.chave);
    if (existente?.fonteIds.has(a.fonteId)) existente = undefined;
    if (!existente) {
      mapa.set(mapa.has(a.chave) ? `${a.chave}#${mapa.size}` : a.chave, { ...a, fonteIds: new Set([a.fonteId]) });
      continue;
    }
    existente.fonteIds.add(a.fonteId);
    existente.docs = unirDocs(existente.docs, a.docs);
    existente.fontes = [...new Set([...existente.fontes, ...a.fontes])];
    existente.tags = [...new Set([...existente.tags, ...a.tags])];
    if (PESO_PRIORIDADE[a.prioridade] < PESO_PRIORIDADE[existente.prioridade]) existente.prioridade = a.prioridade;
  }
  return [...mapa.values()].sort((a, b) => PESO_PRIORIDADE[a.prioridade] - PESO_PRIORIDADE[b.prioridade]
    || (b.data ?? '').localeCompare(a.data ?? ''));
}
