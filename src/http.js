/**
 * Cliente HTTP minimalista (sem dependências) feito para portais governamentais.
 *
 * Por que não usar o fetch nativo?
 *  - O portal nacional da NF-e (ASP.NET) entra em loop de redirect se o cliente
 *    não guardar cookies: precisamos de um "cookie jar" durante os redirects.
 *  - Alguns portais da SEFAZ/SVRS têm cadeia de certificados incompleta ou TLS
 *    antigo: precisamos poder relaxar o TLS (opt-in, por fonte).
 *  - Queremos controle total de timeout, tamanho máximo e charset (ISO-8859-1).
 */
import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import { constants } from 'node:crypto';
import { dormir } from './utils.js';

export const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

/** Cabeçalhos de um navegador de verdade (alguns WAFs barram clientes "pelados"). */
const CABECALHOS_NAVEGADOR = {
  'User-Agent': USER_AGENT,
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,application/atom+xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.5',
  'Accept-Encoding': 'gzip, deflate, br',
  'Cache-Control': 'no-cache',
  Pragma: 'no-cache',
  'Upgrade-Insecure-Requests': '1',
};

const PADROES = {
  timeoutMs: 25_000,
  tentativas: 3,
  esperaBaseMs: 1_500,
  maxBytes: 15 * 1024 * 1024,
  maxRedirects: 10,
  relaxedTls: false,
  headers: {},
};

/** Erro HTTP com o status preservado (para decidir se vale tentar de novo). */
class ErroHttp extends Error {
  constructor(mensagem, { status, retryAfterMs } = {}) {
    super(mensagem);
    this.name = 'ErroHttp';
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

// ---------------------------------------------------------------------------
// Requisição única (sem redirect, sem retry)
// ---------------------------------------------------------------------------

function requisitar(urlTexto, { timeoutMs, headers, relaxedTls, maxBytes }) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlTexto);
    const ehHttps = url.protocol === 'https:';
    const opcoes = { method: 'GET', headers };
    if (ehHttps && relaxedTls) {
      // Aceita certificado inválido/cadeia incompleta e servidores TLS legados.
      // Seguro o bastante aqui: só LEMOS páginas públicas e nunca enviamos segredos.
      opcoes.rejectUnauthorized = false;
      opcoes.secureOptions = constants.SSL_OP_LEGACY_SERVER_CONNECT;
      opcoes.minVersion = 'TLSv1';
    }

    // Prazo total da requisição (não só ociosidade do socket).
    let req;
    const prazo = setTimeout(
      () => req.destroy(new Error(`timeout após ${Math.round(timeoutMs / 1000)}s`)),
      timeoutMs,
    );

