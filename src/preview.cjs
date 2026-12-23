'use strict';
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

let XLSX = null;
try { XLSX = require('xlsx'); } catch {}

let mammoth = null;
try { mammoth = require('mammoth'); } catch {}

let nativeImage = null;
try { ({ nativeImage } = require('electron')); } catch {}

// Local offline preview & cover extractor (Windows & macOS)
// - PDF: handled by bundled Mozilla PDF.js (with CJK cmaps) in renderer
// - Word (.docx): Mammoth HTML + embedded images + ZIP cover/text
// - Legacy Word (.doc): OLE2 UTF-16LE/ASCII text extraction
// - Excel (.xlsx / .xls / .csv): SheetJS multi-sheet grids & miniature table covers
// - PowerPoint (.pptx): embedded slide thumbnail + slide images & per-slide text deck
// - Audio (.mp3): ID3v2 APIC album cover art
// - Plain text / Markdown / Code & Folders

const TEXT_PREVIEW_EXTS = new Set([
  '.txt', '.md', '.markdown', '.json', '.js', '.ts', '.cjs', '.mjs', '.jsx', '.tsx',
  '.html', '.htm', '.css', '.scss', '.less', '.xml', '.svg', '.yml', '.yaml', '.toml',
  '.ini', '.cfg', '.conf', '.env', '.log', '.tsv', '.sql', '.sh', '.bat',
  '.ps1', '.py', '.rb', '.go', '.rs', '.java', '.c', '.cpp', '.h', '.hpp', '.cs', '.php', '.vue',
]);

const SHEET_EXTS = new Set(['.xlsx', '.xls', '.csv', '.ods']);
const IMAGE_MEDIA_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg']);

const MIME_MAP = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.wma': 'audio/x-ms-wma',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.pdf': 'application/pdf',
  '.ai': 'application/pdf',
};

function getMimeType(filePath) {
  const ext = path.extname(filePath || '').toLowerCase();
  return MIME_MAP[ext] || 'application/octet-stream';
}

// Scoped ZIP reader: keeps fd open while fn(zip) runs, always closes fd in finally!
function withZipEntries(filePath, fn, maxFileSize = 120 * 1024 * 1024) {
  const st = fs.statSync(filePath);
  if (!st.isFile() || st.size < 22 || st.size > maxFileSize) return null;

  const fd = fs.openSync(filePath, 'r');
  try {
    const tailLen = Math.min(st.size, 65557);
    const tail = Buffer.alloc(tailLen);
    fs.readSync(fd, tail, 0, tailLen, st.size - tailLen);

    let eocdPos = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50) {
        eocdPos = i;
        break;
      }
    }
    if (eocdPos < 0) return null;

    const cdSize = tail.readUInt32LE(eocdPos + 12);
    const cdOffset = tail.readUInt32LE(eocdPos + 16);
    if (cdOffset + cdSize > st.size || cdSize > 16 * 1024 * 1024) return null;

    const cdBuf = Buffer.alloc(cdSize);
    fs.readSync(fd, cdBuf, 0, cdSize, cdOffset);

    const entries = new Map();
    let off = 0;
    while (off + 46 <= cdSize) {
      if (cdBuf.readUInt32LE(off) !== 0x02014b50) break;
      const compMethod = cdBuf.readUInt16LE(off + 10);
      const compSize = cdBuf.readUInt32LE(off + 20);
      const uncompSize = cdBuf.readUInt32LE(off + 24);
      const nameLen = cdBuf.readUInt16LE(off + 28);
      const extraLen = cdBuf.readUInt16LE(off + 30);
      const commentLen = cdBuf.readUInt16LE(off + 32);
      const localHeaderOff = cdBuf.readUInt32LE(off + 42);
      const name = cdBuf.toString('utf8', off + 46, off + 46 + nameLen);
      entries.set(name, { name, compMethod, compSize, uncompSize, localHeaderOff });
      off += 46 + nameLen + extraLen + commentLen;
    }

    const readEntry = (name, maxOutBytes = 2 * 1024 * 1024) => {
      const info = entries.get(name);
      if (!info || info.compSize > maxOutBytes * 2 || info.uncompSize > maxOutBytes * 4) return null;
      const lfh = Buffer.alloc(30);
      fs.readSync(fd, lfh, 0, 30, info.localHeaderOff);
      if (lfh.readUInt32LE(0) !== 0x04034b50) return null;
      const lNameLen = lfh.readUInt16LE(26);
      const lExtraLen = lfh.readUInt16LE(28);
      const dataStart = info.localHeaderOff + 30 + lNameLen + lExtraLen;
      const raw = Buffer.alloc(info.compSize);
      fs.readSync(fd, raw, 0, info.compSize, dataStart);
      if (info.compMethod === 0) return raw;
      if (info.compMethod === 8) return zlib.inflateRawSync(raw);
      return null;
    };

    return fn({ entries, readEntry });
  } catch {
    return null;
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

function decodeXmlEntities(s) {
  return String(s || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function readZipImageAsDataUrl(zip, entryName, maxBytes = 6 * 1024 * 1024, optimizeMaxWidth = 0) {
  if (!entryName || !zip.entries.has(entryName)) return null;
  const ext = path.extname(entryName).toLowerCase();
  if (!IMAGE_MEDIA_EXTS.has(ext)) return null;
  const buf = zip.readEntry(entryName, maxBytes);
  if (!buf || buf.length < 32) return null;
  if (ext === '.svg') {
    if (buf.length > 512 * 1024) return null;
    return `data:image/svg+xml;base64,${buf.toString('base64')}`;
  }
  let outBuf = buf;
  let mime = ext === '.png' ? 'image/png' : (ext === '.webp' ? 'image/webp' : (ext === '.gif' ? 'image/gif' : 'image/jpeg'));
  // Compress/resize large PNG/JPEG slide images via Electron nativeImage so big decks load instantaneously
  if (optimizeMaxWidth > 0 && nativeImage && ext !== '.gif' && buf.length > 140 * 1024) {
    try {
      const ni = nativeImage.createFromBuffer(buf);
      if (ni && !ni.isEmpty()) {
        const sz = ni.getSize();
        const resized = sz.width > optimizeMaxWidth ? ni.resize({ width: optimizeMaxWidth, quality: 'good' }) : ni;
        if (ext === '.jpg' || ext === '.jpeg' || buf.length > 420 * 1024) {
          const jpg = resized.toJPEG(82);
          if (jpg && jpg.length > 0 && jpg.length < buf.length) {
            outBuf = jpg;
            mime = 'image/jpeg';
          }
        } else {
          const png = resized.toPNG();
          if (png && png.length > 0 && png.length < buf.length) {
            outBuf = png;
            mime = 'image/png';
          }
        }
      }
    } catch {}
  }
  return `data:${mime};base64,${outBuf.toString('base64')}`;
}

function extractEmbeddedZipThumbnail(zip) {
  for (const cand of ['docProps/thumbnail.jpeg', 'docProps/thumbnail.jpg', 'docProps/thumbnail.png']) {
    const url = readZipImageAsDataUrl(zip, cand, 2 * 1024 * 1024);
    if (url) return url;
  }
  return null;
}

function extractDocxCardPreview(filePath) {
  return withZipEntries(filePath, zip => {
    const coverDataUrl = extractEmbeddedZipThumbnail(zip);
    let title = '';
    let snippet = '';
    if (zip.entries.has('word/document.xml')) {
      const buf = zip.readEntry('word/document.xml', 1024 * 1024);
      if (buf) {
        const xml = buf.toString('utf8');
        const paras = xml.split(/<\/w:p>/g);
        const lines = [];
        let total = 0;
        for (const p of paras) {
          const matches = p.match(/<w:t[^>]*>([\s\S]*?)<\/w:t>/g);
          if (!matches) continue;
          const line = matches.map(m => decodeXmlEntities(m.replace(/<[^>]+>/g, ''))).join('').trim();
          if (line) {
            lines.push(line);
            total += line.length;
            if (total >= 550 || lines.length >= 14) break;
          }
        }
        if (lines.length) {
          title = lines[0].slice(0, 60);
          snippet = lines.join('\n').slice(0, 520);
        }
      }
    }
    if (!coverDataUrl && !snippet) {
      // Fallback: first image inside word/media/* (e.g. image-only Word docs)
      const mediaImg = [...zip.entries.keys()].find(k => /^word\/media\/.+\.(png|jpe?g|webp|gif)$/i.test(k));
      if (mediaImg) {
        const imgUrl = readZipImageAsDataUrl(zip, mediaImg, 2 * 1024 * 1024);
        if (imgUrl) return { kind: 'doc-cover', docType: 'word', ext: 'DOCX', coverDataUrl: imgUrl, title: '', snippet: '' };
      }
    }
    return { kind: 'doc-cover', docType: 'word', ext: 'DOCX', coverDataUrl, title, snippet };
  });
}

function parseRelsMap(xmlStr, baseDir) {
  const map = {};
  if (!xmlStr) return map;
  for (const m of xmlStr.matchAll(/<Relationship\b[^>]*>/g)) {
    const tag = m[0];
    const id = /\bId="([^"]+)"/.exec(tag)?.[1];
    const target = /\bTarget="([^"]+)"/.exec(tag)?.[1];
    const targetMode = /\bTargetMode="([^"]+)"/.exec(tag)?.[1];
    if (!id || !target || targetMode === 'External') continue;
    const clean = target.startsWith('/') ? target.slice(1) : path.posix.normalize(path.posix.join(baseDir, target));
    map[id] = clean;
  }
  return map;
}

