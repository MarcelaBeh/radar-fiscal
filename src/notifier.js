/**
 * Envio de alertas por Discord (webhook) e/ou Telegram (bot).
 *
 * Variáveis de ambiente (configure como Secrets no GitHub):
 *   DISCORD_WEBHOOK_URL
 *   TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID
 *
 * Dois tipos de mensagem:
 *   enviarAlertas(alertas)  uma "carta" por novidade/atualização
 *   enviarResumo(resumo)    mensagem de sistema em seções (resumo inicial,
 *                           fontes com falha, resumo semanal)
 */
import { cortar, dataBR, dormir, juntarLinhas } from './utils.js';

const CORES = {
  alta: 0xe74c3c, // vermelho
  atualizado: 0xf39c12, // laranja
  novo: 0x2ecc71, // verde
  baixa: 0x95a5a6, // cinza
  info: 0x3498db, // azul
};

const LIMITE_DISCORD_EMBEDS = 10;
const LIMITE_DISCORD_CARACTERES = 5500; // teto da API é 6000 por mensagem
const LIMITE_TELEGRAM = 3800; // teto da API é 4096

/** Lê as variáveis a cada chamada (facilita testes). */
export function canaisConfigurados(env = process.env) {
  return {
    discord: env.DISCORD_WEBHOOK_URL?.trim() || null,
    telegram: env.TELEGRAM_BOT_TOKEN?.trim() && env.TELEGRAM_CHAT_ID?.trim()
      ? { token: env.TELEGRAM_BOT_TOKEN.trim(), chat: env.TELEGRAM_CHAT_ID.trim(), api: env.TELEGRAM_API_URL?.trim() || 'https://api.telegram.org' }
      : null,
  };
}

// ---------------------------------------------------------------------------
// Texto comum
// ---------------------------------------------------------------------------

const icone = (a) => (a.prioridade === 'alta' ? '🚨' : a.tipoAlerta === 'atualizado' ? '♻️' : a.tipoAlerta === 'lote' ? '📚' : '🆕');
const docsTexto = (a) => a.docs.join(' · ');

/** "Novo • Nota Técnica • 30/10/2026 • Reforma Tributária" */
function linhaMeta(a) {
  const partes = [];
  if (a.tipoAlerta === 'atualizado') {
    const de = a.rotuloAnterior && a.rotulo && a.rotuloAnterior !== a.rotulo ? `: ${a.rotuloAnterior} → ${a.rotulo}` : a.rotulo ? `: ${a.rotulo}` : '';
    partes.push(`Atualizado${de}`);
  } else if (a.tipoAlerta === 'novo') {
    partes.push(a.rotulo ? `Novo ${a.rotulo}` : 'Novo');
  }
  if (a.tipo) partes.push(a.tipo);
  if (a.data) partes.push(dataBR(a.data));
  if (a.tags?.length) partes.push(a.tags.join(', '));
  return partes.join(' • ');
}

const textoFonte = (a) => (a.fontes.length > 1 ? `${a.fontes[0]} (+${a.fontes.length - 1})` : a.fontes[0]);

// ---------------------------------------------------------------------------
// Discord
// ---------------------------------------------------------------------------

function embedAlerta(a) {
  const cor = a.prioridade === 'alta' ? CORES.alta
    : a.prioridade === 'baixa' ? CORES.baixa
      : a.tipoAlerta === 'atualizado' ? CORES.atualizado : CORES.novo;
  return {
    author: { name: docsTexto(a) },
    title: cortar(`${icone(a)} ${a.titulo}`, 250),
    url: a.link,
    description: [`**${linhaMeta(a)}**`, a.resumo ? cortar(a.resumo, 500) : null].filter(Boolean).join('\n'),
    color: cor,
    footer: { text: cortar(textoFonte(a), 200) },
  };
}

