/**
 * Estado persistido em data/state.json (versionado no próprio repositório).
 *
 * {
 *   "versao": 1,
 *   "fontes": {
 *     "<idDaFonte>": { "itens": { "<idDoItem>": { titulo, link, data, revisao, rotulo, docs, tipo, visto, base? } } }
 *   },
 *   "saude": { "<idDaFonte>": { falhas, desde, erro, alertado? } }
 * }
 *
 * Princípios:
 *  - JSON determinístico (chaves ordenadas): sem mudança real => sem diff => sem commit.
 *  - Nada muda a cada execução (não guardamos "última verificação"): só gravamos
 *    quando há item novo/atualizado ou mudança de saúde de alguma fonte.
 *  - Baseline POR FONTE: fonte sem entrada no estado (primeira execução OU fonte
 *    recém-adicionada OU que estava fora do ar) é só registrada, sem alertas.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { chaveTexto, cortar, diasEntre, somarDias, unirDocs } from './utils.js';

export const VERSAO_ESTADO = 1;
/** Itens que saíram da página há mais de N dias são esquecidos (mantém o arquivo enxuto). */
const DIAS_RETENCAO = 400;

export function estadoVazio() {
  return { versao: VERSAO_ESTADO, fontes: {}, saude: {} };
}

/**
 * Remove do estado as fontes que NÃO existem mais em sources.js (ex.: você apagou uma).
 * Sem isso, o resumo semanal continuaria listando o histórico delas.
 * Fontes só DESLIGADAS (enabled: false) continuam no sources.js e são preservadas.
 * @returns {string[]} ids removidos
 */
export function removerFontesOrfas(estado, idsConhecidos) {
  const removidas = Object.keys(estado.fontes).filter((id) => !idsConhecidos.has(id));
  for (const id of removidas) delete estado.fontes[id];
  for (const id of Object.keys(estado.saude)) if (!idsConhecidos.has(id)) delete estado.saude[id];
  return removidas;
}

/** Lê o estado. Arquivo ausente, vazio ou corrompido => estado vazio (vira baseline silencioso). */
export async function carregarEstado(arquivo) {
  try {
    const texto = (await fs.readFile(arquivo, 'utf8')).trim();
    if (!texto) return estadoVazio();
    const dados = JSON.parse(texto);
    return { ...estadoVazio(), ...dados, fontes: dados.fontes ?? {}, saude: dados.saude ?? {} };
  } catch (e) {
    if (e.code !== 'ENOENT') console.warn(`⚠️  Estado ilegível (${e.message}); recomeçando com baseline.`);
    return estadoVazio();
  }
}

function ordenar(valor) {
  if (Array.isArray(valor)) return valor.map(ordenar);
  if (valor && typeof valor === 'object') {
    return Object.fromEntries(Object.keys(valor).sort().map((k) => [k, ordenar(valor[k])]));
  }
  return valor;
}

export async function salvarEstado(arquivo, estado) {
  await fs.mkdir(path.dirname(arquivo), { recursive: true });
  await fs.writeFile(arquivo, `${JSON.stringify(ordenar(estado), null, 2)}\n`, 'utf8');
}

// ---------------------------------------------------------------------------
// Comparação
// ---------------------------------------------------------------------------

function paraEstado(item, hoje, base) {
  const e = {
    titulo: item.titulo,
    link: item.link,
    data: item.data ?? null,
    revisao: item.revisao ?? '',
    rotulo: item.rotulo ?? '',
    docs: item.docs,
    tipo: item.tipo,
    visto: hoje,
  };
  if (base) e.base = true; // registrado no baseline: nunca foi "novidade" para o usuário
  if (item.linhas) e.linhas = item.linhas.map((l) => chaveTexto(l).slice(0, 40)).sort(); // p/ saber o que foi acrescentado
  return e;
}

/**
 * Compara os itens extraídos agora com o que já foi visto.
 * @returns {{baseline: boolean, novos: object[], atualizados: {item, anterior}[], proxima: object}}
 *   `proxima` é a nova entrada da fonte; quem chama decide quando gravá-la.
 */