function getOrderedPptxSlides(zip) {
  const presBuf = zip.readEntry('ppt/presentation.xml', 1024 * 1024);
  const prelsBuf = zip.readEntry('ppt/_rels/presentation.xml.rels', 512 * 1024);
  let slideWidth = 12192000;
  let slideHeight = 6858000;
  const ordered = [];

  if (presBuf) {
    const presXml = presBuf.toString('utf8');
    const szMatch = /<p:sldSz\b[^>]*\bcx="(\d+)"[^>]*\bcy="(\d+)"/.exec(presXml)
      || /<p:sldSz\b[^>]*\bcy="(\d+)"[^>]*\bcx="(\d+)"/.exec(presXml);
    if (szMatch) {
      const cxM = /\bcx="(\d+)"/.exec(szMatch[0]);
      const cyM = /\bcy="(\d+)"/.exec(szMatch[0]);
      if (cxM && cyM) {
        slideWidth = Math.max(1, parseInt(cxM[1], 10));
        slideHeight = Math.max(1, parseInt(cyM[1], 10));
      }
    }
    if (prelsBuf) {
      const relMap = parseRelsMap(prelsBuf.toString('utf8'), 'ppt');
      for (const m of presXml.matchAll(/<p:sldId\b[^>]*\br:id="([^"]+)"/g)) {
        const target = relMap[m[1]];
        if (target && zip.entries.has(target)) ordered.push(target);
      }
    }
  }

  if (!ordered.length) {
    const fallback = [...zip.entries.keys()]
      .filter(k => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
      .sort((a, b) => {
        const na = parseInt(a.match(/(\d+)/)?.[1] || '0', 10);
        const nb = parseInt(b.match(/(\d+)/)?.[1] || '0', 10);
        return na - nb;
      });
    ordered.push(...fallback);
  }
  return { slideNames: ordered, slideWidth, slideHeight };
}

