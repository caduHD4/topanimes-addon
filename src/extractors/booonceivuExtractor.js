const http = require("../utils/http");

// Embeds *.booonceivu.shop (servidores Zuplay e Vidstreaming do player TAP).
// Exigem Referer do TopAnimes. Há dois formatos:
//  - página com API: a mesma URL com Accept: application/json devolve {status, midias:[{qualidade,url(m3u8)}]}
//  - página jwplayer com sources: [{"file": "...mp4?X-Amz-...", "label": "1080p"}]

const SITE_REFERER = process.env.TOPANIMES_SITE_REFERER || "https://topanimes.org/";

const QUALITY_LABELS = { SD: "1080p", LD: "720p", FD: "360p" };
const QUALITY_WEIGHT = { "1080p": 3, "720p": 2, "360p": 1 };

function labelFor(raw) {
  const up = String(raw || "AUTO").toUpperCase();
  if (QUALITY_LABELS[up]) {
    return QUALITY_LABELS[up];
  }
  if (up.includes("1080")) {
    return "1080p";
  }
  if (up.includes("720")) {
    return "720p";
  }
  return up;
}

function sortByQuality(list) {
  return list.sort((a, b) => (QUALITY_WEIGHT[b.quality] || 0) - (QUALITY_WEIGHT[a.quality] || 0));
}

async function extractBooonceivu(url, name) {
  const label = name ? name.charAt(0).toUpperCase() + name.slice(1) : "Booonceivu";
  const headers = { Referer: SITE_REFERER };

  // 1) tenta a API JSON
  try {
    const api = await http.get(url, {
      headers: { ...headers, Accept: "application/json" },
      responseType: "text",
      transformResponse: [(raw) => raw]
    });
    const data = JSON.parse(String(api.data || ""));
    if (data && data.status === "success" && Array.isArray(data.midias) && data.midias.length > 0) {
      return sortByQuality(data.midias
        .filter((m) => m && m.url)
        .map((m) => ({ quality: labelFor(m.qualidade), url: m.url })))
        .map((m) => ({ title: `${label} - ${m.quality}`, url: m.url, referer: url }));
    }
  } catch (_) {
    // não é a variante com API; segue para o HTML
  }

  // 2) HTML com jwplayer sources
  const page = await http.get(url, { headers, responseType: "text", transformResponse: [(raw) => raw] });
  const html = String(page.data || "");
  const results = [];
  const objectRegex = /\{[^{}]*"file"\s*:\s*"[^"]+"[^{}]*\}/g;
  let match;
  while ((match = objectRegex.exec(html)) !== null) {
    const obj = match[0];
    const fileMatch = obj.match(/"file"\s*:\s*"([^"]+)"/);
    const labelMatch = obj.match(/"label"\s*:\s*"([^"]*)"/);
    const fileUrl = fileMatch[1].replace(/\\\//g, "/").replace(/&amp;/g, "&");
    if (/\.(mp4|m3u8)(\?|$)/i.test(fileUrl)) {
      results.push({ quality: labelFor(labelMatch ? labelMatch[1] : "auto"), url: fileUrl });
    }
  }

  return sortByQuality(results).map((m) => ({ title: `${label} - ${m.quality}`, url: m.url, referer: url }));
}

module.exports = {
  extractBooonceivu
};
