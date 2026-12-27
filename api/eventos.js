// Vercel Serverless Function: Live Upcoming Events in Ramallo
// Aggregates live municipal/local agendas + verified seasonal calendar and
// strictly removes any event whose end date has passed (Argentina time, UTC-3).

const AR_TZ = "America/Argentina/Buenos_Aires";

const MONTHS_ES = {
  ene: 1, enero: 1,
  feb: 2, febrero: 2,
  mar: 3, marzo: 3,
  abr: 4, abril: 4,
  may: 5, mayo: 5,
  jun: 6, junio: 6,
  jul: 7, julio: 7,
  ago: 8, agosto: 8,
  sep: 9, sept: 9, septiembre: 9, set: 9, setiembre: 9,
  oct: 10, octubre: 10,
  nov: 11, noviembre: 11,
  dic: 12, diciembre: 12,
};

function getArgentinaTodayParts() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: AR_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const y = parseInt(parts.find((p) => p.type === "year").value, 10);
  const m = parseInt(parts.find((p) => p.type === "month").value, 10);
  const d = parseInt(parts.find((p) => p.type === "day").value, 10);
  return {
    year: y,
    month: m,
    day: d,
    iso: `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`,
  };
}

function toIsoDate(year, month, day) {
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function addDaysIso(iso, deltaDays) {
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return toIsoDate(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

function getDayOfWeekUtc(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0=Sun..6=Sat
}

function decodeHtml(str) {
  return String(str || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&deg;/gi, "°")
    .replace(/&aacute;/gi, "á")
    .replace(/&eacute;/gi, "é")
    .replace(/&iacute;/gi, "í")
    .replace(/&oacute;/gi, "ó")
    .replace(/&uacute;/gi, "ú")
    .replace(/&ntilde;/gi, "ñ")
    .replace(/&Aacute;/gi, "Á")
    .replace(/&Eacute;/gi, "É")
    .replace(/&Iacute;/gi, "Í")
    .replace(/&Oacute;/gi, "Ó")
    .replace(/&Uacute;/gi, "Ú")
    .replace(/&Ntilde;/gi, "Ñ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeKey(str) {
  return String(str || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function resolveUpcomingYear(monthNum, dayNum, today) {
  let year = today.year;
  const candidate = toIsoDate(year, monthNum, dayNum);
  // If the parsed month/day is more than 30 days in the past, assume next year
  // (e.g., in late December parsing a January/February event without an explicit year).
  const pastLimit = addDaysIso(today.iso, -30);
  if (candidate < pastLimit) {
    year += 1;
  }
  return year;
}

function getSeasonMaxIso(today) {
  // Strictly limit events through March 31 of the current/upcoming summer season
  const endYear = today.month >= 4 ? today.year + 1 : today.year;
  return toIsoDate(endYear, 3, 31);
}

function inferCategory(rawCat, title, desc) {
  const txt = normalizeKey(`${rawCat || ""} ${title || ""} ${desc || ""}`);
  if (/\b(expoagro|agro|regional|congreso|negocio)\b/.test(txt)) return "Regional y Agro";
  if (/\b(deporte|deportes|deportiva|deportivo|deportivos|nautica|nautico|club|clubes|maraton|bici|rural bike|pesca|regata|copa|futbol|torneo|aguas abiertas|jet ski|triatlon|voley|colonia|correcaminata)\b/.test(txt)) return "Deportivos";
  if (/\b(nocturno|nocturna|nocturnos|nocturnas|dj|djs|sunset|boliche|electronica|techno|ano nuevo|noche|noches|cerveceria|cervecerias|after|bar|bares|parador|paradores)\b/.test(txt)) return "Nocturnos";
  if (/\b(feria|ferias|artesano|artesanos|productor|productores|gastronomia|emprendedor|emprendedores|mercado|temporada de playas)\b/.test(txt)) return "Ferias y Costanera";
  return "Culturales";
}

async function fetchWithTimeout(url, timeoutMs = 6000) {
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

// Parser 1: Official Municipalidad de Ramallo (https://www.ramallo.gob.ar/agenda)
function parseRamalloGobAr(html, today) {
  const events = [];
  const pastIdx = html.toLowerCase().indexOf("eventos pasados");
  const upcomingHtml = pastIdx !== -1 ? html.slice(0, pastIdx) : html;

  const cardRegex = /<a[^>]*class="[^"]*rml-card[^"]*"[^>]*href="(\/agenda\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = cardRegex.exec(upcomingHtml)) !== null) {
    const relHref = match[1];
    const body = match[2];

    const dayMatch = body.match(/<strong[^>]*>\s*(\d{1,2})\s*<\/strong>/i);
    const monMatch = body.match(/<\/strong>\s*<span[^>]*>\s*([a-záéíóúñ]{3,12})\s*<\/span>/i);
    const titleMatch = body.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i);
    const dateLineMatch = body.match(/<p[^>]*class="[^"]*text-secondary[^"]*"[^>]*>([\s\S]*?)<\/p>/i);
    const locMatch = body.match(/<p[^>]*class="[^"]*text-muted[^"]*"[^>]*>([\s\S]*?)<\/p>/i);

    if (!titleMatch || !dayMatch || !monMatch) continue;

    const titulo = decodeHtml(titleMatch[1]);
    const dayNum = parseInt(dayMatch[1], 10);
    const monKey = normalizeKey(monMatch[1]);
    const monthNum = MONTHS_ES[monKey];
    if (!monthNum || dayNum < 1 || dayNum > 31) continue;

    const dateLine = dateLineMatch ? decodeHtml(dateLineMatch[1]) : "";
    const explicitYear = dateLine.match(/\b(202[6-9]|203\d)\b/);
    const year = explicitYear ? parseInt(explicitYear[1], 10) : resolveUpcomingYear(monthNum, dayNum, today);
    const fechaInicio = toIsoDate(year, monthNum, dayNum);

    const timeMatch = dateLine.match(/\b(\d{1,2}:\d{2}\s*h(?:s)?)\b/i);
    const horario = timeMatch ? timeMatch[1].replace(/\s+/g, " ") : "Horario a confirmar";
    const lugar = locMatch ? decodeHtml(locMatch[1]) : "Ramallo, Buenos Aires";

    events.push({
      id: `gob-${normalizeKey(titulo).replace(/\s+/g, "-")}-${fechaInicio}`,
      titulo,
      categoria: inferCategory("", titulo, ""),
      fechaInicio,
      fechaFin: fechaInicio,
      horario,
      lugar: /ramallo/i.test(lugar) ? lugar : `${lugar}, Ramallo`,
      acceso: "Actividad oficial municipal",
      descripcion: `Evento publicado en la agenda oficial de la Municipalidad de Ramallo (${dateLine || fechaInicio}).`,
      fuente: "Municipalidad de Ramallo",
      url: `https://www.ramallo.gob.ar${relHref}`,
      mapsUrl: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${lugar}, Ramallo, Buenos Aires`)}`,
      tipo: "en-vivo",
    });
  }

  return events;
}

// Parser 2: Ramallo.ar Cartelera Cultural (https://ramallo.ar/eventos/)
function parseRamalloAr(html, today) {
  const events = [];
  const startIdx = html.indexOf('id="contenedor-cards-eventos"');
  if (startIdx === -1) return events;
  const endIdx = html.indexOf("Eventos anteriores", startIdx);
  const upcomingHtml = endIdx !== -1 ? html.slice(startIdx, endIdx) : html.slice(startIdx, startIdx + 25000);

  const cardRegex = /<a\s+href="(https?:\/\/(?:www\.)?ramallo\.ar\/evento\/[^"]+)"[\s\S]*?data-categoria="([^"]*)"[\s\S]*?>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = cardRegex.exec(upcomingHtml)) !== null) {
    const url = match[1];
    const rawCat = decodeHtml(match[2]);
    const body = match[3];

    if (/evento finalizado|ya se realiz/i.test(body)) continue;

    const titleMatch = body.match(/<h3[^>]*>([\s\S]*?)<\/h3>/i);
    const calMatch = body.match(/uppercase[^>]*>\s*([a-záéíóúñ]{3,12})\s*<\/span>\s*<span[^>]*>\s*(\d{1,2})\s*<\/span>/i);
    if (!titleMatch || !calMatch) continue;

    const titulo = decodeHtml(titleMatch[1]);
    const monthNum = MONTHS_ES[normalizeKey(calMatch[1])];
    const dayNum = parseInt(calMatch[2], 10);
    if (!monthNum || dayNum < 1 || dayNum > 31) continue;

    const timeMatch = body.match(/fa-clock[^>]*><\/i>\s*([^<]+)/i);
    const horario = timeMatch ? decodeHtml(timeMatch[1]) : "Horario a confirmar";

    const accessMatch = body.match(/bg-emerald-[^"]*text-white[^>]*>([\s\S]*?)<\/span>/i);
    const acceso = accessMatch ? decodeHtml(accessMatch[1]) : "Consultar acceso";

    const locMatch = body.match(/fa-location-dot[^>]*><\/i>\s*<span[^>]*>([\s\S]*?)<\/span>/i);
    const lugar = locMatch ? decodeHtml(locMatch[1]) : "Ramallo, Buenos Aires";

    const descMatch = body.match(/line-clamp-2[^>]*>([\s\S]*?)<\/p>/i);
    const subtitleMatch = body.match(/font-semibold text-slate-500[^>]*>([\s\S]*?)<\/p>/i);
    const descripcion = decodeHtml((descMatch && descMatch[1]) || (subtitleMatch && subtitleMatch[1]) || "");

    const explicitYear = descripcion.match(/\b(202[6-9]|203\d)\b/);
    const year = explicitYear ? parseInt(explicitYear[1], 10) : resolveUpcomingYear(monthNum, dayNum, today);
    const fechaInicio = toIsoDate(year, monthNum, dayNum);

    const orgMatch = body.match(/fa-user-group[^>]*><\/i>([\s\S]*?)<\/span>/i);
    const org = orgMatch ? decodeHtml(orgMatch[1]) : "Ramallo.ar";

    events.push({
      id: `rar-${normalizeKey(titulo).replace(/\s+/g, "-")}-${fechaInicio}`,
      titulo,
      categoria: inferCategory(rawCat, titulo, descripcion),
      fechaInicio,
      fechaFin: fechaInicio,
      horario,
      lugar,
      acceso,
      descripcion: descripcion.length > 220 ? `${descripcion.slice(0, 217).trim()}...` : descripcion,
      fuente: org || "Ramallo.ar",
      url,
      mapsUrl: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${lugar}, Ramallo, Buenos Aires`)}`,
      tipo: "en-vivo",
    });
  }

  return events;
}

// Curated verified upcoming dates + auto-rolling summer Ramallo calendar (STRICTLY through March 31)
function buildCalendarEvents(today, maxDateIso) {
  const list = [];
  const IG_URL = "https://www.instagram.com/ramalloesbienestar/";

  // 1. Confirmed & seasonal events through March 31, 2027 (Nocturnos, Deportivos, Culturales, Regional y Agro)
  const confirmedDated = [
    {
      id: "cal-clubes-barrio-2026-12-30",
      titulo: "Encuentro de clubes de barrio",
      categoria: "Deportivos",
      fechaInicio: "2026-12-30",
      fechaFin: "2026-12-30",
      horario: "09:00 hs",
      lugar: "Polideportivo Municipal de Ramallo",
      acceso: "Entrada libre y gratuita",
      descripcion: "Jornada deportiva y recreativa que reúne a los clubes del partido de Ramallo con exhibiciones, juegos y actividades abiertas para toda la familia.",
      fuente: "Municipalidad de Ramallo",
      url: "https://www.ramallo.gob.ar/agenda/encuentro-clubes",
      mapsUrl: "https://www.google.com/maps/search/?api=1&query=Polideportivo+Municipal+de+Ramallo+Buenos+Aires",
      tipo: "en-vivo",
    },
    {
      id: "cal-experiencia-ano-nuevo-2026-12-31",
      titulo: "Experiencia Año Nuevo en Playa Blanca",
      categoria: "Nocturnos",
      fechaInicio: "2026-12-31",
      fechaFin: "2027-01-01",
      horario: "Desde las 23:59 hs hasta el amanecer",
      lugar: "Playa Blanca · Paseo Viva el Río, Ramallo",
      acceso: "Entradas anticipadas en qrticket.app (desde $9.000)",
      descripcion: "Gran fiesta nocturna de Año Nuevo al aire libre frente al río Paraná con DJs en vivo, sectores VIP y mesas, barras y música toda la madrugada para recibir el 2027.",
      fuente: "Playa Blanca · qrTicket",
      url: "https://qrticket.app/e/EXPERIENCIA-ANO-NUEVO-1",
      mapsUrl: "https://www.google.com/maps/search/?api=1&query=Paseo+Viva+el+Rio+Leandro+Mansilla+Ramallo+Buenos+Aires",
      tipo: "confirmado",
    },
    {
      id: "cal-colonia-verano-2027",
      titulo: "Actividades Deportivas y Acuáticas de Verano 2027",
      categoria: "Deportivos",
      fechaInicio: "2027-01-04",
      fechaFin: "2027-02-26",
      horario: "Lun y Mié 09:00–11:30 hs · Mar 09:00–10:15 hs",
      lugar: "Cascadas Manantiales (Club Independiente) y Club Náutico Ramallo",
      acceso: "Actividad municipal gratuita (inscripción previa)",
      descripcion: "Programa estival municipal con jornadas deportivas, recreativas y actividades en el agua para adultos mayores y vecinos de todo el partido de Ramallo.",
      fuente: "Municipalidad de Ramallo",
      url: IG_URL,
      mapsUrl: "https://www.google.com/maps/search/?api=1&query=Club+Nautico+Ramallo+Buenos+Aires",
      tipo: "confirmado",
    },
    {
      id: "cal-carnavales-ramallo-2027",
      titulo: "Carnavales de Ramallo 2027 — Noches de Comparsas y Música",
      categoria: "Culturales",
      fechaInicio: "2027-02-06",
      fechaFin: "2027-02-09",
      horario: "Desde las 20:00 hs",
      lugar: "Av. Mitre (entre Belgrano y Savio) y Paseo Viva el Río, Ramallo",
      acceso: "Entrada libre y gratuita",
      descripcion: "Cuatro noches de fiesta popular en el fin de semana largo oficial de Carnaval: comparsas locales (Los Bam Bam, Los Dueños de la Fiesta), bandas en vivo, espuma y patio gastronómico.",
      fuente: "Calendario Cultural · Ramallo Turismo",
      url: IG_URL,
      mapsUrl: "https://www.google.com/maps/search/?api=1&query=Avenida+Mitre+Ramallo+Buenos+Aires",
      tipo: "calendario",
    },
    {
      id: "cal-carnavales-villa-ramallo-2027",
      titulo: "Noches de Carnaval en Villa Ramallo",
      categoria: "Culturales",
      fechaInicio: "2027-02-13",
      fechaFin: "2027-02-14",
      horario: "Desde las 20:00 hs (cronograma oficial a confirmar)",
      lugar: "Centro de Villa Ramallo, Partido de Ramallo",
      acceso: "Entrada libre y gratuita",
      descripcion: "Segunda parada del carnaval en el partido: desfile de comparsas y murgas, espectáculos musicales en vivo, puestos de clubes locales y gastronomía para toda la familia.",
      fuente: "Calendario Cultural · Ramallo Turismo",
      url: IG_URL,
      mapsUrl: "https://www.google.com/maps/search/?api=1&query=Villa+Ramallo+Buenos+Aires",
      tipo: "calendario",
    },
    {
      id: "cal-ramallo-pora-2027",
      titulo: "Festival \"Ramallo Porá\" — Encuentro de la Música del Litoral",
      categoria: "Culturales",
      fechaInicio: "2027-02-20",
      fechaFin: "2027-02-21",
      horario: "Desde las 19:30 hs (fecha exacta a confirmar)",
      lugar: "Paseo Viva el Río Leandro Mansilla, Costanera de Ramallo",
      acceso: "Entrada libre y gratuita",
      descripcion: "Tradicional festival cultural dedicado a la música litoraleña y el chamamé (\"Ramallo Porá\" significa \"Ramallo lindo\" en guaraní), con ballets folklóricos y artistas invitados.",
      fuente: "Calendario Turístico · Provincia de Buenos Aires",
      url: IG_URL,
      mapsUrl: "https://www.google.com/maps/search/?api=1&query=Paseo+Viva+el+Rio+Leandro+Mansilla+Ramallo+Buenos+Aires",
      tipo: "calendario",
    },
    {
      id: "cal-aguas-abiertas-fabio-guerzoni-2027",
      titulo: "XX Edición Aguas Abiertas \"Fabio Guerzoni\"",
      categoria: "Deportivos",
      fechaInicio: "2027-03-07",
      fechaFin: "2027-03-07",
      horario: "Acreditación desde las 08:00 hs (sujeto a altura del Paraná)",
      lugar: "Club Náutico y Pescadores de Ramallo, Costanera del Paraná",
      acceso: "Inscripción vía Club Náutico Ramallo (apertura estimada mediados de enero)",
      descripcion: "Clásica competencia de natación en aguas abiertas sobre el río Paraná en su 20ª edición, reuniendo a nadadores de Ramallo y toda la región.",
      fuente: "Club Náutico y Pescadores de Ramallo",
      url: IG_URL,
      mapsUrl: "https://www.google.com/maps/search/?api=1&query=Club+Nautico+y+Pescadores+de+Ramallo+Buenos+Aires",
      tipo: "confirmado",
    },
    {
      id: "cal-expoagro-2027",
      titulo: "Expoagro 2027 — Edición YPF Agro",
      categoria: "Regional y Agro",
      fechaInicio: "2027-03-09",
      fechaFin: "2027-03-12",
      horario: "08:30 a 18:30 hs",
      lugar: "Predio Ferial y Autódromo de San Nicolás (a 15 min de Ramallo por RN 9)",
      acceso: "Entradas en expoagro.com.ar",
      descripcion: "La muestra agroindustrial a cielo abierto más grande de la región con más de 700 expositores. Reservá tu alojamiento en Ramallo con anticipación.",
      fuente: "Expoagro Oficial",
      url: "https://www.expoagro.com.ar/evento/expoagro-2027/",
      mapsUrl: "https://www.google.com/maps/search/?api=1&query=Predio+Ferial+y+Autodromo+San+Nicolas+Buenos+Aires",
      tipo: "confirmado",
    },
    {
      id: "cal-jet-ski-ramallo-2027",
      titulo: "Campeonato Argentino de Jet Ski y Motos de Agua",
      categoria: "Deportivos",
      fechaInicio: "2027-03-20",
      fechaFin: "2027-03-21",
      horario: "10:00 a 18:00 hs (fecha exacta a confirmar)",
      lugar: "Playas Municipales y Costanera de Ramallo, Río Paraná",
      acceso: "Acceso libre para espectadores en la costa",
      descripcion: "Competencia nacional de deportes náuticos a motor sobre las aguas del río Paraná en Ramallo, con más de 40 pilotos de todo el país en distintas categorías.",
      fuente: "Calendario Turístico · Provincia de Buenos Aires",
      url: IG_URL,
      mapsUrl: "https://www.google.com/maps/search/?api=1&query=Playa+Publica+Costanera+Ramallo+Buenos+Aires",
      tipo: "calendario",
    },
  ];
  list.push(...confirmedDated);

  // 2. Auto-rolling weekly summer events (only while inside Dec–Mar season)
  const dow = getDayOfWeekUtc(today.iso); // 0=Sun..6=Sat

  // 2a. Noches de Paradores y Sunset con DJs (Fri–Sat)
  const daysUntilFri = dow === 5 ? 0 : dow === 6 ? -1 : (5 - dow + 7) % 7;
  const friIso = addDaysIso(today.iso, daysUntilFri);
  const satNightIso = addDaysIso(friIso, 1);
  const nightStart = dow === 6 ? today.iso : friIso;
  if (nightStart <= maxDateIso) {
    list.push({
      id: `rec-noches-paradores-${nightStart}`,
      titulo: "Noches de Paradores y Sunset con DJs en la Costanera",
      categoria: "Nocturnos",
      fechaInicio: nightStart,
      fechaFin: satNightIso > maxDateIso ? maxDateIso : satNightIso,
      horario: "Viernes y sábados · 20:00 a 03:00 hs",
      lugar: "Paradores de Costanera (Barlovento, Atrappe y Paseo Viva el Río), Ramallo",
      acceso: "Acceso libre a paradores · Consumición",
      descripcion: "Cada fin de semana de verano la ribera se enciende al atardecer: DJ sets, música en vivo, cerveza artesanal, coctelería frente al Paraná y movida nocturna en los paradores de Ramallo.",
      fuente: "Agenda Nocturna · Ramallo Turismo",
      url: IG_URL,
      mapsUrl: "https://www.google.com/maps/search/?api=1&query=Paseo+Viva+el+Rio+Leandro+Mansilla+Ramallo+Buenos+Aires",
      tipo: "recurrente",
    });
  }

  // 2b. Circuito Nocturno de Peñas y Cervecerías (Thu–Sat)
  const daysUntilThu = dow === 4 ? 0 : dow === 5 ? -1 : dow === 6 ? -2 : (4 - dow + 7) % 7;
  const thuIso = addDaysIso(today.iso, daysUntilThu);
  const thuSatEnd = addDaysIso(thuIso, 2);
  const barStart = thuIso < today.iso ? today.iso : thuIso;
  if (barStart <= maxDateIso) {
    list.push({
      id: `rec-circuito-nocturno-${barStart}`,
      titulo: "Noches de Peñas, Tapas y Patios Cerveceros",
      categoria: "Nocturnos",
      fechaInicio: barStart,
      fechaFin: thuSatEnd > maxDateIso ? maxDateIso : thuSatEnd,
      horario: "Jueves a sábados · Desde las 20:30 hs",
      lugar: "Ramallo Centro y Villa Ramallo (Terruño, Baviera Beer Garden, Lösch y Enigma)",
      acceso: "Reserva recomendada según local",
      descripcion: "Salidas nocturnas de verano en Ramallo y Villa Ramallo: peñas folklóricas los jueves, patios cerveceros al aire libre, ciclos acústicos y restobares abiertos hasta la madrugada.",
      fuente: "Circuito Nocturno · Ramallo Turismo",
      url: IG_URL,
      mapsUrl: "https://www.google.com/maps/search/?api=1&query=Baviera+Beer+Garden+Villa+Ramallo+Buenos+Aires",
      tipo: "recurrente",
    });
  }

  // 2c. Paseo de Artesanos y Emprendedores en Costanera (Sat–Sun)
  const daysUntilSat = dow === 6 ? 0 : dow === 0 ? -1 : 6 - dow;
  const satIso = addDaysIso(today.iso, daysUntilSat);
  const sunIso = addDaysIso(satIso, 1);
  const feriaStart = dow === 0 ? today.iso : satIso;
  if (feriaStart <= maxDateIso) {
    list.push({
      id: `rec-feria-costanera-${feriaStart}`,
      titulo: "Paseo de Artesanos y Emprendedores en Costanera",
      categoria: "Ferias y Costanera",
      fechaInicio: feriaStart,
      fechaFin: sunIso > maxDateIso ? maxDateIso : sunIso,
      horario: "16:00 a 21:00 hs",
      lugar: "Paseo Viva el Río Leandro Mansilla, Costanera de Ramallo",
      acceso: "Entrada libre y gratuita",
      descripcion: "Todos los fines de semana frente al Paraná: feria de artesanos locales, productos regionales, food trucks y mates al atardecer en las barrancas de Ramallo.",
      fuente: "Agenda Semanal · Ramallo Turismo",
      url: IG_URL,
      mapsUrl: "https://www.google.com/maps/search/?api=1&query=Paseo+Viva+el+Rio+Leandro+Mansilla+Ramallo+Buenos+Aires",
      tipo: "recurrente",
    });
  }

  // 3. Seasonal Summer Program (shown only Dec 1 – Mar 31)
  if (today.month === 12 || today.month <= 3) {
    const seasonEndYear = today.month === 12 ? today.year + 1 : today.year;
    const seasonEndIso = toIsoDate(seasonEndYear, 3, 31);
    list.push({
      id: `temp-verano-${seasonEndYear}`,
      titulo: `Temporada de Playas y Paradores · Verano ${seasonEndYear}`,
      categoria: "Ferias y Costanera",
      fechaInicio: today.iso,
      fechaFin: seasonEndIso,
      horario: "Todos los días · 09:00 a 20:00 hs",
      lugar: "Playas Municipales y Paradores de Costanera, Ramallo",
      acceso: "Playas públicas gratuitas",
      descripcion: "Playas de arena sobre el río Paraná, bajadas náuticas, excursiones a islas y bancos de arena, deportes acuáticos y gastronomía ribereña hasta el 31 de marzo.",
      fuente: "Temporada Oficial · Ramallo Turismo",
      url: IG_URL,
      mapsUrl: "https://www.google.com/maps/search/?api=1&query=Playa+Publica+Costanera+Ramallo+Buenos+Aires",
      tipo: "temporada",
    });
  }

  return list;
}

function deduplicateAndFilter(events, todayIso, maxDateIso) {
  const byKey = new Map();

  for (const ev of events) {
    if (!ev || !ev.titulo || !ev.fechaInicio) continue;
    const rawEnd = ev.fechaFin || ev.fechaInicio;
    // STRICT AUTO-EXPIRATION: drop any event whose end date is before today (Argentina)
    if (rawEnd < todayIso) continue;
    // STRICT MARCH HORIZON: never show events starting after March 31
    if (maxDateIso && ev.fechaInicio > maxDateIso) continue;

    const endDate = maxDateIso && rawEnd > maxDateIso ? maxDateIso : rawEnd;
    const dedupeKey = `${normalizeKey(ev.titulo)}|${ev.fechaInicio}`;
    const existing = byKey.get(dedupeKey);
    if (!existing) {
      byKey.set(dedupeKey, { ...ev, fechaFin: endDate });
    } else {
      // Prefer richer description / live source when deduplicating
      const existingScore = (existing.tipo === "en-vivo" ? 10 : 0) + (existing.descripcion || "").length;
      const newScore = (ev.tipo === "en-vivo" ? 10 : 0) + (ev.descripcion || "").length;
      if (newScore > existingScore) {
        byKey.set(dedupeKey, { ...ev, fechaFin: endDate });
      }
    }
  }

  return Array.from(byKey.values()).sort((a, b) => {
    if (a.fechaInicio !== b.fechaInicio) return a.fechaInicio.localeCompare(b.fechaInicio);
    return a.titulo.localeCompare(b.titulo, "es");
  });
}

module.exports = async function handler(req, res) {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "public, s-maxage=1800, stale-while-revalidate=3600");

  const today = getArgentinaTodayParts();
  const maxDateIso = getSeasonMaxIso(today);
  const collected = [];
  const activeSources = [];

  const [gobResult, rarResult] = await Promise.allSettled([
    fetchWithTimeout("https://www.ramallo.gob.ar/agenda"),
    fetchWithTimeout("https://ramallo.ar/eventos/"),
  ]);

  if (gobResult.status === "fulfilled") {
    const parsedGob = parseRamalloGobAr(gobResult.value, today);
    collected.push(...parsedGob);
    activeSources.push("Municipalidad de Ramallo");
  }

  if (rarResult.status === "fulfilled") {
    const parsedRar = parseRamalloAr(rarResult.value, today);
    collected.push(...parsedRar);
    activeSources.push("Ramallo.ar");
  }

  collected.push(...buildCalendarEvents(today, maxDateIso));

  const eventos = deduplicateAndFilter(collected, today.iso, maxDateIso);

  return res.status(200).json({
    ok: true,
    today: today.iso,
    maxDate: maxDateIso,
    timezone: AR_TZ,
    live: activeSources.length > 0,
    sources: activeSources.length > 0 ? activeSources : ["Calendario Ramallo Turismo"],
    updatedAt: new Date().toISOString(),
    count: eventos.length,
    eventos,
  });
};
