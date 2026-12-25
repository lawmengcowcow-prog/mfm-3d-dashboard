#!/usr/bin/env node
/**
 * MFM Macau International Airport Real-Time Flight Scraper (v3)
 * Zero-dependency Node.js >= 20 ES Module script.
 *
 * Features:
 * - Dynamic header mapping via tr#flights-datatable-th > td (handles arrivals lacking Gate column)
 * - Depth-aware HTML table/row/cell tokenizer (immune to nested mobile details-table & HTML comments)
 * - Asia/Macau (UTC+8) operational day bucketing (06:00 -> next day 05:59)
 * - Cross-midnight actual timestamp correction (+/- 1 day when delta > 12h)
 * - Rolling Upsert preserving non-empty historical fields (e.g. gate retained after departure)
 * - Sliding window retention (prev_op_date, current_op_date, next_op_date)
 */

import fs from 'node:fs';
import path from 'node:path';

const URLS = {
  DEP: 'https://www.macau-airport.com/zh/flights/real-time/departures',
  ARR: 'https://www.macau-airport.com/zh/flights/real-time/arrivals',
};

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const MACAU_OFFSET_MS = 8 * 3600 * 1000;
const OP_DAY_SHIFT_MS = 6 * 3600 * 1000; // 06:00 Asia/Macau boundary

// Parse CLI arguments (--prev <path> --out <path>)
function parseArgs(argv) {
  const args = { prev: 'today_flights.json', out: 'today_flights.json' };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--prev' && argv[i + 1]) args.prev = argv[++i];
    else if (argv[i] === '--out' && argv[i + 1]) args.out = argv[++i];
  }
  return args;
}

// Format epoch ms to YYYY-MM-DD in Asia/Macau (UTC+8)
function toMacauDateStr(epochMs) {
  const d = new Date(epochMs + MACAU_OFFSET_MS);
  return d.toISOString().slice(0, 10);
}

// Format epoch ms to ISO-8601 with +08:00
function toMacauIso(epochMs) {
  const d = new Date(epochMs + MACAU_OFFSET_MS);
  return d.toISOString().replace('Z', '+08:00').replace(/\.\d{3}\+08:00$/, '+08:00');
}

// Compute operational date (06:00 -> next day 05:59 belongs to same op_date)
function computeOpDate(epochMs) {
  return toMacauDateStr(epochMs - OP_DAY_SHIFT_MS);
}

// Shift YYYY-MM-DD by deltaDays
function addDaysStr(dateStr, deltaDays) {
  const ms = Date.parse(`${dateStr}T00:00:00Z`) + deltaDays * 86400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

// Decode HTML entities and normalize whitespace
function cleanText(htmlFragment) {
  if (!htmlFragment) return '';
  return htmlFragment
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/\s+/g, ' ')
    .trim();
}

// Fetch HTML with exponential backoff retries
async function fetchWithRetry(url, retries = 3) {
  let lastErr = null;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': USER_AGENT,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'zh-TW,zh-HK;q=0.9,zh;q=0.8,en;q=0.7',
          'Cache-Control': 'no-cache',
        },
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText} for ${url}`);
      }
      const text = await res.text();
      if (!text.includes('flights-datatable')) {
        throw new Error(`Response missing #flights-datatable (possible WAF challenge) for ${url}`);
      }
      return text;
    } catch (err) {
      lastErr = err;
      console.warn(`[WARN] Attempt ${attempt}/${retries} failed for ${url}: ${err.message}`);
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 1500 * Math.pow(2, attempt - 1)));
      }
    }
  }
  throw lastErr;
}

// Strip comments, scripts, and styles before structural parsing
function sanitizeHtml(rawHtml) {
  return rawHtml
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style>/gi, '');
}

