/* Lector de la credencial INE (anverso) — adaptado del proyecto «Lector INE»
   para el módulo Representantes de GreenBoard. Se ejecuta en el navegador;
   la imagen no se envía a ningún servidor para leerla. */
(function (root) {
'use strict';
const INE_PARSER_VERSION = 4;

/* ============================================================
   Parser del anverso de la credencial INE a partir del texto OCR
   Devuelve: nombre, sexo, domicilio, clave_elector, curp,
             fecha_nacimiento, seccion, anio_registro, vigencia
   ============================================================ */

// Confusiones típicas del OCR según si se espera dígito o letra
const TO_DIGIT  = { O: '0', Q: '0', D: '0', U: '0', I: '1', L: '1', J: '1', T: '7', Z: '2', S: '5', B: '8', G: '6', A: '4' };
const TO_LETTER = { '0': 'O', '1': 'I', '2': 'Z', '4': 'A', '5': 'S', '6': 'G', '7': 'T', '8': 'B' };

const CODES = {
  curp: {
    pattern: 'LLLLDDDDDDLLLLLLXD',
    re: /^[A-Z]{4}\d{2}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])[HM][A-Z]{5}[A-Z\d]\d$/,
    label: /CURP/,
  },
  clave: {
    pattern: 'LLLLLLDDDDDDDDLDDD',
    re: /^[A-Z]{6}\d{2}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])\d{2}[HM]\d{3}$/,
    label: /CLAVE|ELECTOR/,
  },
};

const DATE_RE = /(\d{2})\s*[\/|\-.]\s*(\d{2})\s*[\/|\-.]\s*((?:19|20)\d{2})/;
const VIG_RE  = /((?:19|20)\d{2})\s*[-–—~]\s*(20\d{2})/;
const REG_RE  = /\b((?:19|20)\d{2})\s*(\d{2})\b/;

// Palabras de la credencial que nunca forman parte del nombre/domicilio
const LABEL_WORDS = [
  'NOMBRE', 'DOMICILIO', 'SEXO', 'FECHA', 'NACIMIENTO', 'INSTITUTO', 'NACIONAL',
  'ELECTORAL', 'MEXICO', 'CREDENCIAL', 'PARA', 'VOTAR', 'CLAVE', 'ELECTOR', 'GENERO', 'INDIGENA',
];
// Palabras que marcan el encabezado (arriba del nombre)
const HEADER_WORDS = ['INSTITUTO', 'NACIONAL', 'ELECTORAL', 'CREDENCIAL', 'VOTAR', 'MEXICO'];
const CONNECTORS = new Set(['DE', 'DEL', 'LA', 'LAS', 'LOS', 'Y']);

// Quita acentos para comparar etiquetas (conserva Ñ)
const norm = s => s.replace(/Ñ/g, '\u0001').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\u0001/g, 'Ñ');

function lev(a, b) {
  const m = a.length, n = b.length;
  if (Math.abs(m - n) > 3) return 99;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}

// ¿El token se parece a una palabra de etiqueta? (tolera errores de OCR)
function isLabelLike(tok, words = LABEL_WORDS) {
  return words.some(w => {
    const max = w.length >= 8 ? 2 : w.length >= 5 ? 1 : 0;
    return lev(tok, w) <= max;
  });
}
const tokens = line => norm(line).split(/[^A-Z0-9Ñ]+/).filter(Boolean);
const hasWord = (line, word) => tokens(line).some(t => isLabelLike(t, [word]));

// El OCR mete texto de la foto (izquierda) o de la foto fantasma (derecha)
// separado por muchos espacios. Nos quedamos con el bloque con más texto.
function mainSegment(line) {
  const segs = line.split(/\s{3,}/).map(x => x.trim()).filter(Boolean);
  if (segs.length <= 1) return line.trim();
  const score = x => (x.match(/[A-ZÑ0-9]/g) || []).length;
  return segs.reduce((a, b) => (score(b) > score(a) ? b : a));
}

function coerce(str, pattern) {
  let out = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = str[i], p = pattern[i];
    if (p === 'D') out += /\d/.test(c) ? c : (TO_DIGIT[c] ?? c);
    else if (p === 'L') out += /[A-ZÑ]/.test(c) ? c : (TO_LETTER[c] ?? c);
    else out += c;
  }
  return out;
}