const tamanhoEmbed = (e) => (e.title?.length ?? 0) + (e.description?.length ?? 0) + (e.author?.name.length ?? 0) + (e.footer?.text.length ?? 0)
  + (e.fields ?? []).reduce((s, f) => s + f.name.length + f.value.length, 0);

/** Divide embeds em mensagens respeitando os limites do Discord (10 embeds / ~6000 caracteres). */
export function lotesDiscord(embeds, conteudoInicial = '') {
  const lotes = [];
  let atual = [];
  let tamanho = conteudoInicial.length;
  for (const e of embeds) {
    const t = tamanhoEmbed(e);
    if (atual.length && (atual.length >= LIMITE_DISCORD_EMBEDS || tamanho + t > LIMITE_DISCORD_CARACTERES)) {
      lotes.push(atual);
      atual = [];
      tamanho = 0;
    }
    atual.push(e);
    tamanho += t;
  }
  if (atual.length) lotes.push(atual);
  return lotes.map((embedsDoLote, i) => ({
    username: 'Radar Fiscal',
    allowed_mentions: { parse: [] }, // nunca dispara @everyone vindo de texto de terceiros
    ...(i === 0 && conteudoInicial ? { content: conteudoInicial } : {}),
    embeds: embedsDoLote,
  }));
}

/** Colchetes no texto de um link markdown quebram o link: troca por parênteses. */
const semColchetes = (s) => s.replace(/\[/g, '(').replace(/\]/g, ')');

function embedsResumo(resumo) {
  return resumo.secoes.map((s, i) => ({
    ...(i === 0 ? { title: cortar(resumo.titulo, 250) } : {}),
    author: { name: cortar(s.titulo, 250) },
    description: juntarLinhas(
      s.itens.map((it) => `• ${it.link ? `[${semColchetes(cortar(it.titulo, 180))}](${it.link})` : cortar(it.titulo, 200)}`),
      3800,
    ),
    color: s.cor ?? CORES.info,
  }));
}

// ---------------------------------------------------------------------------
// Telegram (HTML)
// ---------------------------------------------------------------------------

export const escaparHtml = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function blocoTelegram(a) {
  return [
    `${icone(a)} <b>${escaparHtml(docsTexto(a))}</b>`,
    `<a href="${escaparHtml(a.link)}">${escaparHtml(cortar(a.titulo, 300))}</a>`,
    `<i>${escaparHtml(linhaMeta(a))}</i>`,
    a.resumo ? escaparHtml(cortar(a.resumo, 400)) : null,
    `<code>${escaparHtml(cortar(textoFonte(a), 120))}</code>`,
  ].filter(Boolean).join('\n');
}

/** Junta blocos em mensagens de até ~3800 caracteres. */
export function mensagensTelegram(blocos, cabecalho = '') {
  const mensagens = [];
  let atual = cabecalho;
  for (const b of blocos) {
    if (atual && atual.length + b.length + 2 > LIMITE_TELEGRAM) {
      mensagens.push(atual);
      atual = '';
    }
    atual = atual ? `${atual}\n\n${b}` : b;
  }
  if (atual) mensagens.push(atual);
  return mensagens;
}

function blocosResumo(resumo) {
  return resumo.secoes.map((s) => [
    `<b>${escaparHtml(s.titulo)}</b>`,
    ...s.itens.map((it) => `• ${it.link ? `<a href="${escaparHtml(it.link)}">${escaparHtml(cortar(it.titulo, 200))}</a>` : escaparHtml(cortar(it.titulo, 200))}`),
  ].join('\n'));
}

// ---------------------------------------------------------------------------
// HTTP de saída (com tratamento de rate limit 429)
// ---------------------------------------------------------------------------

