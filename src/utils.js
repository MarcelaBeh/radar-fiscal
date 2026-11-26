/**
 * Utilitários compartilhados: texto, datas, versões, hash e classificação.
 * Nada aqui faz I/O: são funções puras (fáceis de testar).
 */
import { createHash } from 'node:crypto';

/** Ordem canônica de exibição dos documentos fiscais. */
export const ORDEM_DOCS = ['NF-e', 'NFC-e', 'MDF-e', 'NFS-e'];

// ---------------------------------------------------------------------------
// Texto
// ---------------------------------------------------------------------------

/** Colapsa espaços/quebras/nbsp e remove caracteres invisíveis. */
export function limpar(txt) {
  return String(txt ?? '')
    .replace(/\p{Cf}/gu, '') // invisíveis: espaço de largura zero, BOM, hífen suave...
    .replace(/\s+/g, ' ')
    .trim();
}

/** Corta o texto em `max` caracteres, terminando com reticências. */
export function cortar(txt, max) {
  const t = limpar(txt);
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

/** Une linhas (preservando as quebras) até caber em `max`; o que sobrar vira "… e mais N". */
export function juntarLinhas(linhas, max) {
  const saida = [];
  let tamanho = 0;
  for (let i = 0; i < linhas.length; i++) {
    if (tamanho + linhas[i].length + 1 > max - 30) {
      saida.push(`… e mais ${linhas.length - i}`);
      break;
    }
    saida.push(linhas[i]);
    tamanho += linhas[i].length + 1;
  }
  return saida.join('\n');
}

export function semAcento(s) {
  return String(s).normalize('NFD').replace(/\p{M}/gu, ''); // remove os acentos combinantes
}

/** Chave de comparação: sem acento, minúscula, só letras e números. */
export function chaveTexto(s) {
  return semAcento(limpar(s)).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/** Hash curto (sha1) para impressões digitais de conteúdo. */
export function hash(txt, tamanho = 10) {
  return createHash('sha1').update(String(txt)).digest('hex').slice(0, tamanho);
}

// ---------------------------------------------------------------------------
// Datas (sempre ISO "YYYY-MM-DD" internamente; "dd/mm/aaaa" só para exibir)
// ---------------------------------------------------------------------------

const MESES = {
  janeiro: 1, fevereiro: 2, marco: 3, abril: 4, maio: 5, junho: 6,
  julho: 7, agosto: 8, setembro: 9, outubro: 10, novembro: 11, dezembro: 12,
};

function montarData(ano, mes, dia) {
  if (mes < 1 || mes > 12 || dia < 1 || dia > 31 || ano < 2000 || ano > 2100) return null;
  return `${ano}-${String(mes).padStart(2, '0')}-${String(dia).padStart(2, '0')}`;
}

/**
 * Procura a primeira data no texto. Aceita:
 *   26/10/2026 · 26/10/26 · 26.10.2026 · 2026-10-26 · "11 de novembro de 2026"
 * Obs.: ponto como separador exige ano com 4 dígitos, para não confundir
 * versões como "1.02.00" com datas.
 */
export function extrairData(txt) {
  const t = String(txt ?? '');
  let m = t.match(/\b(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})\b/);
  if (m) return montarData(+m[3] < 100 ? 2000 + +m[3] : +m[3], +m[2], +m[1]);
  m = t.match(/\b(\d{1,2})\.(\d{1,2})\.(\d{4})\b/);
  if (m) return montarData(+m[3], +m[2], +m[1]);
  m = t.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (m) return montarData(+m[1], +m[2], +m[3]);
  m = semAcento(t).toLowerCase().match(/\b(\d{1,2})\s+de\s+([a-z]+)\s+de\s+(\d{4})\b/);
  if (m && MESES[m[2]]) return montarData(+m[3], MESES[m[2]], +m[1]);
  return null;
}

/** Date -> "YYYY-MM-DD" no fuso de Brasília (evita virar o dia por causa do UTC). */
export function dataIsoBR(date = new Date()) {
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
}

/** "2026-10-26" -> "26/10/2026". */
export function dataBR(iso) {
  if (!iso) return '';
  const [a, m, d] = iso.split('-');
  return `${d}/${m}/${a}`;
}

/** Diferença em dias entre duas datas ISO (b - a). */
export function diasEntre(isoA, isoB) {
  return Math.round((Date.parse(isoB) - Date.parse(isoA)) / 86_400_000);
}

export function somarDias(iso, dias) {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + dias);
  return d.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Versões ("v1.53", "v.1.20", "_v1.02", "versão 7.00")
// ---------------------------------------------------------------------------

export function extrairVersao(txt) {
  const m = String(txt ?? '').match(/(?<![A-Za-z])v(?:ers[aã]o)?[\s.]*(\d+(?:\.\d+)+)/i);
  return m ? m[1] : null;
}

/** Compara "1.53" com "1.9" numericamente. Retorna <0, 0 ou >0. */
export function compararVersoes(a, b) {
  const pa = String(a ?? '').split('.').map(Number);
  const pb = String(b ?? '').split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff) return diff;
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Classificação: documento fiscal, tipo, prioridade e temas
// ---------------------------------------------------------------------------

const REGEX_DOCS = {
  'NF-e': /\bNF-?e\b/i,
  'NFC-e': /\bNFC-?e\b/i,
  'MDF-e': /\bMDF-?e\b/i,
  'NFS-e': /\bNFS-?e\b/i,
};

/**
 * Descobre a quais documentos fiscais o item se refere.
 *  - `padrao` são os documentos da fonte; o texto só "estreita" essa lista
 *    (ex.: fonte NF-e+NFC-e e título cita só NFC-e => ['NFC-e']).
 *  - Fontes genéricas usam padrao ['Geral']: vale o que o texto citar.
 */
export function detectarDocs(texto, padrao = ['Geral']) {
  const citados = ORDEM_DOCS.filter((d) => REGEX_DOCS[d].test(texto));
  if (padrao.includes('Geral')) return citados.length ? citados : ['Geral'];
  const comum = padrao.filter((d) => citados.includes(d));
  return comum.length ? comum : padrao;
}

/** Une listas de documentos sem repetir e na ordem canônica; "Geral" some se houver doc específico. */
export function unirDocs(...listas) {
  const todos = [...new Set(listas.flat())];
  const sem = todos.length > 1 ? todos.filter((d) => d !== 'Geral') : todos;
  const peso = (d) => { const i = ORDEM_DOCS.indexOf(d); return i < 0 ? 99 : i; };
  return sem.sort((a, b) => peso(a) - peso(b));
}

/** Tipo do item a partir do título (usado quando a fonte não fixa o tipo). */
export function classificarTipo(titulo, padrao = 'Novidade') {
  const t = semAcento(titulo).toLowerCase();
  if (/schema|esquema|pacote de liberacao|\.xsd|\bpl[_ ]?\d{3}/.test(t)) return 'Schema XML';
  if (/nota tecnica|^nt\b/.test(t)) return 'Nota Técnica';
  if (/informe tecnico|^it\b/.test(t)) return 'Informe Técnico';
  if (/ato (conjunto|tecnico)|portaria|convenio|ajuste sinief|protocolo|resolucao/.test(t)) return 'Legislação';
  if (/manual|\bmoc\b/.test(t)) return 'Manual';
  if (/tabela/.test(t)) return 'Tabela';
  if (/aviso/.test(t)) return 'Aviso';
  return padrao;
}

/** "alta" se o texto casa com as palavras prioritárias; senão mantém a base. */
export function classificarPrioridade(texto, base = 'normal', regexAlta = null) {
  if (base === 'normal' && regexAlta?.test(texto)) return 'alta';
  return base;
}

const REGEX_RTC = /\b(IBS|CBS|CGIBS)\b|reforma tribut|\bRTC\b|split payment|cClassTrib/i;

/** Temas transversais exibidos como "etiquetas" no alerta. */
export function detectarTags(texto) {
  return REGEX_RTC.test(texto) ? ['Reforma Tributária'] : [];
}

export const dormir = (ms) => new Promise((r) => setTimeout(r, ms));
