#!/usr/bin/env node
/**
 * Radar Fiscal - monitor de Notas Técnicas, Schemas XML e notícias fiscais.
 *
 * Fluxo de cada execução:
 *   1. baixa cada fonte (timeout + retry + cookies) - uma falha NÃO derruba as outras
 *   2. extrai só os itens relevantes (título, data, link) com o extractor da fonte
 *   3. compara com data/state.json e separa itens NOVOS e ATUALIZADOS
 *   4. agrupa duplicatas entre fontes e envia os alertas (Discord/Telegram)
 *   5. grava o estado - somente se os alertas foram entregues
 *
 * Uso:
 *   node src/index.js                    execução normal
 *   node src/index.js --dry-run          mostra o que enviaria; não envia nem grava
 *   node src/index.js --only=nfe-notas-tecnicas,svrs-mdfe-avisos
 *   node src/index.js --listar           lista as fontes configuradas
 *   node src/index.js --testar-notificacao
 *   node src/index.js --resumo-semanal   envia o resumo dos últimos 7 dias
 *   node src/index.js --amostra=5        envia as 5 publicações mais recentes (teste de formato; sem estado)
 *   node src/index.js --estado=teste.json  usa outro arquivo de estado (não mexe no data/state.json)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fontes as TODAS_AS_FONTES, PRIORIDADE_ALTA } from './sources.js';
import { baixar } from './http.js';
import {
  carregarEstado, salvarEstado, compararFonte, atualizarSaude, itensRecentes, removerFontesOrfas,
} from './state.js';
import { enviarAlertas, enviarResumo, canaisConfigurados, CORES } from './notifier.js';
import { agruparAlertas, alertaEmLote, criarAlerta, deduplicar, enriquecer, filtrarItens } from './pipeline.js';
import { ORDEM_DOCS, cortar, dataBR, dataIsoBR, dormir } from './utils.js';

const RAIZ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARQUIVO_ESTADO = process.env.STATE_FILE || path.join(RAIZ, 'data', 'state.json');
const MAX_ALERTAS_POR_FONTE = Number(process.env.MAX_ALERTAS_POR_FONTE) || 10;
const NO_GITHUB = process.env.GITHUB_ACTIONS === 'true';

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function lerArgs(argv) {
  const tem = (n) => argv.includes(`--${n}`);
  const valor = (n) => argv.find((a) => a.startsWith(`--${n}=`))?.split('=').slice(1).join('=');
  return {
    dryRun: tem('dry-run') || process.env.DRY_RUN === 'true' || process.env.DRY_RUN === '1',
    listar: tem('listar'),
    testarNotificacao: tem('testar-notificacao'),
    resumoSemanal: tem('resumo-semanal'),
    // --amostra (5 itens) ou --amostra=8
    amostra: tem('amostra') ? 5 : (Number(valor('amostra')) || 0),
    estado: valor('estado'), // --estado=teste.json: usa outro arquivo de estado (ótimo para testes)
    only: valor('only')?.split(',').map((s) => s.trim()).filter(Boolean),
  };
}

/** Falha cedo, com mensagem clara, se alguém errar a configuração em sources.js. */
function validarFontes(lista) {
  const ids = new Set();
  for (const f of lista) {
    for (const campo of ['id', 'nome', 'url', 'extrair']) {
      if (!f[campo]) throw new Error(`sources.js: fonte ${f.id ?? '(sem id)'} sem o campo obrigatório "${campo}"`);
    }
    if (ids.has(f.id)) throw new Error(`sources.js: id duplicado "${f.id}"`);
    ids.add(f.id);
  }
}

function selecionarFontes(args) {
  validarFontes(TODAS_AS_FONTES);
  let lista = TODAS_AS_FONTES.filter((f) => f.enabled !== false);
  if (args.only?.length) {
    lista = TODAS_AS_FONTES.filter((f) => args.only.some((o) => f.id === o || f.id.startsWith(o)));
    if (!lista.length) throw new Error(`--only não casou com nenhuma fonte (${args.only.join(', ')})`);
  }
  return lista;
}

// ---------------------------------------------------------------------------
// Coleta e normalização
// ---------------------------------------------------------------------------

/** Baixa e extrai UMA fonte. Nunca lança: devolve { erro } para não afetar as demais. */
async function coletarFonte(fonte) {
  const inicio = Date.now();
  try {
    const pagina = await baixar(fonte.url, fonte.http);
    const brutos = await fonte.extrair(pagina.corpo, { url: pagina.url, fonte });

    const minimo = fonte.minItens ?? 1;
    if (brutos.length < minimo) {
      throw new Error(`extrator devolveu ${brutos.length} item(ns) (mínimo ${minimo}): a página mudou de estrutura ou o acesso foi bloqueado`);
    }

    const itens = filtrarItens(deduplicar(brutos).map((i) => enriquecer(i, fonte, PRIORIDADE_ALTA)), fonte);
    return { fonte, itens, ms: Date.now() - inicio };
  } catch (e) {
    return { fonte, erro: e.message, ms: Date.now() - inicio };
  }
}