function validDate(y, m, d) {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

// Busca un código de 18 caracteres (CURP o clave) tolerando errores de OCR.
// Devuelve { value, index } (index = línea donde se encontró)
// Carácter 17 de la CURP: dígito si nació antes del 2000, letra si después.
// El OCR confunde 0/O, así que lo decidimos con el año de nacimiento.
function fixCurpCentury(v) {
  const yy = +v.substr(4, 2);
  if (isNaN(yy)) return v;
  const before2000 = 2000 + yy > new Date().getFullYear();
  const c = v[16];
  const fixed = before2000 ? (/\d/.test(c) ? c : (TO_DIGIT[c] ?? c)) : (/[A-Z]/.test(c) ? c : (TO_LETTER[c] ?? c));
  return v.slice(0, 16) + fixed + v.slice(17);
}

function findCode(lines, { pattern, re, label }, exclude) {
  const scan = line => {
    const c = norm(line).replace(/[^A-Z0-9]/g, '');
    for (let i = 0; i + 18 <= c.length; i++) {
      let v = coerce(c.substr(i, 18), pattern);
      if (pattern === CODES.curp.pattern) v = fixCurpCentury(v);
      if (re.test(v) && v !== exclude) return v;
    }
    return null;
  };
  for (let i = 0; i < lines.length; i++) {
    if (!label.test(norm(lines[i]).replace(/\s/g, ''))) continue;
    let v = scan(lines[i]);
    if (v) return { value: v, index: i };
    if (lines[i + 1] && (v = scan(lines[i + 1]))) return { value: v, index: i + 1 };
  }
  for (let i = 0; i < lines.length; i++) {
    const v = scan(lines[i]);
    if (v) return { value: v, index: i };
  }
  return { value: null, index: -1 };
}

// Valor después de una etiqueta (misma línea o línea siguiente)
function labelValue(lines, labelRe, valueRe, prep = s => s) {
  for (let i = 0; i < lines.length; i++) {
    const n = norm(lines[i]);
    const m = n.match(labelRe);
    if (!m) continue;
    let v = prep(n.slice(m.index + m[0].length)).match(valueRe);
    if (v) return v;
    if (lines[i + 1] && (v = prep(norm(lines[i + 1])).match(valueRe))) return v;
  }
  return null;
}

/* ---------- Limpieza de líneas de nombre y domicilio ---------- */

function cleanName(line) {
  const toks = norm(mainSegment(line))
    .replace(/F\w{3,4}\s+DE\s+NAC\w*/g, ' ')      // "FECHA DE NACIMIENTO"
    .replace(/SEXO\s*[HM]?\b/g, ' ')
    .replace(/[^A-ZÑ ]/g, ' ')
    .split(/\s+/)
    .filter(t => t && !isLabelLike(t))
    .filter(t => CONNECTORS.has(t) || (t.length >= 2 && /[AEIOU]/.test(t)));
  // Una línea hecha solo de conectores ("DE", "LA") es ruido
  if (!toks.some(t => !CONNECTORS.has(t) && t.length >= 3)) return '';
  return toks.join(' ');
}

function cleanAddress(line) {
  const parts = norm(mainSegment(line))
    .split(/\s+/)
    .filter(t => !isLabelLike(t.replace(/[^A-Z0-9Ñ]/g, ''), ['DOMICILIO']));
  // Letras sueltas al final suelen ser ruido del OCR ("100 E")
  while (parts.length > 1 && /^[^A-Z0-9Ñ]*[A-ZÑ][^A-Z0-9Ñ]*$/.test(parts[parts.length - 1])) parts.pop();
  const s = parts.join(' ')
    .replace(/[^A-ZÑ0-9 .,#\-\/]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.,\-\/]+|[\s,\-\/]+$/g, '')
    .trim();
  const alnum = (s.match(/[A-ZÑ0-9]/g) || []).length;
  return s.length >= 3 && alnum / s.length > 0.6 ? s : '';
}

const isHeader = line => tokens(line).some(t => t.length >= 5 && isLabelLike(t, HEADER_WORDS));

// Hasta `max` líneas de nombre hacia arriba desde `from` (sin incluirla)
function namesAbove(lines, from, max = 4) {
  const out = [];
  for (let j = from - 1; j >= 0 && out.length < max; j--) {
    if (isHeader(lines[j])) break;
    const c = cleanName(lines[j]);
    if (c) out.unshift(c);
    if (hasWord(lines[j], 'NOMBRE')) break;       // llegamos a la etiqueta
  }
  return out;
}

/* ---------- Principal ---------- */

function parseIne(rawText) {
  const lines = rawText
    .split('\n')
    .map(l => l.toUpperCase().replace(/\t/g, '    ').trimEnd())   // conserva los espacios largos (separan columnas)
    .filter(Boolean);
  const N = lines.map(norm);

  const out = {
    nombre: null, sexo: null, domicilio: null, clave_elector: null, curp: null,
    fecha_nacimiento: null, seccion: null, anio_registro: null, vigencia: null,
    nombre_lineas: null,   // [apellido paterno, apellido materno, nombre(s)…] tal como vienen en la credencial
  };

  // --- CURP y clave de elector
  const curp = findCode(lines, CODES.curp);
  const clave = findCode(lines, CODES.clave, curp.value);
  out.curp = curp.value;
  out.clave_elector = clave.value;

  // --- Fecha de nacimiento (texto → respaldo desde CURP)
  const currentYear = new Date().getFullYear();
  for (const l of N) {
    const m = l.match(DATE_RE);
    if (!m) continue;
    const [d, mo, y] = [+m[1], +m[2], +m[3]];
    if (y <= currentYear && validDate(y, mo, d)) {
      out.fecha_nacimiento = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      break;
    }
  }
  if (!out.fecha_nacimiento && out.curp) {
    const yy = +out.curp.substr(4, 2), mm = +out.curp.substr(6, 2), dd = +out.curp.substr(8, 2);
    const y = /\d/.test(out.curp[16]) || 2000 + yy > currentYear ? 1900 + yy : 2000 + yy;
    if (validDate(y, mm, dd)) out.fecha_nacimiento = `${y}-${out.curp.substr(6, 2)}-${out.curp.substr(8, 2)}`;
  }

  // --- Sexo (etiqueta → respaldo desde CURP / clave)
  const sx = labelValue(lines, /SEXO/, /\b([HM])\b/);
  out.sexo = sx ? sx[1] : (out.curp ? out.curp[10] : (out.clave_elector ? out.clave_elector[14] : null));

  // --- Vigencia
  for (const l of N) {
    const m = l.match(VIG_RE);
    // La vigencia siempre es de 10 años; corrige si el OCR leyó mal el segundo año
    if (m) { out.vigencia = `${m[1]} - ${+m[1] + 10}`; break; }
  }
  if (!out.vigencia) {
    const v = labelValue(lines, /VIGEN\w*/, /(20\d{2})/);
    if (v) out.vigencia = v[1];
  }

  // --- Año de registro (ej. "2008 01")
  const stripDates = s => s.replace(DATE_RE, ' ').replace(VIG_RE, ' ');
  const reg = labelValue(lines, /REGISTR\w*/, REG_RE, stripDates) ||
              labelValue(lines, /REGISTR\w*/, /((?:19|20)\d{2})/, stripDates);
  if (reg) out.anio_registro = reg[2] ? `${reg[1]} ${reg[2]}` : reg[1];

  // --- Sección (4 dígitos)
  const stripAll = s => stripDates(s).replace(REG_RE, ' ');
  const sec = labelValue(lines, /SECC\w*/, /\b([0-9OISBL]{3,4})\b/, stripAll);
  if (sec) {
    const v = coerce(sec[1], 'D'.repeat(sec[1].length));
    if (/^\d{3,4}$/.test(v)) out.seccion = v.padStart(4, '0');
  }

  /* --- Nombre y domicilio -------------------------------------
     Ancla: la línea de la clave de elector (o de la CURP).
     Todo lo que está arriba de ella es: [encabezado] NOMBRE (varias
     líneas) + DOMICILIO (varias líneas).
     1) Si se detecta la etiqueta DOMICILIO se usa como separador.
     2) Si no, se sube desde el ancla: las líneas del domicilio
        tienen números (calle, CP); la primera línea sin números
        arriba de ellas ya es parte del nombre.
     ------------------------------------------------------------- */
  let anchor = clave.index;
  if (anchor < 0) anchor = lines.findIndex(l => /CLAVE|ELECTOR/.test(norm(l)));
  if (anchor < 0 && curp.index >= 0) anchor = curp.index;
  if (anchor < 0) anchor = lines.length;

  const iDom = lines.findIndex((l, i) => i < anchor && hasWord(l, 'DOMICILIO'));

  let nameLines = [], addrLines = [];

  if (iDom >= 0) {
    addrLines = lines.slice(iDom, anchor).map(cleanAddress).filter(Boolean);
    // El nombre puede venir también en la misma línea que la etiqueta DOMICILIO (raro)
    nameLines = namesAbove(lines, iDom);
  } else {
    let j = anchor - 1, seenDigit = false;
    while (j >= 0 && addrLines.length < 4) {
      if (isHeader(lines[j]) || hasWord(lines[j], 'NOMBRE')) break;
      const a = cleanAddress(lines[j]);
      if (!a) { j--; continue; }
      if (/\d/.test(a)) { seenDigit = true; addrLines.unshift(a); j--; continue; }
      if (!seenDigit) { addrLines.unshift(a); j--; continue; }   // municipio, estado
      break;                                                     // ya es el nombre
    }
    if (!seenDigit) { addrLines = []; j = anchor - 1; }          // no parece domicilio
    nameLines = namesAbove(lines, j + 1);
  }

  if (nameLines.length) { out.nombre = nameLines.join(' '); out.nombre_lineas = nameLines.slice(); }
  if (addrLines.length) {
    out.domicilio = addrLines.join(', ')
      .replace(/\bC[DO0Q]M[XK]\b/g, 'CDMX')      // "COMX" → "CDMX"
      .replace(/\.\s*(\d{5})\b/g, ', $1');       // "TEPEPAN. 14610" → "TEPEPAN, 14610"
  }

  return out;
}

// Calidad de un texto: confianza promedio (0-100) que el OCR dio a sus palabras,
// con penalización por fragmentos sueltos ("EDV VARD").
function textQuality(value, words) {
  if (!value) return -1;
  const toks = value.split(/[\s,]+/).filter(Boolean);
  const confs = [];
  for (const t of toks) {
    const w = (words || []).find(w => norm(w.text.toUpperCase()).replace(/[^A-Z0-9Ñ]/g, '') === t.replace(/[^A-Z0-9Ñ]/g, ''));
    if (w) confs.push(w.confidence);
  }
  const avg = confs.length ? confs.reduce((x, y) => x + y, 0) / confs.length : 50;
  const junk = toks.filter(t => /^[A-ZÑ]{1,3}$/.test(t) && !CONNECTORS.has(t) && !/^(SN|NO|INT|EXT|MZ|LT|COL|AV|C|CDMX)$/.test(t)).length;
  return avg - junk * 12;
}

// Junta los resultados de varias lecturas. Cada lectura: { data: parseIne(...), words: [...] }
// Para cada campo conserva el valor encontrado; en nombre/domicilio, el de mejor calidad.
function mergeIne(...reads) {
  const out = {};
  for (const k of Object.keys(reads[0].data)) {
    if (k === 'nombre_lineas') continue;
    const cands = reads.filter(r => r.data[k]);
    if (!cands.length) { out[k] = null; continue; }
    if (k === 'nombre' || k === 'domicilio') {
      cands.sort((a, b) => textQuality(b.data[k], b.words) - textQuality(a.data[k], a.words));
    }
    out[k] = cands[0].data[k];
    if (k === 'nombre') out.nombre_lineas = cands[0].data.nombre_lineas || null;
  }
  return out;
}
const countIne = r => Object.entries(r).filter(([k, v]) => k !== 'nombre_lineas' && v).length;

const api = { INE_PARSER_VERSION, parseIne, mergeIne, countIne, textQuality, CODES };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
else Object.assign(root, api);   // expone solo estas funciones; lo demás queda privado
})(typeof window !== 'undefined' ? window : globalThis);