function parseSlideVisualElements(slideXml, relMap, slideW, slideH, loadMediaKey) {
  const elements = [];
  const allLines = [];
  let title = '';
  let bgColor = null;
  let bgMediaKey = null;

  // Slide background (<p:bg>)
  const bgMatch = /<p:bg\b[\s\S]*?<\/p:bg>/.exec(slideXml);
  if (bgMatch) {
    const bgBlock = bgMatch[0];
    const bgBlip = /\br:embed="([^"]+)"/.exec(bgBlock)?.[1];
    if (bgBlip && relMap[bgBlip]) {
      bgMediaKey = loadMediaKey(relMap[bgBlip], 960);
    }
    const bgHex = /<a:srgbClr\b[^>]*\bval="([0-9A-Fa-f]{6})"/.exec(bgBlock)?.[1];
    if (bgHex) bgColor = '#' + bgHex;
  }

  const parseXfrm = block => {
    const xfrm = /<a:xfrm\b[\s\S]*?<\/a:xfrm>/.exec(block)?.[0];
    if (!xfrm) return null;
    const offM = /<a:off\b[^>]*\bx="(-?\d+)"[^>]*\by="(-?\d+)"/.exec(xfrm);
    const extM = /<a:ext\b[^>]*\bcx="(\d+)"[^>]*\bcy="(\d+)"/.exec(xfrm);
    if (!offM || !extM) return null;
    const x = parseInt(offM[1], 10);
    const y = parseInt(offM[2], 10);
    const cx = parseInt(extM[1], 10);
    const cy = parseInt(extM[2], 10);
    if (cx <= 0 || cy <= 0) return null;
    return {
      x: Math.round((x / slideW) * 10000) / 100,
      y: Math.round((y / slideH) * 10000) / 100,
      w: Math.round((cx / slideW) * 10000) / 100,
      h: Math.round((cy / slideH) * 10000) / 100,
    };
  };

  // Walk <p:pic> and <p:sp> in exact z-order inside <p:spTree>
  const tokenRe = /<p:(pic|sp)\b[\s\S]*?<\/p:\1>/g;
  let m;
  while ((m = tokenRe.exec(slideXml)) !== null) {
    const kind = m[1];
    const block = m[0];
    const box = parseXfrm(block);

    if (kind === 'pic') {
      const rId = /\br:embed="([^"]+)"/.exec(block)?.[1];
      if (!rId || !relMap[rId]) continue;
      const mediaKey = loadMediaKey(relMap[rId], 960);
      if (!mediaKey) continue;
      elements.push({
        type: 'img',
        mediaKey,
        x: box ? box.x : 0,
        y: box ? box.y : 0,
        w: box ? box.w : 100,
        h: box ? box.h : 100,
      });
      continue;
    }

    // Shape (<p:sp>): extract optional fill + formatted paragraphs
    const spPr = /<p:spPr\b[\s\S]*?<\/p:spPr>/.exec(block)?.[0] || '';
    const fillHex = /<a:solidFill>\s*<a:srgbClr\b[^>]*\bval="([0-9A-Fa-f]{6})"/.exec(spPr)?.[1] || null;
    const isTitlePh = /<p:ph\b[^>]*type="(?:title|ctrTitle)"/i.test(block);

    const txBody = /<p:txBody\b[\s\S]*?<\/p:txBody>/.exec(block)?.[0] || '';
    const paras = txBody ? txBody.split(/<\/a:p>/g) : [];
    const shapeLines = [];
    let bestFontPt = 0;
    let textColor = null;
    let isBold = false;
    let align = 'left';

    for (const p of paras) {
      const aM = /<a:pPr\b[^>]*\balgn="(ctr|r|l|just)"/.exec(p);
      if (aM && align === 'left') {
        align = aM[1] === 'ctr' ? 'center' : (aM[1] === 'r' ? 'right' : 'left');
      }
      const runMatches = p.match(/<a:t[^>]*>([\s\S]*?)<\/a:t>/g);
      if (!runMatches) continue;
      const line = runMatches.map(t => decodeXmlEntities(t.replace(/<[^>]+>/g, ''))).join('').trim();
      if (!line) continue;
      shapeLines.push(line);
      allLines.push(line);
      const szM = /<a:rPr\b[^>]*\bsz="(\d+)"/.exec(p) || /<a:defRPr\b[^>]*\bsz="(\d+)"/.exec(p);
      if (szM) bestFontPt = Math.max(bestFontPt, parseInt(szM[1], 10) / 100);
      if (!isBold && /<a:rPr\b[^>]*\bb="1"/.test(p)) isBold = true;
      if (!textColor) {
        const cM = /<a:rPr\b[\s\S]*?<a:solidFill>\s*<a:srgbClr\b[^>]*\bval="([0-9A-Fa-f]{6})"/.exec(p);
        if (cM) textColor = '#' + cM[1];
      }
    }

    if (isTitlePh && shapeLines.length && !title) {
      title = shapeLines[0];
    }

    if (box && (shapeLines.length || fillHex)) {
      elements.push({
        type: 'text',
        x: box.x,
        y: box.y,
        w: box.w,
        h: box.h,
        fill: fillHex ? '#' + fillHex : null,
        color: textColor,
        fontPt: bestFontPt || (isTitlePh ? 26 : 15),
        bold: isBold || isTitlePh,
        align,
        lines: shapeLines,
      });
    }
  }

  if (!title && allLines.length) {
    title = allLines.find(l => l.length >= 2 && !/^\d{1,3}$/.test(l)) || allLines[0];
  }
  return { title, lines: allLines, bgColor, bgMediaKey, elements };
}