    req = (ehHttps ? https : http).request(url, opcoes, (res) => {
      const pedacos = [];
      let total = 0;
      res.on('data', (c) => {
        total += c.length;
        if (total > maxBytes) req.destroy(new Error(`resposta maior que ${Math.round(maxBytes / 1e6)} MB`));
        else pedacos.push(c);
      });
      res.on('error', (e) => { clearTimeout(prazo); reject(e); });
      res.on('end', () => {
        clearTimeout(prazo);
        try {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            corpo: descomprimir(Buffer.concat(pedacos), res.headers['content-encoding'], maxBytes),
          });
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on('error', (e) => { clearTimeout(prazo); reject(e); });
    req.end();
  });
}

function descomprimir(buf, encoding, maxBytes) {
  const opts = { maxOutputLength: maxBytes * 2 };
  switch (String(encoding || '').toLowerCase()) {
    case 'gzip':
    case 'x-gzip': return zlib.gunzipSync(buf, opts);
    case 'br': return zlib.brotliDecompressSync(buf, opts);
    case 'deflate':
      try { return zlib.inflateSync(buf, opts); } catch { return zlib.inflateRawSync(buf, opts); }
    default: return buf;
  }
}

/** Decodifica respeitando o charset do cabeçalho, do <meta> ou do <?xml?>. */
function decodificar(buf, contentType) {
  let cs = /charset=["']?([\w-]+)/i.exec(contentType || '')?.[1];
  if (!cs) {
    const inicio = buf.subarray(0, 2048).toString('latin1');
    cs = /<meta[^>]+charset=["']?([\w-]+)/i.exec(inicio)?.[1]
      ?? /<\?xml[^>]+encoding=["']([\w-]+)/i.exec(inicio)?.[1];
  }
  try {
    return new TextDecoder(cs || 'utf-8').decode(buf);
  } catch {
    return new TextDecoder('utf-8').decode(buf);
  }
}

// ---------------------------------------------------------------------------
// Cookies (um jar novo por download, chaveado por host)
// ---------------------------------------------------------------------------

function guardarCookies(jar, host, setCookie = []) {
  const doHost = jar.get(host) ?? new Map();
  for (const linha of setCookie) {
    const par = linha.split(';')[0];
    const i = par.indexOf('=');
    if (i > 0) doHost.set(par.slice(0, i).trim(), par.slice(i + 1).trim());
  }
  jar.set(host, doHost);
}

function cabecalhoCookie(jar, host) {
  const doHost = jar.get(host);
  if (!doHost?.size) return null;
  return [...doHost].map(([k, v]) => `${k}=${v}`).join('; ');
}

// ---------------------------------------------------------------------------
// Download com redirects + cookies
// ---------------------------------------------------------------------------

async function baixarUmaVez(urlInicial, cfg) {
  const jar = new Map();
  let atual = urlInicial;

  for (let salto = 0; salto <= cfg.maxRedirects; salto++) {
    const { host } = new URL(atual);
    const headers = { ...CABECALHOS_NAVEGADOR, ...cfg.headers };
    const cookie = cabecalhoCookie(jar, host);
    if (cookie) headers.Cookie = cookie;

    const res = await requisitar(atual, { ...cfg, headers });
    guardarCookies(jar, host, res.headers['set-cookie']);

    if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.location) {
      atual = new URL(res.headers.location, atual).toString();
      continue;
    }
    if (res.status >= 200 && res.status < 300) {
      return {
        corpo: decodificar(res.corpo, res.headers['content-type']),
        url: atual,
        status: res.status,
        contentType: res.headers['content-type'] ?? '',
      };
    }
    const retryAfter = Number(res.headers['retry-after']);
    throw new ErroHttp(`HTTP ${res.status}`, {
      status: res.status,
      retryAfterMs: Number.isFinite(retryAfter) ? Math.min(retryAfter, 30) * 1000 : undefined,
    });
  }
  throw new Error('redirecionamentos demais (possível loop de cookies)');
}

/** Vale a pena tentar de novo? (rede instável e 5xx sim; 404/403/TLS não.) */
function ehTransitorio(e) {
  if (e instanceof ErroHttp) return [408, 425, 429, 500, 502, 503, 504].includes(e.status);
  if (/^(CERT_|UNABLE_TO_|DEPTH_ZERO|SELF_SIGNED|ERR_TLS_CERT|HOSTNAME_MISMATCH|ERR_SSL)/.test(e.code ?? '')) return false;
  return true; // timeout, ECONNRESET, EAI_AGAIN, ENOTFOUND intermitente...
}

/** Traduz erros técnicos em mensagens que dizem o que fazer. */
function explicar(e) {
  const code = e.code ?? '';
  if (/^(CERT_|UNABLE_TO_|DEPTH_ZERO|SELF_SIGNED|ERR_TLS_CERT)/.test(code)) {
    return `TLS: certificado não confiável (${code}). Se a fonte for oficial, use http: { relaxedTls: true } em sources.js`;
  }
  if (e instanceof ErroHttp) return e.message;
  return [code, e.message].filter(Boolean).join(' ');
}

/**
 * Baixa uma URL com timeout, retry exponencial (com jitter), cookies e charset.
 * @returns {Promise<{corpo: string, url: string, status: number, contentType: string}>}
 */
export async function baixar(url, opcoes = {}) {
  const cfg = { ...PADROES, ...opcoes, headers: { ...opcoes.headers } };
  let ultimo;
  for (let tentativa = 1; tentativa <= cfg.tentativas; tentativa++) {
    try {
      return await baixarUmaVez(url, cfg);
    } catch (e) {
      ultimo = e;
      if (!ehTransitorio(e) || tentativa === cfg.tentativas) break;
      const backoff = cfg.esperaBaseMs * 2 ** (tentativa - 1) + Math.random() * 500;
      await dormir(e.retryAfterMs ?? backoff);
    }
  }
  const erro = new Error(explicar(ultimo));
  erro.status = ultimo.status;
  throw erro;
}