/** Mensagens de erro NUNCA incluem a URL (a do Telegram contém o token do bot). */
async function postarJson(url, corpo, tentativas = 3) {
  let ultimo = 'erro desconhecido';
  for (let i = 1; i <= tentativas; i++) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(corpo),
        signal: AbortSignal.timeout(20_000),
      });
      if (res.ok) return;
      const texto = await res.text().catch(() => '');
      ultimo = `HTTP ${res.status} ${cortar(texto, 160)}`;
      if (res.status === 429) {
        let espera = Number(res.headers.get('retry-after')) || 0;
        try { const j = JSON.parse(texto); espera = j.retry_after ?? j.parameters?.retry_after ?? espera; } catch { /* corpo não-JSON */ }
        await dormir(Math.min(Math.max(espera, 1), 30) * 1000);
        continue;
      }
      if (res.status < 500) break; // 4xx (exceto 429) não adianta repetir
    } catch (e) {
      ultimo = `rede: ${e.cause?.code ?? e.message}`;
    }
    await dormir(1500 * i);
  }
  throw new Error(ultimo);
}

/** Executa um envio por canal; um canal falhar não impede o outro. */
async function porCanal(canais, { discord, telegram }) {
  const resultado = { configurado: false, sucesso: false, canais: {} };
  const tarefas = [];
  if (canais.discord) tarefas.push(['discord', () => discord(canais.discord)]);
  if (canais.telegram) tarefas.push(['telegram', () => telegram(canais.telegram)]);
  resultado.configurado = tarefas.length > 0;
  for (const [nome, fn] of tarefas) {
    try {
      await fn();
      resultado.canais[nome] = 'ok';
      resultado.sucesso = true;
    } catch (e) {
      resultado.canais[nome] = `erro: ${e.message}`;
    }
  }
  return resultado;
}

const urlTelegram = (t) => `${t.api}/bot${t.token}/sendMessage`;
const corpoTelegram = (t, texto) => ({ chat_id: t.chat, text: texto, parse_mode: 'HTML', disable_web_page_preview: true });

// ---------------------------------------------------------------------------
// API pública
// ---------------------------------------------------------------------------

/**
 * @param {object[]} alertas  { tipoAlerta, docs, tipo, titulo, link, data, resumo, rotulo,
 *                              rotuloAnterior, fontes[], prioridade, tags[] }
 * @returns {{configurado: boolean, sucesso: boolean, canais: object}}
 */
export async function enviarAlertas(alertas, env = process.env) {
  if (!alertas.length) return { configurado: true, sucesso: true, canais: {} };
  const cabecalho = alertas.length > 1 ? `📡 **Radar Fiscal** - ${alertas.length} novidades` : '';
  return porCanal(canaisConfigurados(env), {
    discord: async (url) => {
      for (const payload of lotesDiscord(alertas.map(embedAlerta), cabecalho)) {
        await postarJson(url, payload);
        await dormir(800);
      }
    },
    telegram: async (t) => {
      const cab = alertas.length > 1 ? `📡 <b>Radar Fiscal</b> - ${alertas.length} novidades` : '';
      for (const texto of mensagensTelegram(alertas.map(blocoTelegram), cab)) {
        await postarJson(urlTelegram(t), corpoTelegram(t, texto));
        await dormir(800);
      }
    },
  });
}

/**
 * Mensagem de sistema em seções.
 * @param {{titulo: string, secoes: {titulo: string, itens: {titulo: string, link?: string}[], cor?: number}[]}} resumo
 */
export async function enviarResumo(resumo, env = process.env) {
  const secoes = resumo.secoes.filter((s) => s.itens.length);
  if (!secoes.length) return { configurado: true, sucesso: true, canais: {} };
  const r = { ...resumo, secoes };
  return porCanal(canaisConfigurados(env), {
    discord: async (url) => {
      for (const payload of lotesDiscord(embedsResumo(r))) {
        await postarJson(url, payload);
        await dormir(800);
      }
    },
    telegram: async (t) => {
      for (const texto of mensagensTelegram(blocosResumo(r), `<b>${escaparHtml(r.titulo)}</b>`)) {
        await postarJson(urlTelegram(t), corpoTelegram(t, texto));
        await dormir(800);
      }
    },
  });
}

export { CORES };