/**
 * Fontes do MESMO host rodam em sequência (educado com o servidor e necessário
 * para portais que limitam requisições); hosts diferentes rodam em paralelo.
 */
async function coletarTodas(fontes) {
  const porHost = new Map();
  for (const f of fontes) {
    const host = new URL(f.url).host;
    porHost.set(host, [...(porHost.get(host) ?? []), f]);
  }
  const resultados = new Map();
  await Promise.all([...porHost.values()].map(async (grupo) => {
    for (const f of grupo) {
      resultados.set(f.id, await coletarFonte(f));
      await dormir(400);
    }
  }));
  return fontes.map((f) => resultados.get(f.id)); // mantém a ordem do sources.js
}

// ---------------------------------------------------------------------------
// Saída para humanos (log do Actions e "Summary" do job)
// ---------------------------------------------------------------------------

const log = (...a) => console.log(...a);
const aviso = (titulo, msg) => console.log(NO_GITHUB ? `::warning title=${titulo}::${msg}` : `⚠️  ${titulo}: ${msg}`);

function descreverAlerta(a) {
  const marca = a.prioridade === 'alta' ? '🚨' : a.tipoAlerta === 'atualizado' ? '♻️ ' : a.tipoAlerta === 'lote' ? '📚' : '🆕';
  const mudou = a.rotuloAnterior && a.rotulo && a.rotuloAnterior !== a.rotulo;
  const versao = a.tipoAlerta === 'atualizado' && mudou ? ` [${a.rotuloAnterior} → ${a.rotulo}]` : '';
  return `${marca} [${a.docs.join('/')}] ${a.titulo}${versao}${a.data ? ` (${dataBR(a.data)})` : ''}\n     ${a.link}`;
}

