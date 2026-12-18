/*
 * Resolve o player "TAP" atual do TopAnimes (dez/2026).
 *
 * Fluxo do site:
 *   1. Página do episódio tem botões .tap-open[data-num] e um script inline com
 *      action:"tap_secure_issue", episode:"<id>", nonce:"<nonce>".
 *   2. POST admin-ajax.php (tap_secure_issue) -> URL do protetor (metilinksemvoce.site).
 *   3. Protetor contém "/bridge.php?u=<url da página de espera>" (formadeganhardinheiro.net/...?token=...).
 *   4. A página de espera tem timer controlado pelo SERVIDOR:
 *        GET <pagina>?token=...&unlock=1 -> 425 {"wait":N} até liberar, depois
 *        {"ok":true,"proplayer":"https://topanimes.org/player.php?id=..."}.
 *      O relógio começa na primeira chamada de unlock e é ligado ao cookie de sessão.
 *      Sessão nova: ~30s. Sessão que já liberou antes: ~10s por token novo.
 *   5. player.php -> <iframe id="ppFrame" src="(embed real)">. O id do player.php expira,
 *      mas o embed real é estável, então ele é guardado em cache por episódio+servidor.
 *
 * Cada servidor (num) usa a sua própria sessão persistente, para que vários servidores
 * liberem em paralelo e as próximas requisições caiam no timer curto.
 */

const axios = require("axios");
const { TTLCache } = require("../utils/cache");

const USER_AGENT =
  process.env.TOPANIMES_USER_AGENT ||
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const REQUEST_TIMEOUT_MS = Number(process.env.TOPANIMES_TIMEOUT_MS || 15000);
const MAX_WAIT_MS = Number(process.env.TOPANIMES_TAP_MAX_WAIT_MS || 50000);
const EMBED_TTL_MS = Number(process.env.TOPANIMES_TAP_EMBED_TTL_MS || 7 * 24 * 3600 * 1000);
const DEBUG = process.env.TOPANIMES_DEBUG_STREAMS === "1";