export function compararFonte(anterior, itens, hoje) {
  const baseline = !anterior;
  const antes = anterior?.itens ?? {};
  const depois = { ...antes };
  const novos = [];
  const atualizados = [];

  for (const item of itens) {
    const ant = antes[item.id];
    if (!ant) {
      if (!baseline) novos.push(item);
      depois[item.id] = paraEstado(item, hoje, baseline);
    } else if (item.revisao && ant.revisao && ant.revisao !== item.revisao) {
      // Para páginas ("pagina()"), mostra só as linhas que não existiam antes.
      if (item.linhas && ant.linhas) {
        const conhecidas = new Set(ant.linhas);
        const acrescentadas = item.linhas.filter((l) => !conhecidas.has(chaveTexto(l).slice(0, 40)));
        if (acrescentadas.length) item.resumo = cortar(`Novo: ${acrescentadas.slice(0, 5).join(' | ')}`, 400);
      }
      atualizados.push({ item, anterior: ant });
      depois[item.id] = paraEstado(item, hoje, false);
    } else if (item.revisao && !ant.revisao) {
      depois[item.id] = { ...ant, revisao: item.revisao, rotulo: item.rotulo ?? '' }; // adoção silenciosa
    }
    // inalterado: não reescreve (evita "ruído" no commit)
  }

  // Esquece itens antigos que já não aparecem mais na página.
  const atuais = new Set(itens.map((i) => i.id));
  for (const [id, e] of Object.entries(depois)) {
    if (!atuais.has(id) && diasEntre(e.visto, hoje) > DIAS_RETENCAO) delete depois[id];
  }
  return { baseline, novos, atualizados, proxima: { itens: depois } };
}

// ---------------------------------------------------------------------------
// Saúde das fontes (avisa quando um seletor quebra ou o portal bloqueia)
// ---------------------------------------------------------------------------

/**
 * Atualiza `estado.saude` e devolve um evento só nas TRANSIÇÕES:
 *   { tipo: 'falha' }       quando atinge `limiar` falhas seguidas (avisa uma vez só)
 *   { tipo: 'recuperada' }  quando volta a funcionar depois de ter avisado
 * Os contadores só mudam até o limiar => no máximo ~limiar commits por incidente.
 */
export function atualizarSaude(estado, fonteId, erro, { limiar = 3, hoje }) {
  const h = estado.saude[fonteId];
  if (!erro) {
    if (!h) return null;
    delete estado.saude[fonteId];
    return h.alertado ? { tipo: 'recuperada', desde: h.desde } : null;
  }
  if (h?.alertado) return null; // já avisado: não mexe no estado
  const novo = { falhas: (h?.falhas ?? 0) + 1, desde: h?.desde ?? hoje, erro: cortar(erro, 200) };
  if (novo.falhas >= limiar) novo.alertado = true;
  estado.saude[fonteId] = novo;
  return novo.alertado ? { tipo: 'falha', falhas: novo.falhas, desde: novo.desde, erro: novo.erro } : null;
}

// ---------------------------------------------------------------------------
// Resumo semanal
// ---------------------------------------------------------------------------

/**
 * Itens publicados/vistos nos últimos `dias`, sem repetições entre fontes.
 * Usa a data de publicação; sem data, usa quando foi visto (exceto baseline).
 */
export function itensRecentes(estado, dias, hoje) {
  const corte = somarDias(hoje, -dias);
  const vistos = new Map();
  for (const entrada of Object.values(estado.fontes)) {
    for (const it of Object.values(entrada.itens ?? {})) {
      const ref = it.data ?? (it.base ? null : it.visto);
      if (!ref || ref < corte) continue;
      const chave = `${chaveTexto(it.titulo)}|${it.data ?? ''}`;
      const existente = vistos.get(chave);
      if (existente) existente.docs = unirDocs(existente.docs, it.docs);
      else vistos.set(chave, { ...it, ref, docs: [...it.docs] });
    }
  }
  return [...vistos.values()].sort((a, b) => b.ref.localeCompare(a.ref));
}