function escreverResumoGithub(resultados, alertas, extra) {
  if (!process.env.GITHUB_STEP_SUMMARY) return;
  const ok = resultados.filter((r) => !r.erro).length;
  const linhas = [
    '## 📡 Radar Fiscal',
    '',
    `**${ok}/${resultados.length} fontes OK** · ${alertas.length} alerta(s)${extra ? ` · ${extra}` : ''}`,
    '',
    '| Fonte | Status | Itens | Tempo |',
    '|---|---|---:|---:|',
    ...resultados.map((r) => `| ${r.fonte.nome} | ${r.erro ? `❌ ${cortar(r.erro, 90).replace(/\|/g, '\\|')}` : '✅'} | ${r.itens?.length ?? '-'} | ${(r.ms / 1000).toFixed(1)}s |`),
  ];
  try { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${linhas.join('\n')}\n`); } catch { /* sem permissão: ignora */ }
}

// ---------------------------------------------------------------------------
// Comandos auxiliares
// ---------------------------------------------------------------------------

function comandoListar() {
  validarFontes(TODAS_AS_FONTES);
  for (const f of TODAS_AS_FONTES) {
    log(`${f.enabled === false ? '○' : '●'} ${f.id.padEnd(30)} ${(f.docs ?? []).join('/').padEnd(26)} ${f.url}`);
  }
}

async function comandoTestarNotificacao() {
  const canais = canaisConfigurados();
  log(`Discord: ${canais.discord ? 'configurado' : 'NÃO configurado'} | Telegram: ${canais.telegram ? 'configurado' : 'NÃO configurado'}`);
  const teste = {
    tipoAlerta: 'novo', docs: ['NF-e', 'NFC-e', 'MDF-e', 'NFS-e'], tipo: 'Teste',
    titulo: 'Radar Fiscal: mensagem de teste (pode ignorar)', link: 'https://www.nfe.fazenda.gov.br/portal/principal.aspx',
    data: dataIsoBR(), resumo: 'Se você está lendo isto, as notificações estão funcionando.',
    rotulo: '', fontes: ['teste manual'], prioridade: 'normal', tags: [],
  };
  const r = await enviarAlertas([teste]);
  log('Resultado:', r.canais);
  if (!r.configurado || !r.sucesso) process.exitCode = 1;
}

/**
 * Manda as N publicações MAIS RECENTES de verdade, como se fossem novidades, para
 * você ver o formato no Discord/Telegram. Não lê nem grava o estado.
 */
async function comandoAmostra(args) {
  const resultados = await coletarTodas(selecionarFontes(args));
  const itens = resultados.flatMap((r) => r.itens ?? []).filter((i) => i.data)
    .sort((a, b) => b.data.localeCompare(a.data)).slice(0, args.amostra);
  const alertas = agruparAlertas(itens.map((i) => criarAlerta(i, 'novo')));
  const falhas = resultados.filter((r) => r.erro);
  falhas.forEach((r) => aviso(`Fonte com falha: ${r.fonte.id}`, r.erro));
  log(`\n🔔 Amostra: ${alertas.length} alerta(s) com as publicações mais recentes (já existentes; só para testar o formato):`);
  alertas.forEach((a) => log(`  ${descreverAlerta(a)}`));
  if (args.dryRun) return;
  const r = await enviarAlertas(alertas);
  if (!r.configurado) aviso('Notificações', 'nenhum canal configurado: preencha o .env (veja .env.example).');
  else log('Envio:', r.canais);
  if (!r.sucesso) process.exitCode = 1;
}

async function comandoResumoSemanal(estado, hoje, dryRun) {
  const itens = itensRecentes(estado, 7, hoje);
  if (!itens.length) { log('Nenhuma novidade nos últimos 7 dias.'); return; }
  const grupos = new Map();
  for (const it of itens) {
    const rotulo = [...it.docs].sort((a, b) => ORDEM_DOCS.indexOf(a) - ORDEM_DOCS.indexOf(b)).join(' · ');
    grupos.set(rotulo, [...(grupos.get(rotulo) ?? []), it]);
  }
  const resumo = {
    titulo: `📅 Radar Fiscal - resumo da semana (${itens.length} itens)`,
    secoes: [...grupos].map(([rotulo, lista]) => ({
      titulo: `${rotulo} (${lista.length})`,
      itens: lista.slice(0, 15).map((it) => ({ titulo: `${it.tipo}: ${it.titulo}${it.data ? ` - ${dataBR(it.data)}` : ''}`, link: it.link })),
    })),
  };
  for (const s of resumo.secoes) { log(`\n${s.titulo}`); s.itens.forEach((i) => log(`  • ${i.titulo}`)); }
  if (dryRun) return;
  const r = await enviarResumo(resumo);
  log('Envio:', r.canais);
  if (!r.sucesso) process.exitCode = 1;
}

// ---------------------------------------------------------------------------
// Principal
// ---------------------------------------------------------------------------

async function main() {
  const args = lerArgs(process.argv.slice(2));
  if (args.listar) return comandoListar();
  if (args.testarNotificacao) return comandoTestarNotificacao();
  if (args.amostra) return comandoAmostra(args);

  const arquivoEstado = args.estado ? path.resolve(args.estado) : ARQUIVO_ESTADO;
  const hoje = dataIsoBR();
  const estado = await carregarEstado(arquivoEstado);
  const removidas = removerFontesOrfas(estado, new Set(TODAS_AS_FONTES.map((f) => f.id)));
  if (removidas.length) log(`🧹 Fontes que não existem mais no sources.js saíram do estado: ${removidas.join(', ')}`);
  if (args.resumoSemanal) return comandoResumoSemanal(estado, hoje, args.dryRun);

  const primeiraExecucao = Object.keys(estado.fontes).length === 0;
  const fontes = selecionarFontes(args);
  log(`📡 Radar Fiscal - ${fontes.length} fonte(s)${args.dryRun ? ' [dry-run: nada será enviado nem gravado]' : ''}${primeiraExecucao ? ' [primeira execução: montando baseline]' : ''}`);

  const resultados = await coletarTodas(fontes);

  // ---- compara cada fonte com o estado ------------------------------------
  const proximo = structuredClone(estado);
  const alertas = [];
  const eventosSaude = [];
  const pendentes = []; // fontes cujo estado só pode ser gravado DEPOIS da entrega dos alertas
  const baselines = [];

  for (const r of resultados) {
    const { fonte } = r;
    const evento = atualizarSaude(proximo, fonte.id, r.erro, { limiar: fonte.falhasParaAlertar ?? 3, hoje });
    if (evento) eventosSaude.push({ ...evento, fonte });

    if (r.erro) {
      aviso(`Fonte com falha: ${fonte.id}`, r.erro);
      continue;
    }
    const cmp = compararFonte(estado.fontes[fonte.id], r.itens, hoje);
    r.novos = cmp.novos.length;
    r.atualizados = cmp.atualizados.length;
    log(`  ${cmp.baseline ? '◌' : '✓'} ${fonte.id.padEnd(30)} ${String(r.itens.length).padStart(3)} itens  +${cmp.novos.length} novos  ~${cmp.atualizados.length} atualizados  (${(r.ms / 1000).toFixed(1)}s)${cmp.baseline ? '  [baseline]' : ''}`);

    if (cmp.baseline) {
      proximo.fontes[fonte.id] = cmp.proxima; // baseline é silencioso: grava direto
      baselines.push(...r.itens);
      continue;
    }
    const daFonte = [
      ...cmp.novos.map((i) => criarAlerta(i, 'novo')),
      ...cmp.atualizados.map(({ item, anterior }) => criarAlerta(item, 'atualizado', anterior)),
    ];
    if (!daFonte.length) { proximo.fontes[fonte.id] = cmp.proxima; continue; }
    pendentes.push({ id: fonte.id, proxima: cmp.proxima });
    alertas.push(...(daFonte.length > MAX_ALERTAS_POR_FONTE ? [alertaEmLote(fonte, daFonte)] : daFonte));
  }

  const alertasFinais = agruparAlertas(alertas);
  if (alertasFinais.length) { log(`\n🔔 ${alertasFinais.length} alerta(s):`); alertasFinais.forEach((a) => log(`  ${descreverAlerta(a)}`)); }
  else log('\n✔ Nenhuma novidade.');

  // ---- entrega ------------------------------------------------------------
  let entregue = true;
  if (!args.dryRun && alertasFinais.length) {
    const envio = await enviarAlertas(alertasFinais);
    entregue = envio.sucesso;
    if (!envio.configurado) aviso('Notificações', 'nenhum canal configurado (DISCORD_WEBHOOK_URL ou TELEGRAM_BOT_TOKEN+TELEGRAM_CHAT_ID). As novidades NÃO foram marcadas como vistas e serão enviadas quando você configurar.');
    else if (!envio.sucesso) aviso('Notificações', `falha em todos os canais: ${JSON.stringify(envio.canais)}. Novidades mantidas para a próxima execução.`);
    else if (Object.values(envio.canais).some((c) => c !== 'ok')) aviso('Notificações', `falha parcial: ${JSON.stringify(envio.canais)}`);
  }
  if (entregue || args.dryRun) {
    if (!args.dryRun) for (const p of pendentes) proximo.fontes[p.id] = p.proxima;
  } else {
    process.exitCode = 1;
  }

  // ---- mensagens de sistema (falhas de fonte, resumo inicial) --------------
  const secoesSistema = [];
  const falhas = eventosSaude.filter((e) => e.tipo === 'falha');
  const recuperadas = eventosSaude.filter((e) => e.tipo === 'recuperada');
  if (falhas.length) {
    secoesSistema.push({
      titulo: `Fontes sem resposta há ${falhas[0].falhas}+ execuções`,
      itens: falhas.map((e) => ({ titulo: `${e.fonte.nome} - ${e.erro}`, link: e.fonte.url })),
      cor: CORES.alta,
    });
  }
  if (recuperadas.length) {
    secoesSistema.push({
      titulo: 'Fontes recuperadas ✅',
      itens: recuperadas.map((e) => ({ titulo: e.fonte.nome, link: e.fonte.url })),
      cor: CORES.novo,
    });
  }
  if (secoesSistema.length) {
    log('\n⚠️  Saúde das fontes:', secoesSistema.map((s) => `${s.titulo}: ${s.itens.length}`).join(' | '));
    if (!args.dryRun) await enviarResumo({ titulo: '🩺 Radar Fiscal - saúde das fontes', secoes: secoesSistema });
  }

  if (primeiraExecucao && baselines.length && process.env.RESUMO_INICIAL !== 'false') {
    const recentes = [...baselines].sort((a, b) => (b.data ?? '').localeCompare(a.data ?? '')).slice(0, 8);
    const falharam = resultados.filter((r) => r.erro).length;
    const inicial = {
      titulo: '✅ Radar Fiscal ativo',
      secoes: [
        { titulo: 'Baseline concluído', itens: [{ titulo: `${resultados.length - falharam} fonte(s) monitorada(s)${falharam ? `, ${falharam} com falha` : ''} · ${baselines.length} itens registrados. A partir de agora você só recebe o que for novo ou atualizado.` }] },
        { titulo: 'Últimas publicações (já registradas, só para referência)', itens: recentes.map((i) => ({ titulo: `[${i.docs.join('/')}] ${i.titulo}${i.data ? ` - ${dataBR(i.data)}` : ''}`, link: i.link })) },
      ],
    };
    log(`\n${inicial.secoes[0].itens[0].titulo}`);
    if (!args.dryRun) await enviarResumo(inicial);
  }

  // ---- persistência -------------------------------------------------------
  if (!args.dryRun) await salvarEstado(arquivoEstado, proximo);

  escreverResumoGithub(resultados, alertasFinais, args.dryRun ? 'dry-run' : '');
  if (resultados.length && resultados.every((r) => r.erro)) {
    aviso('Todas as fontes falharam', 'verifique a conexão ou se os portais bloqueiam o IP do runner (veja o README).');
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(`❌ ${e.message}`);
  if (process.env.DEBUG) console.error(e.stack);
  process.exit(1);
});