function debugLog(message, extra) {
  if (!DEBUG) {
    return;
  }
  if (typeof extra === "undefined") {
    console.log(`[tap] ${message}`);
  } else {
    console.log(`[tap] ${message}`, extra);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function decodeHtml(value) {
  return String(value)
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, "\"")
    .replace(/&#0?39;/g, "'");
}

/* ----------------------------- sessão com cookies ----------------------------- */

class CookieSession {
  constructor() {
    this.jar = new Map(); // host -> Map(name -> value)
  }

  cookieHeader(url) {
    const host = new URL(url).hostname;
    const pairs = [];
    for (const [domain, cookies] of this.jar) {
      if (host === domain || host.endsWith(`.${domain}`)) {
        for (const [name, value] of cookies) {
          pairs.push(`${name}=${value}`);
        }
      }
    }
    return pairs.join("; ");
  }

  store(url, setCookie) {
    if (!setCookie) {
      return;
    }
    const list = Array.isArray(setCookie) ? setCookie : [setCookie];
    const host = new URL(url).hostname;
    for (const raw of list) {
      const [pair, ...attrs] = String(raw).split(";");
      const eq = pair.indexOf("=");
      if (eq <= 0) {
        continue;
      }
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const domainAttr = attrs.map((a) => a.trim()).find((a) => /^domain=/i.test(a));
      const domain = domainAttr ? domainAttr.slice(7).replace(/^\./, "").toLowerCase() : host;
      if (!this.jar.has(domain)) {
        this.jar.set(domain, new Map());
      }
      this.jar.get(domain).set(name, value);
    }
  }

  async request(method, url, { headers = {}, data, maxRedirects = 5 } = {}) {
    let current = url;
    let currentMethod = method;
    let body = data;

    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      const cookie = this.cookieHeader(current);
      const response = await axios.request({
        method: currentMethod,
        url: current,
        data: body,
        timeout: REQUEST_TIMEOUT_MS,
        maxRedirects: 0,
        responseType: "text",
        transformResponse: [(raw) => raw],
        validateStatus: () => true,
        headers: {
          "User-Agent": USER_AGENT,
          "Accept-Language": "pt-BR,pt;q=0.9",
          ...(cookie ? { Cookie: cookie } : {}),
          ...headers
        }
      });

      this.store(current, response.headers["set-cookie"]);

      const location = response.headers.location;
      if (response.status >= 300 && response.status < 400 && location) {
        current = new URL(location, current).toString();
        currentMethod = "GET";
        body = undefined;
        continue;
      }

      return { status: response.status, text: String(response.data || ""), url: current };
    }

    throw new Error(`muitos redirects: ${url}`);
  }
}

/* ------------------------------- parse da página ------------------------------- */

function parseTapEpisode(html, pageUrl) {
  const content = String(html || "");
  if (!content.includes("tap_secure_issue")) {
    return null;
  }

  const scriptMatch = content.match(/<script[^>]*>([^<]*tap_secure_issue[\s\S]*?)<\/script>/i);
  const script = scriptMatch ? scriptMatch[1] : content;

  const episode = script.match(/episode\s*:\s*["'](\d+)["']/);
  const nonce = script.match(/nonce\s*:\s*["']([a-z0-9]+)["']/i);
  if (!episode || !nonce) {
    return null;
  }

  const ajaxMatch = script.match(/fetch\(\s*["']([^"']+admin-ajax\.php)["']/);
  const ajaxUrl = ajaxMatch
    ? new URL(ajaxMatch[1].replace(/\\\//g, "/"), pageUrl).toString()
    : new URL("/wp-admin/admin-ajax.php", pageUrl).toString();

  const servers = [];
  const buttonRegex = /<button[^>]*class=["'][^"']*\btap-open\b[^"']*["'][^>]*data-num=["'](\d+)["'][^>]*>([\s\S]*?)<\/button>/gi;
  let match;
  while ((match = buttonRegex.exec(content)) !== null) {
    servers.push({
      num: match[1],
      name: match[2].replace(/<[^>]+>/g, "").trim() || `Servidor ${match[1]}`
    });
  }

  return { episode: episode[1], nonce: nonce[1], ajaxUrl, servers };
}

/* --------------------------------- resolvedor --------------------------------- */

class TapResolver {
  constructor() {
    this.sessions = new Map(); // num -> CookieSession
    this.embedCache = new TTLCache();
    this.inflight = new Map();
  }

  sessionFor(num) {
    if (!this.sessions.has(num)) {
      this.sessions.set(num, new CookieSession());
    }
    return this.sessions.get(num);
  }

  async resolve(info, server, pageUrl) {
    const key = `${info.episode}:${server.num}`;
    const cached = this.embedCache.get(key);
    if (cached) {
      debugLog("cache hit", { key });
      return cached;
    }

    if (this.inflight.has(key)) {
      return this.inflight.get(key);
    }

    const job = this.resolveUncached(info, server, pageUrl)
      .then((embed) => {
        if (embed) {
          this.embedCache.set(key, embed, EMBED_TTL_MS);
        }
        return embed;
      })
      .finally(() => this.inflight.delete(key));

    this.inflight.set(key, job);
    return job;
  }

  async resolveUncached(info, server, pageUrl) {
    const session = this.sessionFor(server.num);
    const origin = new URL(pageUrl).origin;
    const started = Date.now();

    // 1) emissão do link do protetor
    const issue = await session.request("POST", info.ajaxUrl, {
      data: new URLSearchParams({
        action: "tap_secure_issue",
        episode: info.episode,
        num: server.num,
        nonce: info.nonce
      }).toString(),
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        Referer: pageUrl,
        Origin: origin
      }
    });

    let issued;
    try {
      issued = JSON.parse(issue.text);
    } catch (_) {
      throw new Error(`tap_secure_issue inválido (HTTP ${issue.status})`);
    }
    if (!issued.success || !issued.data || !issued.data.url) {
      throw new Error(`tap_secure_issue falhou: ${typeof issued.data === "string" ? issued.data : issue.status}`);
    }
    const protectorUrl = issued.data.url;
    debugLog("protetor", { num: server.num, protectorUrl });

    // 2) protetor -> URL da página de espera (pula bridge e anúncios)
    const protector = await session.request("GET", protectorUrl, { headers: { Referer: `${origin}/` } });
    let waitPage = null;
    const bridge = protector.text.match(/bridge\.php\?u=([^"'&\s<>]+)/);
    if (bridge) {
      waitPage = decodeURIComponent(bridge[1]);
    } else {
      const tokenUrl = protector.text.match(/https?:\/\/[^"'\s<>]+\?token=[^"'\s<>]+/);
      if (tokenUrl) {
        waitPage = decodeHtml(tokenUrl[0]);
      }
    }
    if (!waitPage) {
      const title = (protector.text.match(/<title>([^<]*)/i) || [])[1] || "";
      debugLog("protetor sem bridge", {
        status: protector.status,
        finalUrl: protector.url,
        title,
        snippet: protector.text.replace(/\s+/g, " ").slice(0, 400)
      });
      throw new Error("formato do protetor mudou (sem bridge/token)");
    }

    // 3) unlock respeitando o timer do servidor
    const parsedWait = new URL(waitPage);
    const unlockUrl = new URL(parsedWait.pathname, parsedWait.origin);
    unlockUrl.searchParams.set("token", parsedWait.searchParams.get("token"));
    unlockUrl.searchParams.set("unlock", "1");

    let proplayer = null;
    for (let attempt = 0; attempt < 20 && !proplayer; attempt += 1) {
      const res = await session.request("GET", unlockUrl.toString(), { headers: { Accept: "application/json" } });
      let json = null;
      try {
        json = JSON.parse(res.text);
      } catch (_) {
        // segue abaixo
      }

      if (json && json.ok && json.proplayer) {
        proplayer = json.proplayer;
        break;
      }

      if (res.status === 425 && json && json.wait) {
        const waitMs = Math.max(1, parseInt(json.wait, 10) || 1) * 1000 + 300;
        if (Date.now() - started + waitMs > MAX_WAIT_MS) {
          throw new Error(`timer do servidor excede o limite (${json.wait}s)`);
        }
        debugLog("aguardando timer", { num: server.num, wait: json.wait });
        await sleep(waitMs);
        continue;
      }

      throw new Error(`unlock respondeu HTTP ${res.status}`);
    }
    if (!proplayer) {
      throw new Error("unlock não liberou");
    }
    debugLog("proplayer", { num: server.num, proplayer, ms: Date.now() - started });

    // 4) player.php -> embed real
    const player = await session.request("GET", proplayer, { headers: { Referer: pageUrl } });
    const tag =
      player.text.match(/<iframe[^>]*id=["']ppFrame["'][^>]*>/i) ||
      player.text.match(/<iframe[^>]*src=["']https?:[^>]*>/i);
    const src = tag && tag[0].match(/\ssrc=["']([^"']+)["']/i);
    if (!src) {
      throw new Error("player.php sem iframe");
    }

    return decodeHtml(src[1]);
  }
}

const tapResolver = new TapResolver();

module.exports = {
  parseTapEpisode,
  tapResolver,
  TapResolver,
  CookieSession
};
