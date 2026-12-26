// Vercel Serverless Function: Live Río Paraná river height at Puerto Ramallo (Prefectura Naval Argentina)
const FALLBACK_DATA = {
  puerto: "Ramallo",
  rio: "Paraná",
  altura: 3.54,
  alerta: 3.5,
  evacuacion: 4.0,
  estado: "Alerta",
  variacion: "+0.05",
  fecha: "26/12/2026 06:00",
  fuente: "Prefectura Naval Argentina",
  sourceUrl: "https://contenidosweb.prefecturanaval.gob.ar/alturas/",
  live: false,
};

function computeEstado(altura, alerta = 3.5, evacuacion = 4.0) {
  if (altura >= evacuacion) return "Evacuación";
  if (altura >= alerta) return "Alerta";
  return "Normal";
}

function parseNumber(raw) {
  if (!raw) return null;
  const cleaned = String(raw).replace(",", ".").match(/-?\d+(\.\d+)?/);
  return cleaned ? parseFloat(cleaned[0]) : null;
}

function parseRamalloFromHtml(html) {
  const rowRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let match;
  while ((match = rowRegex.exec(html)) !== null) {
    const rowHtml = match[1];
    if (!/\bramallo\b/i.test(rowHtml)) continue;
    const cells = [];
    const cellRegex = /<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi;
    let c;
    while ((c = cellRegex.exec(rowHtml)) !== null) {
      cells.push(c[1].replace(/<[^>]+>/g, " ").replace(/&nbsp;/gi, " ").replace(/\s+/g, " ").trim());
    }
    if (cells.length >= 3) {
      // Find the first plausible river height number (between -2.0 and 10.0) after the port/river name
      const nums = cells.slice(1).map(parseNumber).filter((n) => n !== null && n >= -2 && n <= 10);
      if (nums.length >= 1) {
        const altura = nums[0];
        const dateCell = cells.find((txt) => /\d{1,2}\/\d{1,2}\/\d{2,4}|\d{1,2}:\d{2}/.test(txt)) || "";
        return {
          puerto: "Ramallo",
          rio: "Paraná",
          altura: Number(altura.toFixed(2)),
          alerta: 3.5,
          evacuacion: 4.0,
          estado: computeEstado(altura, 3.5, 4.0),
          fecha: dateCell || new Date().toLocaleDateString("es-AR", { timeZone: "America/Argentina/Buenos_Aires" }),
          fuente: "Prefectura Naval Argentina",
          sourceUrl: "https://contenidosweb.prefecturanaval.gob.ar/alturas/",
          live: true,
        };
      }
    }
  }
  return null;
}

async function fetchWithTimeout(url, timeoutMs = 6500) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        "User-Agent": "RamalloTurismo/1.0 (+https://ramalloturismo.com)",
        Accept: "text/html,application/xhtml+xml",
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

module.exports = async function handler(req, res) {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "public, s-maxage=900, stale-while-revalidate=3600");

  const sources = [
    { url: "https://contenidosweb.prefecturanaval.gob.ar/alturas/", label: "Prefectura Naval Argentina" },
    { url: "https://cim.fich.unl.edu.ar/rios/parana/alturas", label: "Prefectura Naval Argentina (vía UNL)" },
  ];

  for (const src of sources) {
    try {
      const html = await fetchWithTimeout(src.url);
      const parsed = parseRamalloFromHtml(html);
      if (parsed) {
        parsed.fuente = src.label;
        return res.status(200).json(parsed);
      }
    } catch (_) {
      // Try next source
    }
  }

  return res.status(200).json(FALLBACK_DATA);
};