function extractPptxPreview(filePath, fullMode = false) {
  return withZipEntries(filePath, zip => {
    const embeddedThumb = extractEmbeddedZipThumbnail(zip);
    const { slideNames, slideWidth, slideHeight } = getOrderedPptxSlides(zip);

    if (!fullMode) {
      let slideTitle = '';
      let snippet = '';
      let coverDataUrl = embeddedThumb;
      if (slideNames.length) {
        const firstPath = slideNames[0];
        const firstBase = path.posix.basename(firstPath);
        const buf = zip.readEntry(firstPath, 1024 * 1024);
        if (buf) {
          const xml = buf.toString('utf8');
          const paras = xml.split(/<\/a:p>/g);
          const lines = [];
          for (const p of paras) {
            const matches = p.match(/<a:t[^>]*>([\s\S]*?)<\/a:t>/g);
            if (!matches) continue;
            const line = matches.map(m => decodeXmlEntities(m.replace(/<[^>]+>/g, ''))).join('').trim();
            if (line) lines.push(line);
            if (lines.length >= 8) break;
          }
          slideTitle = (lines[0] || '').slice(0, 64);
          snippet = lines.join('\n').slice(0, 320);
        }
        if (!coverDataUrl) {
          const relsBuf = zip.readEntry(`ppt/slides/_rels/${firstBase}.rels`, 256 * 1024);
          const relMap = parseRelsMap(relsBuf?.toString('utf8') || '', 'ppt/slides');
          for (const target of Object.values(relMap)) {
            const u = readZipImageAsDataUrl(zip, target, 4 * 1024 * 1024, 480);
            if (u) { coverDataUrl = u; break; }
          }
        }
      }
      return {
        kind: 'slide-cover',
        docType: 'ppt',
        ext: 'PPTX',
        coverDataUrl,
        title: slideTitle,
        snippet,
        slideCount: slideNames.length,
      };
    }

    // Full Quick Look mode: deduplicated mediaMap + exact 16:9 / 4:3 visual slide geometry!
    const mediaMap = {};
    let totalMediaBytes = 0;
    const MAX_TOTAL_MEDIA_BYTES = 16 * 1024 * 1024;
    const loadMediaKey = (entryPath, maxW = 960) => {
      if (!entryPath) return null;
      if (mediaMap[entryPath]) return entryPath;
      if (totalMediaBytes >= MAX_TOTAL_MEDIA_BYTES) return null;
      const dataUrl = readZipImageAsDataUrl(zip, entryPath, 8 * 1024 * 1024, maxW);
      if (!dataUrl) return null;
      totalMediaBytes += dataUrl.length;
      mediaMap[entryPath] = dataUrl;
      return entryPath;
    };

    const slides = [];
    const limit = Math.min(slideNames.length, 60);
    for (let i = 0; i < limit; i++) {
      const sPath = slideNames[i];
      const base = path.posix.basename(sPath);
      const buf = zip.readEntry(sPath, 2 * 1024 * 1024);
      const relsBuf = zip.readEntry(`ppt/slides/_rels/${base}.rels`, 512 * 1024);
      const relMap = parseRelsMap(relsBuf?.toString('utf8') || '', 'ppt/slides');
      const xml = buf ? buf.toString('utf8') : '';
      const parsed = parseSlideVisualElements(xml, relMap, slideWidth, slideHeight, loadMediaKey);
      slides.push({
        index: i + 1,
        title: parsed.title || `第 ${i + 1} 页`,
        lines: parsed.lines,
        bgColor: parsed.bgColor,
        bgMediaKey: parsed.bgMediaKey,
        elements: parsed.elements,
      });
    }

    return {
      ok: true,
      kind: 'pptx',
      ext: 'PPTX',
      coverDataUrl: embeddedThumb,
      slideWidth,
      slideHeight,
      totalSlides: slideNames.length,
      mediaMap,
      slides,
    };
  });
}

function extractSheetPreview(filePath, fullMode = false) {
  if (!XLSX) return null;
  try {
    const ext = path.extname(filePath).toLowerCase();
    const maxRows = fullMode ? 240 : 9;
    const maxCols = fullMode ? 22 : 6;
    const wb = XLSX.readFile(filePath, {
      sheetRows: maxRows,
      cellDates: true,
      cellNF: false,
      cellStyles: false,
    });
    const sheetNames = Array.isArray(wb.SheetNames) ? wb.SheetNames : [];
    if (!sheetNames.length) return null;

    const formatCell = v => {
      if (v === null || v === undefined) return '';
      if (v instanceof Date && !Number.isNaN(v.getTime())) {
        return v.toISOString().slice(0, 10);
      }
      return String(v).replace(/\s+/g, ' ').trim();
    };

    const parseSheetRows = name => {
      const ws = wb.Sheets[name];
      if (!ws) return [];
      const aoa = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', blankrows: false });
      const rows = [];
      for (const r of aoa) {
        if (!Array.isArray(r)) continue;
        const cells = r.slice(0, maxCols).map(formatCell);
        if (cells.some(c => c !== '')) rows.push(cells);
        if (rows.length >= maxRows) break;
      }
      // Normalize column width across rows
      const colCount = Math.min(maxCols, Math.max(1, ...rows.map(r => r.length)));
      return rows.map(r => {
        const out = r.slice(0, colCount);
        while (out.length < colCount) out.push('');
        return out;
      });
    };

    if (!fullMode) {
      const firstSheet = sheetNames[0];
      const rows = parseSheetRows(firstSheet);
      return {
        kind: 'sheet-cover',
        docType: 'sheet',
        ext: ext.slice(1).toUpperCase(),
        sheetName: firstSheet,
        sheetCount: sheetNames.length,
        rows,
      };
    }

    const sheets = sheetNames.slice(0, 12).map(name => ({
      name,
      rows: parseSheetRows(name),
    }));
    return {
      ok: true,
      kind: 'sheet',
      ext: ext.slice(1).toUpperCase(),
      sheets,
    };
  } catch {
    return null;
  }
}