// Extract balanced <table id="flights-datatable">...</table> block using depth tracking
function extractMainTable(html) {
  const startMatch = /<table\b[^>]*\bid=['"]flights-datatable['"][^>]*>/i.exec(html);
  if (!startMatch) return null;

  const tagRe = /<\/?table\b[^>]*>/gi;
  tagRe.lastIndex = startMatch.index;
  let depth = 0;
  let m;
  while ((m = tagRe.exec(html)) !== null) {
    if (m[0].startsWith('</')) {
      depth--;
      if (depth === 0) {
        return html.slice(startMatch.index, tagRe.lastIndex);
      }
    } else {
      depth++;
    }
  }
  return null;
}

// Extract top-level <tr> blocks inside the main table (ignoring nested details-table rows)
function extractTopLevelRows(tableHtml) {
  const rows = [];
  const tokenRe = /<\/?(?:table|tr)\b[^>]*>/gi;
  let tableDepth = 0;
  let rowStart = -1;
  let rowOpenTag = '';
  let m;

  while ((m = tokenRe.exec(tableHtml)) !== null) {
    const tok = m[0];
    const lower = tok.toLowerCase();
    if (lower.startsWith('<table')) {
      tableDepth++;
    } else if (lower.startsWith('</table')) {
      tableDepth--;
    } else if (tableDepth === 1 && lower.startsWith('<tr')) {
      rowStart = m.index;
      rowOpenTag = tok;
    } else if (tableDepth === 1 && lower.startsWith('</tr') && rowStart !== -1) {
      const inner = tableHtml.slice(rowStart + rowOpenTag.length, m.index);
      rows.push({ openTag: rowOpenTag, innerHtml: inner });
      rowStart = -1;
    }
  }
  return rows;
}

// Extract top-level <td> or <th> cells inside a single top-level row
function extractTopLevelCells(rowInnerHtml) {
  const cells = [];
  const tokenRe = /<\/?(?:table|td|th)\b[^>]*>/gi;
  let tableDepth = 0;
  let cellStart = -1;
  let cellOpenTag = '';
  let m;

  while ((m = tokenRe.exec(rowInnerHtml)) !== null) {
    const tok = m[0];
    const lower = tok.toLowerCase();
    if (lower.startsWith('<table')) {
      tableDepth++;
    } else if (lower.startsWith('</table')) {
      tableDepth--;
    } else if (tableDepth === 0 && (lower.startsWith('<td') || lower.startsWith('<th'))) {
      cellStart = m.index;
      cellOpenTag = tok;
    } else if (tableDepth === 0 && (lower.startsWith('</td') || lower.startsWith('</th')) && cellStart !== -1) {
      const inner = rowInnerHtml.slice(cellStart + cellOpenTag.length, m.index);
      cells.push({ openTag: cellOpenTag, innerHtml: inner });
      cellStart = -1;
    }
  }
  return cells;
}

// Helper to get attribute value from an opening HTML tag
function getAttr(openTag, attrName) {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(['"])(.*?)\\1`, 'i');
  const m = re.exec(openTag);
  return m ? m[2].trim() : '';
}

// Extract weather and official update timestamp from page header
function extractPageMeta(cleanHtml) {
  const updMatch = /更新時間\s*[:：]\s*(\d{2}\/\d{2}\/\d{4}\s+\d{2}:\d{2}:\d{2})/.exec(cleanHtml);
  const officialUpdatedAt = updMatch ? updMatch[1].trim() : '';

  let temp = '';
  let humidity = '';
  let iconClass = '';

  const wIdx = cleanHtml.indexOf('weather-container');
  if (wIdx !== -1) {
    const snippet = cleanHtml.slice(wIdx, wIdx + 900);
    const iconMatch = /class=["']([^"']*pe-is-w-[^"']*)["']/i.exec(snippet);
    if (iconMatch) {
      const cls = iconMatch[1].split(/\s+/).find((c) => c.startsWith('pe-is-w-') && !c.includes('drop-percentage'));
      if (cls) iconClass = cls;
    }
    const tempMatch = /(\d+\s*[~～\-]\s*\d+\s*°C|\d+\s*°C)/i.exec(cleanText(snippet));
    if (tempMatch) temp = tempMatch[1].replace(/\s+/g, '');
    const humMatch = /(\d+\s*[~～\-]\s*\d+\s*%|\d+\s*%)/i.exec(cleanText(snippet));
    if (humMatch) humidity = humMatch[1].replace(/\s+/g, '');
  }

  const conditionMap = [
    ['thunder', '雷陣雨'],
    ['heavy-rain', '大雨'],
    ['rain', '陣雨'],
    ['drizzle', '微雨'],
    ['fog', '薄霧'],
    ['cloudy', '局部多雲'],
    ['overcast', '陰天'],
    ['sun', '晴朗'],
    ['clear', '晴朗'],
    ['moon', '晴夜'],
  ];
  let condition = '多雲局部晴';
  for (const [kw, label] of conditionMap) {
    if (iconClass.toLowerCase().includes(kw)) {
      condition = label;
      break;
    }
  }

  return {
    officialUpdatedAt,
    weather: {
      temp: temp || '20~25°C',
      humidity: humidity || '65~85%',
      icon_class: iconClass || 'pe-is-w-partly-cloudy-1-f',
      condition,
    },
  };
}

// Classify status from remark cell class and text
function classifyStatus(remarkCell, direction, schedTs, flightDate) {
  const cls = getAttr(remarkCell.openTag, 'class').toLowerCase();
  const strippedHtml = remarkCell.innerHtml.replace(/<div\b[^>]*class=['"][^'"]*more-inf[^'"]*['"][\s\S]*$/i, '');
  const rawText = cleanText(strippedHtml);

  const timeMatch = /(\d{2}:\d{2})/.exec(rawText);
  const actualTime = timeMatch ? timeMatch[1] : '';

  let actualTs = null;
  if (actualTime && /^\d{4}-\d{2}-\d{2}$/.test(flightDate)) {
    let candidate = Date.parse(`${flightDate}T${actualTime}:00+08:00`);
    if (!Number.isNaN(candidate) && schedTs) {
      const diff = candidate - schedTs;
      if (diff < -12 * 3600 * 1000) candidate += 86400_000; // e.g. 23:45 delayed to 00:20 (+1d)
      else if (diff > 12 * 3600 * 1000) candidate -= 86400_000; // e.g. 00:15 landed early at 23:55 (-1d)
    }
    if (!Number.isNaN(candidate)) actualTs = candidate;
  }

  let statusType = 'SCHEDULED';
  if (cls.includes('red-flight') || /取消|cancel/i.test(rawText)) {
    statusType = 'CANCELLED';
  } else if (direction === 'DEP' && /已啟航|已起飛|departed|airborne/i.test(rawText)) {
    statusType = 'DEPARTED';
  } else if (direction === 'ARR' && /著陸|landed|arrived/i.test(rawText) && !/預計|estimated/i.test(rawText)) {
    statusType = 'LANDED';
  } else if (/停止登機|最後召集|現正登機|登機|閘口|boarding|final call|gate/i.test(rawText)) {
    statusType = 'BOARDING';
  } else if (/延誤|更改|delayed/i.test(rawText)) {
    statusType = 'DELAYED';
  } else if (/預計|已啟航|estimated/i.test(rawText)) {
    // Note: ARR flight saying "已啟航 預計到達 21:49" means airborne en-route to Macau (not yet landed)
    statusType = actualTs && schedTs && actualTs - schedTs >= 20 * 60 * 1000 ? 'DELAYED' : 'ESTIMATED';
  } else if (actualTs && schedTs && actualTs - schedTs >= 20 * 60 * 1000) {
    statusType = 'DELAYED';
  }

  return {
    status_type: statusType,
    status_raw: rawText || (statusType === 'SCHEDULED' ? '準時' : ''),
    actual_time: actualTime,
    actual_ts: actualTs,
  };
}

// Parse departures or arrivals HTML into normalized flight objects
function parseFlightsPage(rawHtml, direction) {
  const clean = sanitizeHtml(rawHtml);
  const meta = extractPageMeta(clean);
  const mainTable = extractMainTable(clean);
  if (!mainTable) {
    throw new Error(`[${direction}] Main table #flights-datatable not found`);
  }

  const rows = extractTopLevelRows(mainTable);
  const headerRow = rows.find((r) => getAttr(r.openTag, 'id') === 'flights-datatable-th') || rows[0];
  if (!headerRow) {
    throw new Error(`[${direction}] Header row #flights-datatable-th not found`);
  }

  const headerCells = extractTopLevelCells(headerRow.innerHtml).map((c) => cleanText(c.innerHtml));
  const colMap = {
    sched: headerCells.findIndex((h) => h.includes('時間')),
    airline: headerCells.findIndex((h) => h.includes('航空')),
    city: headerCells.findIndex((h) => h.includes('目的地') || h.includes('出發地')),
    flightNo: headerCells.findIndex((h) => h.includes('航班')),
    gate: headerCells.findIndex((h) => h.includes('登機口') || h.includes('閘口')),
    remark: headerCells.findIndex((h) => h.includes('備註') || h.includes('狀態')),
  };

  if (colMap.sched === -1 || colMap.flightNo === -1 || colMap.remark === -1 || colMap.city === -1) {
    throw new Error(
      `[${direction}] Critical header columns missing. Parsed headers: ${JSON.stringify(headerCells)}`
    );
  }

  const flights = [];
  for (const row of rows) {
    const rowClass = getAttr(row.openTag, 'class');
    const flightDate = getAttr(row.openTag, 'data-flight-date');
    if (!rowClass.split(/\s+/).includes('detail') || !flightDate) continue;

    const cells = extractTopLevelCells(row.innerHtml);
    if (cells.length <= Math.max(colMap.sched, colMap.flightNo, colMap.remark)) continue;

    const schedTime = cleanText(cells[colMap.sched]?.innerHtml);
    const flightNo = (cleanText(cells[colMap.flightNo]?.innerHtml) || getAttr(row.openTag, 'id')).toUpperCase();
    if (!schedTime || !/^\d{2}:\d{2}$/.test(schedTime) || !flightNo) continue;

    const schedTs = Date.parse(`${flightDate}T${schedTime}:00+08:00`);
    if (Number.isNaN(schedTs)) continue;

    const opDate = computeOpDate(schedTs);

    // Airline code & name
    const airlineHtml = colMap.airline !== -1 ? cells[colMap.airline]?.innerHtml || '' : '';
    const imgCodeMatch = /Airlines\/([A-Za-z0-9]{2,3})\./i.exec(airlineHtml);
    const spanNameMatch = /<span\b[^>]*>([\s\S]*?)<\/span>/i.exec(airlineHtml);
    const fallbackCode = (/^([A-Z0-9]{2})\d+/i.exec(flightNo) || ['', flightNo.slice(0, 2)])[1].toUpperCase();
    const airlineCode = (imgCodeMatch ? imgCodeMatch[1] : fallbackCode).toUpperCase();
    const airlineName = spanNameMatch ? cleanText(spanNameMatch[1]) : airlineCode;

    const city = cleanText(cells[colMap.city]?.innerHtml);
    let gate = colMap.gate !== -1 ? cleanText(cells[colMap.gate]?.innerHtml) : '';
    if (gate === '-' || gate === '--') gate = '';

    const statusInfo = classifyStatus(cells[colMap.remark], direction, schedTs, flightDate);
    const eventTs = statusInfo.actual_ts || schedTs;

    flights.push({
      key: `${flightDate}_${flightNo}_${direction}`,
      op_date: opDate,
      flight_date: flightDate,
      flight_no: flightNo,
      direction,
      airline_code: airlineCode,
      airline_name: airlineName,
      city,
      gate,
      sched_time: schedTime,
      actual_time: statusInfo.actual_time,
      sched_ts: schedTs,
      actual_ts: statusInfo.actual_ts,
      event_ts: eventTs,
      status_type: statusInfo.status_type,
      status_raw: statusInfo.status_raw,
    });
  }

  return { meta, headers: headerCells, flights };
}

// Rolling Upsert merging existing JSON records with newly scraped records
function mergeFlights(prevFlights, freshFlights, allowedOpDates) {
  const map = new Map();

  for (const oldF of prevFlights) {
    if (!oldF || !oldF.key) continue;
    // Migrate or recompute op_date if needed
    const opDate = oldF.op_date || (oldF.sched_ts ? computeOpDate(oldF.sched_ts) : oldF.flight_date);
    if (!allowedOpDates.has(opDate)) continue;
    map.set(oldF.key, { ...oldF, op_date: opDate });
  }

  let upsertedCount = 0;
  let insertedCount = 0;

  for (const cur of freshFlights) {
    if (!allowedOpDates.has(cur.op_date)) continue;
    const prev = map.get(cur.key);
    if (prev) {
      map.set(cur.key, {
        ...prev,
        ...cur,
        // Preserve previously assigned gate or actual_time if live page blanks them out post-flight
        gate: cur.gate || prev.gate || '',
        actual_time: cur.actual_time || prev.actual_time || '',
        actual_ts: cur.actual_ts || prev.actual_ts || null,
        event_ts: cur.actual_ts || prev.actual_ts || cur.sched_ts,
        airline_name: cur.airline_name || prev.airline_name,
      });
      upsertedCount++;
    } else {
      map.set(cur.key, cur);
      insertedCount++;
    }
  }

  const merged = Array.from(map.values()).sort((a, b) => a.event_ts - b.event_ts || a.flight_no.localeCompare(b.flight_no));
  return { merged, insertedCount, upsertedCount };
}

async function main() {
  const args = parseArgs(process.argv);
  const nowTs = Date.now();
  const currentOpDate = computeOpDate(nowTs);
  const prevOpDate = addDaysStr(currentOpDate, -1);
  const nextOpDate = addDaysStr(currentOpDate, 1);
  const allowedOpDates = new Set([prevOpDate, currentOpDate, nextOpDate]);

  console.log(`[MFM Scraper] Current Macau time: ${toMacauIso(nowTs)} | Active op_date: ${currentOpDate}`);

  // Fetch Departures and Arrivals concurrently
  const [depHtml, arrHtml] = await Promise.all([fetchWithRetry(URLS.DEP), fetchWithRetry(URLS.ARR)]);
  const depParsed = parseFlightsPage(depHtml, 'DEP');
  const arrParsed = parseFlightsPage(arrHtml, 'ARR');

  console.log(
    `[MFM Scraper] Scraped live HTML -> DEP: ${depParsed.flights.length} rows (headers: ${depParsed.headers.join('|')}), ARR: ${arrParsed.flights.length} rows (headers: ${arrParsed.headers.join('|')})`
  );

  if (depParsed.flights.length === 0 && arrParsed.flights.length === 0) {
    throw new Error('Both departures and arrivals returned 0 flights; aborting to protect existing dataset.');
  }

  // Load previous dataset if available
  let prevFlights = [];
  if (args.prev && fs.existsSync(args.prev)) {
    try {
      const rawPrev = JSON.parse(fs.readFileSync(args.prev, 'utf8'));
      if (Array.isArray(rawPrev.flights)) {
        prevFlights = rawPrev.flights;
        console.log(`[MFM Scraper] Loaded ${prevFlights.length} existing records from ${args.prev}`);
      }
    } catch (err) {
      console.warn(`[WARN] Could not parse previous JSON (${args.prev}): ${err.message}. Starting fresh.`);
    }
  }

  const freshAll = [...depParsed.flights, ...arrParsed.flights];
  const { merged, insertedCount, upsertedCount } = mergeFlights(prevFlights, freshAll, allowedOpDates);

  // Compute bucket counts per op_date
  const byOpDate = {};
  for (const f of merged) {
    if (!byOpDate[f.op_date]) byOpDate[f.op_date] = { total: 0, dep: 0, arr: 0, cancelled: 0 };
    byOpDate[f.op_date].total++;
    if (f.direction === 'DEP') byOpDate[f.op_date].dep++;
    else byOpDate[f.op_date].arr++;
    if (f.status_type === 'CANCELLED') byOpDate[f.op_date].cancelled++;
  }

  const payload = {
    schema_version: '3.0',
    airport: 'MFM',
    timezone: 'Asia/Macau',
    generated_at: toMacauIso(nowTs),
    generated_ts: nowTs,
    official_updated_at: depParsed.meta.officialUpdatedAt || arrParsed.meta.officialUpdatedAt || '',
    current_op_date: currentOpDate,
    weather: depParsed.meta.weather.temp ? depParsed.meta.weather : arrParsed.meta.weather,
    stats: {
      total_records: merged.length,
      inserted: insertedCount,
      updated: upsertedCount,
      by_op_date: byOpDate,
    },
    flights: merged,
  };

  const outPath = path.resolve(args.out);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(payload, null, 2), 'utf8');

  console.log(
    `[MFM Scraper] Wrote ${merged.length} flights (+${insertedCount} new, ~${upsertedCount} updated) to ${outPath}`
  );
  console.log(`[MFM Scraper] Buckets:`, JSON.stringify(byOpDate));
}

main().catch((err) => {
  console.error(`[FATAL] MFM Scraper failed:`, err);
  process.exit(1);
});