// Legacy binary Word (.doc) best-effort readable text extractor (UTF-16LE CJK/Latin runs)
function extractLegacyDocText(filePath, maxChars = 600) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size === 0 || st.size > 20 * 1024 * 1024) return '';
    const buf = fs.readFileSync(filePath);
    const chunks = [];
    let cur = '';
    const flush = () => {
      const cleaned = cur.replace(/\s+/g, ' ').trim();
      // Keep meaningful lines (Chinese chars or multi-word Latin text, filter OLE metadata noise)
      if (cleaned.length >= 4 && (/[\u4e00-\u9fff]/.test(cleaned) || /[a-zA-Z]{4,}\s+[a-zA-Z]{2,}/.test(cleaned))) {
        if (!/^(Root Entry|WordDocument|CompObj|SummaryInformation|Microsoft|Normal\.dot|Times New Roman|Calibri|SimSun|宋体|黑体)/i.test(cleaned)) {
          chunks.push(cleaned);
        }
      }
      cur = '';
    };
    for (let i = 0; i + 1 < buf.length; i += 2) {
      const code = buf.readUInt16LE(i);
      const isReadable =
        (code >= 0x4e00 && code <= 0x9fff) ||
        (code >= 0x3000 && code <= 0x303f) ||
        (code >= 0xff00 && code <= 0xffef) ||
        (code >= 0x0020 && code <= 0x007e);
      if (isReadable) {
        cur += String.fromCharCode(code);
      } else {
        if (cur.length >= 4) flush();
        else cur = '';
      }
      if (chunks.join('\n').length >= maxChars) break;
    }
    flush();
    // Deduplicate consecutive identical runs
    const dedup = [];
    for (const c of chunks) {
      if (dedup[dedup.length - 1] !== c) dedup.push(c);
    }
    return dedup.join('\n').slice(0, maxChars);
  } catch {
    return '';
  }
}

function sanitizeDocHtml(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<iframe[\s\S]*?<\/iframe>/gi, '')
    .replace(/<object[\s\S]*?<\/object>/gi, '')
    .replace(/<embed[\s\S]*?>/gi, '')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/javascript:/gi, '');
}

// Extract embedded album art (ID3v2 APIC frame) from MP3
function extractMp3Cover(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const header = Buffer.alloc(10);
      if (fs.readSync(fd, header, 0, 10, 0) < 10) return null;
      if (header.toString('ascii', 0, 3) !== 'ID3') return null;

      const ver = header[3];
      if (ver !== 3 && ver !== 4) return null;
      const tagSize =
        ((header[6] & 0x7f) << 21) |
        ((header[7] & 0x7f) << 14) |
        ((header[8] & 0x7f) << 7) |
        (header[9] & 0x7f);
      const readLen = Math.min(tagSize, 2 * 1024 * 1024);
      if (readLen <= 10) return null;

      const buf = Buffer.alloc(readLen);
      fs.readSync(fd, buf, 0, readLen, 10);

      let pos = 0;
      while (pos + 10 < readLen) {
        const frameId = buf.toString('ascii', pos, pos + 4);
        if (!/^[A-Z0-9]{4}$/.test(frameId)) break;
        const frameSize = ver === 4
          ? ((buf[pos + 4] & 0x7f) << 21) | ((buf[pos + 5] & 0x7f) << 14) | ((buf[pos + 6] & 0x7f) << 7) | (buf[pos + 7] & 0x7f)
          : buf.readUInt32BE(pos + 4);
        if (frameSize <= 0 || pos + 10 + frameSize > readLen) break;

        if (frameId === 'APIC') {
          const start = pos + 10;
          const end = start + frameSize;
          const encoding = buf[start];
          let cursor = start + 1;
          const mimeEnd = buf.indexOf(0, cursor);
          if (mimeEnd < 0 || mimeEnd >= end) break;
          let mime = buf.toString('ascii', cursor, mimeEnd).trim() || 'image/jpeg';
          if (mime === 'image/jpg' || mime === 'jpg') mime = 'image/jpeg';
          if (mime === 'png') mime = 'image/png';
          cursor = mimeEnd + 1;
          cursor += 1;

          if (encoding === 1 || encoding === 2) {
            while (cursor + 1 < end) {
              if (buf[cursor] === 0 && buf[cursor + 1] === 0) {
                cursor += 2;
                break;
              }
              cursor += 2;
            }
          } else {
            const descEnd = buf.indexOf(0, cursor);
            if (descEnd < 0 || descEnd >= end) break;
            cursor = descEnd + 1;
          }

          if (cursor < end && end - cursor > 128) {
            const imgBuf = buf.subarray(cursor, end);
            return `data:${mime};base64,${imgBuf.toString('base64')}`;
          }
          break;
        }
        pos += 10 + frameSize;
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {}
  return null;
}

function readTextSnippet(filePath, maxBytes = 1400) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size === 0) return '';
    const len = Math.min(st.size, maxBytes);
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(len);
    try {
      fs.readSync(fd, buf, 0, len, 0);
    } finally {
      fs.closeSync(fd);
    }
    if (buf.includes(0)) return '';
    return buf.toString('utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  } catch {
    return '';
  }
}

function readFolderPreview(dirPath, maxItems = 20) {
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true })
      .filter(d => !d.name.startsWith('.') && d.name.toLowerCase() !== 'thumbs.db' && d.name.toLowerCase() !== 'desktop.ini');
    const total = entries.length;
    const sample = entries.slice(0, maxItems).map(d => {
      let size = 0;
      if (!d.isDirectory()) {
        try { size = fs.statSync(path.join(dirPath, d.name)).size; } catch {}
      }
      return { name: d.name, isDirectory: d.isDirectory(), size };
    });
    return { total, sample };
  } catch {
    return { total: 0, sample: [] };
  }
}

function isPdfCompatibleFile(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(1024);
      const n = fs.readSync(fd, buf, 0, 1024, 0);
      return buf.subarray(0, n).includes('%PDF-');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

const PSD_COLOR_MODES = {
  0: 'Bitmap',
  1: '灰度',
  2: '索引色',
  3: 'RGB',
  4: 'CMYK',
  7: '多通道',
  8: '双色调',
  9: 'Lab',
};

function decodePackBitsRow(src, srcOff, srcLen, dst, expectedBytes) {
  let s = srcOff;
  const sEnd = srcOff + srcLen;
  let d = 0;
  while (s < sEnd && d < expectedBytes) {
    const h = src.readInt8(s++);
    if (h >= 0) {
      const count = Math.min(h + 1, sEnd - s, expectedBytes - d);
      src.copy(dst, d, s, s + count);
      s += count;
      d += count;
    } else if (h !== -128) {
      const count = Math.min(1 - h, expectedBytes - d);
      if (s < sEnd) {
        const v = src[s++];
        dst.fill(v, d, d + count);
        d += count;
      }
    }
  }
}

function extractPsdPreview(filePath, highRes = false) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size < 34) return null;

    const fd = fs.openSync(filePath, 'r');
    try {
      const readRange = (offset, len) => {
        if (offset < 0 || len <= 0 || offset + len > st.size) return null;
        const b = Buffer.allocUnsafe(len);
        const got = fs.readSync(fd, b, 0, len, offset);
        return got === len ? b : b.subarray(0, got);
      };

      const hdr = readRange(0, 26);
      if (!hdr || hdr.toString('ascii', 0, 4) !== '8BPS') return null;
      const version = hdr.readUInt16BE(4); // 1 = PSD, 2 = PSB
      if (version !== 1 && version !== 2) return null;
      const channels = hdr.readUInt16BE(12);
      const height = hdr.readUInt32BE(14);
      const width = hdr.readUInt32BE(18);
      const depth = hdr.readUInt16BE(22);
      const colorMode = hdr.readUInt16BE(24);
      if (!width || !height || width > 65536 || height > 65536) return null;

      const colorModeLabel = PSD_COLOR_MODES[colorMode] || `Mode ${colorMode}`;
      let pos = 26;

      // Section 2: Color Mode Data
      const cmLenBuf = readRange(pos, 4);
      if (!cmLenBuf) return null;
      const cmLen = cmLenBuf.readUInt32BE(0);
      pos += 4;
      let palette = null;
      if (colorMode === 2 && cmLen === 768) {
        palette = readRange(pos, 768);
      }
      pos += cmLen;

      // Section 3: Image Resources (scan for 8BIM Resource ID 1036 / 1033 embedded JPEG thumbnail!)
      const resLenBuf = readRange(pos, 4);
      if (!resLenBuf) return null;
      const resLen = resLenBuf.readUInt32BE(0);
      pos += 4;
      const resEnd = pos + resLen;
      let embeddedThumbDataUrl = null;

      if (resLen > 0 && resLen <= 32 * 1024 * 1024 && resEnd <= st.size) {
        const resBuf = readRange(pos, resLen);
        if (resBuf) {
          let r = 0;
          while (r + 12 <= resBuf.length) {
            const sig = resBuf.toString('ascii', r, r + 4);
            if (sig !== '8BIM' && sig !== 'MeSa' && sig !== 'AgHg' && sig !== 'PHUT' && sig !== 'DCSR') break;
            const resId = resBuf.readUInt16BE(r + 4);
            r += 6;
            const nameLen = resBuf[r];
            r += 1 + nameLen + ((1 + nameLen) % 2);
            if (r + 4 > resBuf.length) break;
            const dataSize = resBuf.readUInt32BE(r);
            r += 4;
            if (r + dataSize > resBuf.length) break;
            if ((resId === 1036 || resId === 1033) && dataSize > 32) {
              const format = resBuf.readUInt32BE(r); // 1 = kJpegRGB
              if (format === 1) {
                const jpg = resBuf.subarray(r + 28, r + dataSize);
                if (jpg.length > 32 && jpg[0] === 0xff && jpg[1] === 0xd8) {
                  embeddedThumbDataUrl = `data:image/jpeg;base64,${jpg.toString('base64')}`;
                  if (!highRes) break;
                }
              }
            }
            r += dataSize + (dataSize % 2);
          }
        }
      }
      pos = resEnd;

      // Fast path for card thumbnail when embedded 8BIM 1036 JPEG exists (<2ms!)
      if (!highRes && embeddedThumbDataUrl) {
        return {
          dataUrl: embeddedThumbDataUrl,
          width,
          height,
          depth,
          colorModeLabel,
          source: 'embedded-thumb',
        };
      }

      // Section 4: Layer & Mask Information (skip cleanly to Section 5 Merged Composite Image Data)
      let layerLen = 0;
      if (version === 1) {
        const lBuf = readRange(pos, 4);
        if (!lBuf) return embeddedThumbDataUrl ? { dataUrl: embeddedThumbDataUrl, width, height, depth, colorModeLabel } : null;
        layerLen = lBuf.readUInt32BE(0);
        pos += 4 + layerLen;
      } else {
        const lBuf = readRange(pos, 8);
        if (!lBuf) return embeddedThumbDataUrl ? { dataUrl: embeddedThumbDataUrl, width, height, depth, colorModeLabel } : null;
        layerLen = Number(lBuf.readBigUInt64BE(0));
        pos += 8 + layerLen;
      }

      // Section 5: Composite Image Data (supports 8-bit & 16-bit, Raw & PackBits RLE, RGB/RGBA/CMYK/Gray/Indexed)
      const imgDataBytes = st.size - pos;
      const maxReadableSection5 = 180 * 1024 * 1024;
      if (
        nativeImage &&
        (depth === 8 || depth === 16) &&
        (colorMode === 1 || colorMode === 2 || colorMode === 3 || colorMode === 4) &&
        imgDataBytes > 4 &&
        imgDataBytes <= maxReadableSection5
      ) {
        const compBuf = readRange(pos, 2);
        const compression = compBuf ? compBuf.readUInt16BE(0) : -1;
        if (compression === 0 || compression === 1) {
          const maxDim = highRes ? 1440 : 420;
          const scale = Math.min(1, maxDim / Math.max(width, height));
          const outW = Math.max(1, Math.round(width * scale));
          const outH = Math.max(1, Math.round(height * scale));
          const bytesPerSample = depth === 16 ? 2 : 1;
          const rowBytes = width * bytesPerSample;

          const needCh = colorMode === 4
            ? Math.min(channels, 5)
            : (colorMode === 3 ? Math.min(channels, 4) : (colorMode === 1 ? Math.min(channels, 2) : 1));

          // Precompute sampled Y rows & X columns for O(outW * outH) fast decoding
          const sampleY = new Int32Array(outH);
          for (let y = 0; y < outH; y++) sampleY[y] = Math.min(height - 1, Math.floor((y * height) / outH));
          const sampleX = new Int32Array(outW);
          for (let x = 0; x < outW; x++) sampleX[x] = Math.min(width - 1, Math.floor((x * width) / outW)) * bytesPerSample;

          // Read planar channel buffers into downsampled Uint8Arrays [needCh][outW * outH]
          const planes = Array.from({ length: needCh }, () => new Uint8Array(outW * outH));
          let decodedOk = true;

          if (compression === 0) {
            const dataStart = pos + 2;
            const channelSize = height * rowBytes;
            if (dataStart + needCh * channelSize <= st.size) {
              const rowBuf = Buffer.allocUnsafe(rowBytes);
              for (let c = 0; c < needCh; c++) {
                const plane = planes[c];
                const chBase = dataStart + c * channelSize;
                for (let oy = 0; oy < outH; oy++) {
                  fs.readSync(fd, rowBuf, 0, rowBytes, chBase + sampleY[oy] * rowBytes);
                  const dstRow = oy * outW;
                  for (let ox = 0; ox < outW; ox++) {
                    plane[dstRow + ox] = rowBuf[sampleX[ox]];
                  }
                }
              }
            } else {
              decodedOk = false;
            }
          } else if (compression === 1) {
            const countSize = version === 2 ? 4 : 2;
            const tableLen = channels * height * countSize;
            const tableBuf = readRange(pos + 2, tableLen);
            if (tableBuf && tableBuf.length === tableLen) {
              // Precompute byte offsets for every row of the needed channels
              let curOff = pos + 2 + tableLen;
              const rowOffs = new Float64Array(needCh * height);
              const rowLens = new Uint32Array(needCh * height);
              for (let c = 0; c < needCh; c++) {
                for (let y = 0; y < height; y++) {
                  const idx = c * height + y;
                  const rLen = version === 2
                    ? tableBuf.readUInt32BE(idx * 4)
                    : tableBuf.readUInt16BE(idx * 2);
                  rowOffs[idx] = curOff;
                  rowLens[idx] = rLen;
                  curOff += rLen;
                }
              }
              if (curOff <= st.size) {
                const decodedRow = Buffer.allocUnsafe(rowBytes);
                let compRowBuf = Buffer.allocUnsafe(Math.min(rowBytes * 2 + 64, 4 * 1024 * 1024));
                for (let c = 0; c < needCh; c++) {
                  const plane = planes[c];
                  for (let oy = 0; oy < outH; oy++) {
                    const idx = c * height + sampleY[oy];
                    const rLen = rowLens[idx];
                    if (rLen > compRowBuf.length) compRowBuf = Buffer.allocUnsafe(rLen);
                    fs.readSync(fd, compRowBuf, 0, rLen, rowOffs[idx]);
                    decodedRow.fill(0);
                    decodePackBitsRow(compRowBuf, 0, rLen, decodedRow, rowBytes);
                    const dstRow = oy * outW;
                    for (let ox = 0; ox < outW; ox++) {
                      plane[dstRow + ox] = decodedRow[sampleX[ox]];
                    }
                  }
                }
              } else {
                decodedOk = false;
              }
            } else {
              decodedOk = false;
            }
          }

          if (decodedOk) {
            const pxCount = outW * outH;
            const bgra = Buffer.allocUnsafe(pxCount * 4);
            for (let i = 0; i < pxCount; i++) {
              let r = 0, g = 0, b = 0, a = 255;
              if (colorMode === 3) {
                r = planes[0][i];
                g = needCh > 1 ? planes[1][i] : r;
                b = needCh > 2 ? planes[2][i] : r;
                a = needCh > 3 ? planes[3][i] : 255;
              } else if (colorMode === 4) {
                // Adobe PSD stores CMYK inverted (255 = 0% ink, 0 = 100% ink)
                const cVal = planes[0][i];
                const mVal = needCh > 1 ? planes[1][i] : 255;
                const yVal = needCh > 2 ? planes[2][i] : 255;
                const kVal = needCh > 3 ? planes[3][i] : 255;
                r = (cVal * kVal + 127) >> 8;
                g = (mVal * kVal + 127) >> 8;
                b = (yVal * kVal + 127) >> 8;
                a = needCh > 4 ? planes[4][i] : 255;
              } else if (colorMode === 1) {
                r = g = b = planes[0][i];
                a = needCh > 1 ? planes[1][i] : 255;
              } else if (colorMode === 2 && palette) {
                const idx = planes[0][i];
                r = palette[idx];
                g = palette[256 + idx];
                b = palette[512 + idx];
              }
              const o = i * 4;
              // Electron nativeImage.createFromBitmap expects premultiplied BGRA on Windows/macOS
              if (a === 255) {
                bgra[o] = b;
                bgra[o + 1] = g;
                bgra[o + 2] = r;
                bgra[o + 3] = 255;
              } else {
                bgra[o] = (b * a + 127) >> 8;
                bgra[o + 1] = (g * a + 127) >> 8;
                bgra[o + 2] = (r * a + 127) >> 8;
                bgra[o + 3] = a;
              }
            }
            const ni = nativeImage.createFromBitmap(bgra, { width: outW, height: outH });
            if (ni && !ni.isEmpty()) {
              const png = ni.toPNG();
              if (png && png.length > 64) {
                return {
                  dataUrl: `data:image/png;base64,${png.toString('base64')}`,
                  width,
                  height,
                  depth,
                  colorModeLabel,
                  source: 'composite',
                };
              }
            }
          }
        }
      }

      if (embeddedThumbDataUrl) {
        return {
          dataUrl: embeddedThumbDataUrl,
          width,
          height,
          depth,
          colorModeLabel,
          source: 'embedded-thumb',
        };
      }
      return null;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

function getCardPreviewInfo(filePath, isDirectory) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  if (isDirectory) {
    const fp = readFolderPreview(filePath, 4);
    return { kind: 'folder', total: fp.total, items: fp.sample };
  }
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.mp3') {
    const cover = extractMp3Cover(filePath);
    if (cover) return { kind: 'audio-cover', coverDataUrl: cover };
    return { kind: 'audio' };
  }
  if (ext === '.docx') {
    return extractDocxCardPreview(filePath);
  }
  if (ext === '.pptx') {
    return extractPptxPreview(filePath, false);
  }
  if (SHEET_EXTS.has(ext)) {
    return extractSheetPreview(filePath, false);
  }
  if (ext === '.doc') {
    const snippet = extractLegacyDocText(filePath, 500);
    if (snippet) {
      return { kind: 'doc-cover', docType: 'word', ext: 'DOC', coverDataUrl: null, title: snippet.split('\n')[0]?.slice(0, 60) || '', snippet };
    }
  }
  if (TEXT_PREVIEW_EXTS.has(ext)) {
    const snippet = readTextSnippet(filePath, 1200);
    if (snippet) {
      return {
        kind: 'doc-cover',
        docType: 'text',
        ext: ext.slice(1).toUpperCase(),
        coverDataUrl: null,
        title: snippet.split('\n')[0]?.slice(0, 60) || '',
        snippet,
      };
    }
  }
  return null;
}

async function getQuickLookData(filePath, isDirectory) {
  if (!filePath || !fs.existsSync(filePath)) return { ok: false, error: '文件不存在' };
  if (isDirectory) {
    const fp = readFolderPreview(filePath, 120);
    return { ok: true, kind: 'folder', total: fp.total, items: fp.sample };
  }
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.pdf') {
    return { ok: true, kind: 'pdf' };
  }
  if (ext === '.ai' && isPdfCompatibleFile(filePath)) {
    return { ok: true, kind: 'pdf', isAi: true };
  }
  if (ext === '.psd' || ext === '.psb') {
    const psd = extractPsdPreview(filePath, true);
    if (psd && psd.dataUrl) {
      return {
        ok: true,
        kind: 'psd-image',
        ext: ext.slice(1).toUpperCase(),
        dataUrl: psd.dataUrl,
        width: psd.width,
        height: psd.height,
        depth: psd.depth,
        colorModeLabel: psd.colorModeLabel,
      };
    }
  }
  if (ext === '.docx') {
    if (mammoth) {
      try {
        let totalImgBytes = 0;
        const MAX_TOTAL_IMG_BYTES = 10 * 1024 * 1024;
        const res = await mammoth.convertToHtml(
          { path: filePath },
          {
            convertImage: mammoth.images.imgElement(async image => {
              if (totalImgBytes >= MAX_TOTAL_IMG_BYTES) return { src: '' };
              const rawBuf = await image.read();
              let outBuf = rawBuf;
              let mime = image.contentType || 'image/png';
              // Compress large embedded PNG/BMP photos via Electron nativeImage so Quick Look stays instant
              if (nativeImage && rawBuf && rawBuf.length > 180 * 1024) {
                try {
                  const ni = nativeImage.createFromBuffer(rawBuf);
                  if (ni && !ni.isEmpty()) {
                    const sz = ni.getSize();
                    const resized = sz.width > 960 ? ni.resize({ width: 960, quality: 'good' }) : ni;
                    const jpg = resized.toJPEG(82);
                    if (jpg && jpg.length > 0 && jpg.length < rawBuf.length) {
                      outBuf = jpg;
                      mime = 'image/jpeg';
                    }
                  }
                } catch {}
              }
              if (!outBuf || outBuf.length > 3 * 1024 * 1024) return { src: '' };
              totalImgBytes += outBuf.length;
              return { src: `data:${mime};base64,${outBuf.toString('base64')}` };
            }),
          }
        );
        const html = sanitizeDocHtml(res?.value || '');
        if (html.trim()) {
          return { ok: true, kind: 'docx-html', ext: 'DOCX', html };
        }
      } catch {}
    }
    const fallback = extractDocxCardPreview(filePath);
    return {
      ok: true,
      kind: 'office',
      ext: 'DOCX',
      coverDataUrl: fallback?.coverDataUrl || null,
      text: fallback?.snippet || '',
    };
  }
  if (ext === '.pptx') {
    const ppt = extractPptxPreview(filePath, true);
    if (ppt) return ppt;
  }
  if (SHEET_EXTS.has(ext)) {
    const sheet = extractSheetPreview(filePath, true);
    if (sheet) return sheet;
  }
  if (ext === '.doc') {
    const text = extractLegacyDocText(filePath, 24000);
    return { ok: true, kind: 'text', ext: 'DOC', text };
  }
  if (TEXT_PREVIEW_EXTS.has(ext)) {
    const text = readTextSnippet(filePath, 160 * 1024);
    return { ok: true, kind: 'text', ext: ext.slice(1).toUpperCase(), text };
  }
  if (ext === '.mp3') {
    return { ok: true, kind: 'audio', coverDataUrl: extractMp3Cover(filePath) };
  }
  return { ok: true, kind: 'generic', ext: ext ? ext.slice(1).toUpperCase() : 'FILE' };
}

module.exports = {
  getMimeType,
  getCardPreviewInfo,
  getQuickLookData,
  extractPsdPreview,
  isPdfCompatibleFile,
};
