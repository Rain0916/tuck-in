'use strict';
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const dns = require('node:dns');
const net = require('node:net');
const crypto = require('node:crypto');

const UNCATEGORIZED_FOLDER_ID = 'wf_uncategorized';
const MAX_HTML_BYTES = 256 * 1024;
const MAX_ICON_BYTES = 512 * 1024;
const FETCH_TIMEOUT_MS = 5500;
const MAX_REDIRECTS = 4;
const MAX_CONCURRENT_FETCHES = 4;

let activeFetches = 0;

function makeId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Validate and normalize a user-supplied website URL.
 * - Accepts ONLY http:// and https:// URLs (explicit bare domains auto-prefixed with https://).
 * - Rejects local paths, non-web schemes, and URLs containing embedded username/password.
 * - Preserves exact pathname, query parameters, and hash fragment.
 */
function normalizeWebsiteUrl(rawInput) {
  const raw = String(rawInput || '').trim();
  if (!raw) return { ok: false, errorCode: 'WEB_URL_EMPTY', error: '请输入网址' };
  if (/[\r\n\0]/.test(raw)) return { ok: false, errorCode: 'WEB_URL_INVALID', error: '网址格式不合法' };

  // Explicitly reject Windows drive paths, UNC paths, POSIX root paths
  if (/^[a-zA-Z]:[\\/]/.test(raw) || raw.startsWith('\\\\') || raw.startsWith('/')) {
    return { ok: false, errorCode: 'WEB_URL_LOCAL_PATH', error: '仅支持 http:// 或 https:// 网页地址，不支持本地路径' };
  }

  let candidate = raw;
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw);
  if (hasScheme) {
    const scheme = raw.slice(0, raw.indexOf(':')).toLowerCase();
    // Distinguish explicit scheme (http:, https:, javascript:, file:, etc.) from bare host:port (example.com:8080/x)
    const afterColon = raw.slice(raw.indexOf(':') + 1);
    const looksLikeHostPort = !afterColon.startsWith('//') && /^\d{1,5}(\/|\?|#|$)/.test(afterColon) && (scheme === 'localhost' || raw.slice(0, raw.indexOf(':')).includes('.'));
    if (looksLikeHostPort) {
      candidate = 'https://' + raw;
    } else if (scheme !== 'http' && scheme !== 'https') {
      return { ok: false, errorCode: 'WEB_URL_BAD_SCHEME', error: '仅支持 http:// 或 https:// 网页地址' };
    }
  } else {
    // Bare domain check: no whitespace, must have a dot (e.g. example.com) or be localhost
    if (/\s/.test(raw)) return { ok: false, errorCode: 'WEB_URL_HAS_SPACES', error: '网址不能包含空格' };
    const hostPart = raw.split(/[/?#]/)[0];
    if (!hostPart || (!hostPart.includes('.') && hostPart.toLowerCase() !== 'localhost' && !hostPart.startsWith('['))) {
      return { ok: false, errorCode: 'WEB_URL_INVALID', error: '请输入有效的网页地址（例如 https://example.com）' };
    }
    candidate = 'https://' + raw;
  }

  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return { ok: false, errorCode: 'WEB_URL_INVALID', error: '网址格式无效，请检查后重试' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, errorCode: 'WEB_URL_BAD_SCHEME', error: '仅支持 http:// 或 https:// 网页地址' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, errorCode: 'WEB_URL_HAS_CREDENTIALS', error: '为保护隐私与安全，不支持保存包含账号或密码的网址' };
  }
  const host = parsed.hostname;
  if (!host || host.length > 253) {
    return { ok: false, errorCode: 'WEB_URL_BAD_HOST', error: '网址域名无效' };
  }
  // Reject bare single-label garbage except localhost / valid IPv6 / IPv4
  if (!host.includes('.') && host.toLowerCase() !== 'localhost' && !net.isIP(host.replace(/^\[|\]$/g, ''))) {
    return { ok: false, errorCode: 'WEB_URL_BAD_HOST', error: '请输入有效的完整域名' };
  }

  // Reconstruct while keeping exact path, query, and hash intact
  const normalizedUrl = parsed.href;
  return {
    ok: true,
    url: normalizedUrl,
    origin: parsed.origin,
    host: parsed.host,
    hostname: host,
    autoPrefixed: !hasScheme,
  };
}

/**
 * Canonical comparison key for same-folder duplicate detection.
 * Preserves path, query parameters, and hash fragment so two different pages on the same domain stay distinct.
 */
function canonicalUrlKey(rawUrl) {
  const norm = normalizeWebsiteUrl(rawUrl);
  if (!norm.ok) return String(rawUrl || '').trim().toLowerCase();
  const u = new URL(norm.url);
  const proto = u.protocol.toLowerCase();
  const host = u.hostname.toLowerCase();
  let port = u.port;
  if ((proto === 'http:' && port === '80') || (proto === 'https:' && port === '443')) port = '';
  const pathPart = u.pathname || '/';
  return `${proto}//${host}${port ? ':' + port : ''}${pathPart}${u.search}${u.hash}`;
}

function isPrivateIpv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && parts[2] === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && parts[2] === 2) return true; // TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmark
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function isPrivateIp(rawIp) {
  const ip = String(rawIp || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  const ver = net.isIP(ip);
  if (ver === 4) return isPrivateIpv4(ip);
  if (ver === 6) {
    if (ip === '::' || ip === '::1') return true;
    if (ip.startsWith('::ffff:')) {
      const mapped = ip.slice(7);
      if (net.isIP(mapped) === 4) return isPrivateIpv4(mapped);
    }
    // fc00::/7 (unique local), fe80::/10 (link-local), ff00::/8 (multicast)
    const firstHextet = parseInt(ip.split(':')[0] || '0', 16);
    if (!Number.isFinite(firstHextet)) return true;
    if ((firstHextet & 0xfe00) === 0xfc00) return true;
    if ((firstHextet & 0xffc0) === 0xfe80) return true;
    if ((firstHextet & 0xff00) === 0xff00) return true;
    return false;
  }
  return true;
}

function isPrivateOrLocalHostname(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.lan') || h.endsWith('.home.arpa')) {
    return true;
  }
  if (net.isIP(h)) return isPrivateIp(h);
  if (!h.includes('.')) return true; // single-label intranet hostname
  return false;
}

/**
 * Resolve DNS and verify EVERY returned address is strictly public (SSRF guard).
 */
async function resolveVerifiedPublicAddress(hostname) {
  const cleanHost = String(hostname || '').trim().replace(/^\[|\]$/g, '');
  if (isPrivateOrLocalHostname(cleanHost)) {
    return { ok: false, reason: 'private-host' };
  }
  if (net.isIP(cleanHost)) {
    return { ok: true, address: cleanHost, family: net.isIP(cleanHost) };
  }
  let records;
  try {
    records = await dns.promises.lookup(cleanHost, { all: true, verbatim: false });
  } catch {
    return { ok: false, reason: 'dns-failed' };
  }
  if (!Array.isArray(records) || !records.length) {
    return { ok: false, reason: 'dns-failed' };
  }
  for (const rec of records) {
    if (!rec?.address || isPrivateIp(rec.address)) {
      return { ok: false, reason: 'private-ip' };
    }
  }
  return { ok: true, address: records[0].address, family: records[0].family || 4 };
}

/**
 * Low-level safe HTTP/HTTPS GET with:
 * - Public-IP DNS pinning on every hop (anti-SSRF & DNS rebinding)
 * - Zero cookies / zero credentials
 * - Strict byte cap, timeout, and redirect limit
 */
async function safeHttpGet(rawUrl, { maxBytes, timeoutMs = FETCH_TIMEOUT_MS, stopAtHeadClose = false, accept = '*/*' } = {}) {
  let currentUrl = rawUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let parsed;
    try {
      parsed = new URL(currentUrl);
    } catch {
      return { ok: false, reason: 'invalid-url' };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, reason: 'invalid-protocol' };
    }
    if (parsed.username || parsed.password) {
      return { ok: false, reason: 'credentials-blocked' };
    }

    const resolved = await resolveVerifiedPublicAddress(parsed.hostname);
    if (!resolved.ok) {
      return { ok: false, reason: resolved.reason };
    }

    const res = await new Promise(resolve => {
      const mod = parsed.protocol === 'https:' ? https : http;
      let settled = false;
      const done = val => {
        if (settled) return;
        settled = true;
        resolve(val);
      };

      const req = mod.request(
        {
          protocol: parsed.protocol,
          hostname: parsed.hostname,
          port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
          path: parsed.pathname + parsed.search,
          method: 'GET',
          servername: parsed.protocol === 'https:' && !net.isIP(parsed.hostname) ? parsed.hostname : undefined,
          // Pin the exact verified public IP to defeat DNS rebinding (Node 20+/24 supports opts.all)
          lookup: (_h, opts, cb) => {
            if (opts && opts.all) {
              cb(null, [{ address: resolved.address, family: resolved.family }]);
            } else {
              cb(null, resolved.address, resolved.family);
            }
          },
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
            'Accept': accept,
            'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
            'Accept-Encoding': 'identity',
          },
        },
        resp => {
          const status = resp.statusCode || 0;
          if ([301, 302, 303, 307, 308].includes(status) && resp.headers.location) {
            resp.resume();
            done({ redirect: resp.headers.location, status });
            return;
          }
          if (status < 200 || status >= 300) {
            resp.resume();
            done({ ok: false, reason: `http-${status}`, status });
            return;
          }
          const chunks = [];
          let total = 0;
          let exceeded = false;
          resp.on('data', chunk => {
            if (settled) return;
            total += chunk.length;
            if (total > maxBytes) {
              if (stopAtHeadClose) {
                const remain = maxBytes - (total - chunk.length);
                if (remain > 0) chunks.push(chunk.subarray(0, remain));
                resp.destroy();
                done({ ok: true, status, contentType: String(resp.headers['content-type'] || ''), buffer: Buffer.concat(chunks), finalUrl: currentUrl });
              } else {
                exceeded = true;
                resp.destroy();
                done({ ok: false, reason: 'too-large' });
              }
              return;
            }
            chunks.push(chunk);
            if (stopAtHeadClose && total >= 1024) {
              const tail = chunk.toString('latin1').toLowerCase();
              if (tail.includes('</head>')) {
                resp.destroy();
                done({ ok: true, status, contentType: String(resp.headers['content-type'] || ''), buffer: Buffer.concat(chunks), finalUrl: currentUrl });
              }
            }
          });
          resp.on('end', () => {
            if (exceeded || settled) return;
            done({ ok: true, status, contentType: String(resp.headers['content-type'] || ''), buffer: Buffer.concat(chunks), finalUrl: currentUrl });
          });
          resp.on('error', () => done({ ok: false, reason: 'stream-error' }));
        }
      );

      req.setTimeout(timeoutMs, () => {
        req.destroy();
        done({ ok: false, reason: 'timeout' });
      });
      req.on('error', () => done({ ok: false, reason: 'network-error' }));
      req.end();
    });

    if (res && res.redirect) {
      try {
        currentUrl = new URL(res.redirect, currentUrl).href;
      } catch {
        return { ok: false, reason: 'bad-redirect' };
      }
      continue;
    }
    return res;
  }
  return { ok: false, reason: 'too-many-redirects' };
}

function parseHtmlHeadMeta(htmlText, baseUrl) {
  const headMatch = htmlText.match(/<head\b[^>]*>([\s\S]*?)<\/head>/i);
  const head = headMatch ? headMatch[1] : htmlText.slice(0, 65536);

  let title = '';
  const ogMatch = head.match(/<meta\b[^>]*property=["']og:site_name["'][^>]*content=["']([^"']+)["'][^>]*>/i)
    || head.match(/<meta\b[^>]*content=["']([^"']+)["'][^>]*property=["']og:site_name["'][^>]*>/i);
  const titleMatch = head.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  if (titleMatch && titleMatch[1]) {
    title = decodeHtmlEntities(titleMatch[1]);
  }
  if (!title && ogMatch && ogMatch[1]) {
    title = decodeHtmlEntities(ogMatch[1]);
  }
  if (title.length > 80) title = title.slice(0, 80).trim();

  // Extract declared <link rel="...icon..."> candidates
  const candidates = [];
  const seen = new Set();
  const linkRe = /<link\b[^>]*>/gi;
  let m;
  while ((m = linkRe.exec(head)) !== null) {
    const tag = m[0];
    const relM = tag.match(/\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const hrefM = tag.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    if (!relM || !hrefM) continue;
    const rel = String(relM[1] ?? relM[2] ?? relM[3] ?? '').toLowerCase();
    if (!/\b(icon|apple-touch-icon|apple-touch-icon-precomposed|shortcut)\b/.test(rel)) continue;
    if (rel.includes('mask-icon')) continue;
    const rawHref = decodeHtmlEntities(hrefM[1] ?? hrefM[2] ?? hrefM[3] ?? '').trim();
    if (!rawHref || rawHref.startsWith('data:')) continue;
    let absUrl;
    try {
      absUrl = new URL(rawHref, baseUrl).href;
    } catch {
      continue;
    }
    if (!absUrl.startsWith('http://') && !absUrl.startsWith('https://')) continue;
    if (seen.has(absUrl)) continue;
    seen.add(absUrl);

    const sizesM = tag.match(/\bsizes\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const typeM = tag.match(/\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const sizesStr = String(sizesM?.[1] ?? sizesM?.[2] ?? sizesM?.[3] ?? '').toLowerCase();
    const typeStr = String(typeM?.[1] ?? typeM?.[2] ?? typeM?.[3] ?? '').toLowerCase();

    // Skip SVG icons since we strictly decode safe raster bitmaps via nativeImage
    const lowerUrl = absUrl.toLowerCase();
    if (typeStr.includes('svg') || lowerUrl.endsWith('.svg') || lowerUrl.includes('.svg?')) continue;

    let score = 20;
    if (rel.includes('apple-touch-icon')) score += 45;
    if (typeStr.includes('png') || lowerUrl.includes('.png')) score += 20;
    if (typeStr.includes('webp') || lowerUrl.includes('.webp')) score += 15;
    const sz = sizesStr.match(/(\d+)\s*x\s*(\d+)/);
    if (sz) {
      const px = Math.max(Number(sz[1]) || 0, Number(sz[2]) || 0);
      if (px >= 64 && px <= 256) score += 40;
      else if (px >= 32 && px < 64) score += 25;
      else if (px > 256) score += 20;
      else if (px > 0) score += 5;
    }
    candidates.push({ url: absUrl, score });
  }

  // Always add /favicon.ico fallback
  try {
    const fav = new URL('/favicon.ico', baseUrl).href;
    if (!seen.has(fav)) candidates.push({ url: fav, score: 10 });
  } catch {}

  candidates.sort((a, b) => b.score - a.score);
  return { title, iconUrls: candidates.slice(0, 6).map(c => c.url) };
}

/**
 * Extract the largest embedded PNG from an ICO container if nativeImage doesn't decode ICO directly.
 */
function extractEmbeddedPngFromIco(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) return null;
  // ICO header: reserved=0, type=1, count>=1
  if (buf.readUInt16LE(0) !== 0 || buf.readUInt16LE(2) !== 1) return null;
  const count = buf.readUInt16LE(4);
  if (count <= 0 || count > 64) return null;
  let best = null;
  let bestArea = -1;
  for (let i = 0; i < count; i++) {
    const off = 6 + i * 16;
    if (off + 16 > buf.length) break;
    const w = buf[off] || 256;
    const h = buf[off + 1] || 256;
    const bytesInRes = buf.readUInt32LE(off + 8);
    const imgOffset = buf.readUInt32LE(off + 12);
    if (imgOffset + bytesInRes > buf.length || bytesInRes < 8) continue;
    // Check PNG signature 89 50 4E 47 0D 0A 1A 0A
    if (
      buf[imgOffset] === 0x89 &&
      buf[imgOffset + 1] === 0x50 &&
      buf[imgOffset + 2] === 0x4e &&
      buf[imgOffset + 3] === 0x47
    ) {
      const area = w * h;
      if (area > bestArea) {
        bestArea = area;
        best = buf.subarray(imgOffset, imgOffset + bytesInRes);
      }
    }
  }
  return best;
}

/**
 * Decode an arbitrary raster image buffer into a clean, bounded (<=128x128) PNG buffer using Electron nativeImage.
 */
function decodeToSafeIconPng(buf, nativeImage) {
  if (!Buffer.isBuffer(buf) || !buf.length || buf.length > MAX_ICON_BYTES) return null;
  if (!nativeImage || typeof nativeImage.createFromBuffer !== 'function') return null;

  const tryDecode = b => {
    try {
      let img = nativeImage.createFromBuffer(b);
      if (!img || img.isEmpty()) return null;
      const sz = img.getSize();
      if (!sz || sz.width <= 0 || sz.height <= 0) return null;
      if (sz.width > 128 || sz.height > 128) {
        const scale = Math.min(128 / sz.width, 128 / sz.height);
        img = img.resize({
          width: Math.max(16, Math.round(sz.width * scale)),
          height: Math.max(16, Math.round(sz.height * scale)),
          quality: 'best',
        });
      }
      const png = img.toPNG();
      if (!png || !png.length) return null;
      return png;
    } catch {
      return null;
    }
  };

  // Prefer embedded PNG inside .ico first (often 64/128/256px)
  const embeddedPng = extractEmbeddedPngFromIco(buf);
  if (embeddedPng) {
    const decoded = tryDecode(embeddedPng);
    if (decoded) return decoded;
  }
  return tryDecode(buf);
}

/**
 * Privacy-preserving metadata & favicon fetcher:
 * - Only requests the public site origin homepage (never sends query params, path, anchor, or cookies).
 * - Blocks all private/local/link-local hosts & IPs (including redirects).
 */
async function fetchSiteMetadata(rawUrl, nativeImage) {
  const norm = normalizeWebsiteUrl(rawUrl);
  if (!norm.ok) return { ok: false, error: norm.error };

  const fallbackTitle = norm.hostname.replace(/^www\./i, '');
  if (isPrivateOrLocalHostname(norm.hostname)) {
    return {
      ok: true,
      url: norm.url,
      origin: norm.origin,
      host: norm.host,
      hostname: norm.hostname,
      title: fallbackTitle,
      iconDataUrl: null,
      iconPngBase64: null,
      skippedNetwork: true,
      reason: 'private-host',
    };
  }

  if (activeFetches >= MAX_CONCURRENT_FETCHES) {
    return {
      ok: true,
      url: norm.url,
      origin: norm.origin,
      host: norm.host,
      hostname: norm.hostname,
      title: fallbackTitle,
      iconDataUrl: null,
      iconPngBase64: null,
      skippedNetwork: false,
      reason: 'busy',
    };
  }

  activeFetches++;
  try {
    const homepageUrl = `${norm.origin}/`;
    const htmlRes = await safeHttpGet(homepageUrl, {
      maxBytes: MAX_HTML_BYTES,
      timeoutMs: FETCH_TIMEOUT_MS,
      stopAtHeadClose: true,
      accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
    });

    let title = fallbackTitle;
    let iconUrls = [`${norm.origin}/favicon.ico`];
    let fetchReason = '';

    if (htmlRes && htmlRes.ok && htmlRes.buffer) {
      const htmlText = htmlRes.buffer.toString('utf8');
      const parsed = parseHtmlHeadMeta(htmlText, htmlRes.finalUrl || homepageUrl);
      if (parsed.title) title = parsed.title;
      if (parsed.iconUrls.length) iconUrls = parsed.iconUrls;
    } else if (htmlRes?.reason === 'private-host' || htmlRes?.reason === 'private-ip') {
      return {
        ok: true,
        url: norm.url,
        origin: norm.origin,
        host: norm.host,
        hostname: norm.hostname,
        title: fallbackTitle,
        iconDataUrl: null,
        iconPngBase64: null,
        skippedNetwork: true,
        reason: htmlRes.reason,
      };
    } else {
      fetchReason = htmlRes?.reason || 'fetch-failed';
    }

    let iconPng = null;
    for (const iconUrl of iconUrls) {
      const iconRes = await safeHttpGet(iconUrl, {
        maxBytes: MAX_ICON_BYTES,
        timeoutMs: 4000,
        accept: 'image/png,image/webp,image/x-icon,image/*;q=0.8,*/*;q=0.5',
      });
      if (!iconRes || !iconRes.ok || !iconRes.buffer) continue;
      const ct = String(iconRes.contentType || '').toLowerCase();
      if (ct.includes('svg') || ct.includes('text/html')) continue;
      const png = decodeToSafeIconPng(iconRes.buffer, nativeImage);
      if (png) {
        iconPng = png;
        break;
      }
    }

    return {
      ok: true,
      url: norm.url,
      origin: norm.origin,
      host: norm.host,
      hostname: norm.hostname,
      title,
      iconDataUrl: iconPng ? `data:image/png;base64,${iconPng.toString('base64')}` : null,
      iconPngBase64: iconPng ? iconPng.toString('base64') : null,
      skippedNetwork: false,
      reason: iconPng ? 'ok' : (fetchReason || 'no-icon'),
    };
  } finally {
    activeFetches = Math.max(0, activeFetches - 1);
  }
}

class WebsiteStore {
  constructor(userDataDir) {
    this.userDataDir = userDataDir;
    this.storePath = path.join(userDataDir, 'websites-store.json');
    this.bakPath = this.storePath + '.bak';
    this.tmpPath = this.storePath + '.tmp';
    this.iconsDir = path.join(userDataDir, 'website-icons');
    this.loadSource = 'fresh';
    this.primaryStatusAtLoad = 'missing';
    this.backupStatusAtLoad = 'missing';
    this.loadedBaselineJson = '';
    this.loadError = null;
    this.canAutoSave = true;
    this.data = this._load();
  }

  _emptyData() {
    return { version: 1, folders: [], items: [] };
  }

  _parseValidStoreFile(filePath) {
    if (!fs.existsSync(filePath)) {
      return { status: 'missing', data: null };
    }
    let rawText;
    try {
      rawText = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') return { status: 'missing', data: null };
      return { status: 'unreadable', data: null, error: err };
    }
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      return { status: 'corrupt', data: null, error: err };
    }
    // Strict schema check: reject empty {} or objects missing required collection arrays
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      !Array.isArray(parsed.folders) ||
      !Array.isArray(parsed.items) ||
      (parsed.version !== undefined && parsed.version !== 1)
    ) {
      return { status: 'corrupt', data: null };
    }
    const foldersValid = parsed.folders.every(
      f => f && typeof f === 'object' && typeof f.id === 'string' && f.id.trim().length > 0 && typeof f.name === 'string'
    );
    const itemsValid = parsed.items.every(
      it => it && typeof it === 'object' && typeof it.id === 'string' && it.id.trim().length > 0 && typeof it.url === 'string' && it.url.trim().length > 0
    );
    if (!foldersValid || !itemsValid) {
      return { status: 'corrupt', data: null };
    }
    return {
      status: 'valid',
      data: {
        version: 1,
        folders: parsed.folders
          .map((f, idx) => ({
            id: f.id,
            name: String(f.name).trim() || '未命名分类',
            order: Number.isFinite(Number(f.order)) ? Number(f.order) : idx,
          }))
          .sort((a, b) => a.order - b.order),
        items: parsed.items
          .map((it, idx) => ({
            id: it.id,
            folderId: String(it.folderId || UNCATEGORIZED_FOLDER_ID),
            title: String(it.title || '').trim() || '未命名网站',
            url: String(it.url),
            iconKey: typeof it.iconKey === 'string' && /^[a-f0-9]{16,32}$/.test(it.iconKey) ? it.iconKey : '',
            iconSource: it.iconSource === 'custom' || it.iconSource === 'auto' ? it.iconSource : 'default',
            order: Number.isFinite(Number(it.order)) ? Number(it.order) : idx,
            createdAt: Number(it.createdAt) || Date.now(),
            updatedAt: Number(it.updatedAt) || Date.now(),
          }))
          .sort((a, b) => a.order - b.order),
      },
    };
  }

  _load() {
    const primary = this._parseValidStoreFile(this.storePath);
    const backup = this._parseValidStoreFile(this.bakPath);
    const tmp = this._parseValidStoreFile(this.tmpPath);
    this.primaryStatusAtLoad = primary.status;
    this.backupStatusAtLoad = backup.status;

    // 1. Fresh install: no store files exist yet
    if (primary.status === 'missing' && backup.status === 'missing' && tmp.status === 'missing') {
      const empty = this._emptyData();
      this.loadSource = 'fresh';
      this.loadError = null;
      this.canAutoSave = true;
      this.loadedBaselineJson = JSON.stringify(empty);
      return empty;
    }

    // 2. Valid primary (includes legitimate user-emptied { version: 1, folders: [], items: [] })
    if (primary.status === 'valid') {
      this.loadSource = 'primary';
      this.loadError = null;
      this.canAutoSave = true;
      this.loadedBaselineJson = JSON.stringify(primary.data);
      return primary.data;
    }

    // 3. Valid backup takes priority over .tmp so failed uncommitted writes are never silently committed
    if (backup.status === 'valid') {
      this.loadSource = 'backup';
      this.loadError = null;
      this.canAutoSave = true;
      this.loadedBaselineJson = JSON.stringify(backup.data);
      return backup.data;
    }

    // 4. Last-resort validated .tmp recovery candidate only when both primary and backup are unavailable
    if (tmp.status === 'valid') {
      this.loadSource = 'tmp-candidate';
      this.loadError = null;
      this.canAutoSave = true;
      this.loadedBaselineJson = JSON.stringify(tmp.data);
      return tmp.data;
    }

    // 5. All existing copies are corrupt or unreadable -> pause automatic overwrite to protect disk files
    const empty = this._emptyData();
    this.loadSource = 'broken';
    this.loadError = 'WEB_STORE_UNAVAILABLE';
    this.canAutoSave = false;
    this.loadedBaselineJson = JSON.stringify(empty);
    return empty;
  }

  reloadFromDisk() {
    this.data = this._load();
    // If primary or higher-priority backup is STILL unreadable on disk, do NOT falsely report synced!
    if (this.loadSource === 'broken') {
      return {
        ok: false,
        needsReload: true,
        errorCode: this.loadError || 'WEB_STORE_UNAVAILABLE',
        state: this.getState(),
      };
    }
    if (this.loadSource !== 'primary' && this.primaryStatusAtLoad === 'unreadable') {
      this.canAutoSave = false;
      this.loadError = 'WEB_STORE_PRIMARY_UNREADABLE';
      return {
        ok: false,
        needsReload: true,
        errorCode: 'WEB_STORE_PRIMARY_UNREADABLE',
        state: this.getState(),
      };
    }
    if (this.loadSource === 'tmp-candidate' && this.backupStatusAtLoad === 'unreadable') {
      this.canAutoSave = false;
      this.loadError = 'WEB_STORE_BACKUP_UNREADABLE';
      return {
        ok: false,
        needsReload: true,
        errorCode: 'WEB_STORE_BACKUP_UNREADABLE',
        state: this.getState(),
      };
    }
    return {
      ok: this.canAutoSave,
      errorCode: this.loadError || undefined,
      state: this.getState(),
    };
  }

  _save() {
    if (!this.canAutoSave) {
      const code = this.loadError || 'WEB_STORE_UNAVAILABLE';
      const err = new Error('收藏库当前已暂停自动写入以保护历史数据，请先重新加载后确认');
      err.errorCode = code;
      throw err;
    }

    fs.mkdirSync(this.userDataDir, { recursive: true });
    const bakPath = this.bakPath;

    // 1. Inspect current primary (and higher-priority backup when booted from tmp-candidate) before writing anything!
    const existingPrimary = this._parseValidStoreFile(this.storePath);
    if (existingPrimary.status === 'unreadable') {
      this.canAutoSave = false;
      this.loadError = 'WEB_STORE_PRIMARY_UNREADABLE';
      const err = new Error('主收藏库暂时无法读取，已暂停写入以防覆盖原数据');
      err.errorCode = 'WEB_STORE_PRIMARY_UNREADABLE';
      throw err;
    }
    if (this.loadSource !== 'primary' && existingPrimary.status === 'valid') {
      // Primary became readable again after we booted from backup/tmp -> compare full normalized payload (not just count!)
      if (JSON.stringify(existingPrimary.data) !== this.loadedBaselineJson) {
        this.canAutoSave = false;
        this.loadError = 'WEB_STORE_CONFLICT_RELOAD';
        const err = new Error('主收藏库已恢复可读且与当前恢复版本不同，已暂停写入以防回退，请重新加载后查看');
        err.errorCode = 'WEB_STORE_CONFLICT_RELOAD';
        throw err;
      }
    }
    if (this.loadSource === 'tmp-candidate') {
      // Higher-priority backup check when booted from .tmp candidate (Item 1)
      const existingBak = this._parseValidStoreFile(bakPath);
      if (existingBak.status === 'unreadable') {
        this.canAutoSave = false;
        this.loadError = 'WEB_STORE_BACKUP_UNREADABLE';
        const err = new Error('备份文件暂时无法读取，已暂停写入以保护历史收藏，请稍后重新加载');
        err.errorCode = 'WEB_STORE_BACKUP_UNREADABLE';
        throw err;
      }
      if (existingBak.status === 'valid' && JSON.stringify(existingBak.data) !== this.loadedBaselineJson) {
        this.canAutoSave = false;
        this.loadError = 'WEB_STORE_CONFLICT_RELOAD';
        const err = new Error('备份文件已恢复可读且与当前临时副本内容不同，已暂停写入以防丢失收藏，请重新加载后核对');
        err.errorCode = 'WEB_STORE_CONFLICT_RELOAD';
        throw err;
      }
    }

    // 2. Write to a unique per-attempt staging file — NEVER reuse or delete a pre-existing recovery .tmp candidate!
    const payload = JSON.stringify(this.data, null, 2);
    const stagePath = path.join(
      this.userDataDir,
      `websites-store.stage.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`
    );
    try {
      fs.writeFileSync(stagePath, payload, 'utf8');
      if (this._parseValidStoreFile(stagePath).status !== 'valid') {
        throw new Error('临时文件写入校验失败');
      }
    } catch (err) {
      try { if (fs.existsSync(stagePath)) fs.unlinkSync(stagePath); } catch {}
      throw err;
    }

    // 3. Rotate primary -> .bak ONLY when current primary on disk passes full schema validation!
    // Never overwrite a valid .bak with a corrupt, truncated, empty-{}, or unreadable primary.
    if (existingPrimary.status === 'valid') {
      const bakStage = path.join(
        this.userDataDir,
        `websites-store.bakstage.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`
      );
      try {
        fs.copyFileSync(this.storePath, bakStage);
        fs.renameSync(bakStage, bakPath);
      } catch {
        try { if (fs.existsSync(bakStage)) fs.unlinkSync(bakStage); } catch {}
        try { fs.copyFileSync(this.storePath, bakPath); } catch {}
      }
    }

    // 4. Atomically replace primary; on failure clean up ONLY this attempt's stagePath!
    try {
      fs.renameSync(stagePath, this.storePath);
    } catch (err) {
      try { if (fs.existsSync(stagePath)) fs.unlinkSync(stagePath); } catch {}
      throw err;
    }

    // 5. Post-rename readback verification: if primary cannot be confirmed readable after rename,
    // pause further writes and tell caller/UI to reload instead of silently rolling back in memory.
    const verified = this._parseValidStoreFile(this.storePath);
    if (verified.status !== 'valid') {
      this.canAutoSave = false;
      this.loadError = 'WEB_SAVE_UNCONFIRMED';
      const err = new Error('保存结果待确认，请重新加载后查看');
      err.errorCode = 'WEB_SAVE_UNCONFIRMED';
      err.committedOnDisk = true;
      throw err;
    }

    this.loadSource = 'primary';
    this.primaryStatusAtLoad = 'valid';
    this.loadError = null;
    this.canAutoSave = true;
    this.loadedBaselineJson = JSON.stringify(verified.data);

    // 6. Seed backup ONLY when .bak is explicitly missing (fresh first save) — NEVER overwrite an unreadable .bak!
    const bakCheck = this._parseValidStoreFile(bakPath);
    if (bakCheck.status === 'missing') {
      try { fs.copyFileSync(this.storePath, bakPath); } catch {}
    }

    // 7. Only after primary is confirmed valid on disk, retire any old pre-existing .tmp recovery candidate
    if (fs.existsSync(this.tmpPath)) {
      try { fs.unlinkSync(this.tmpPath); } catch {}
    }

    // 8. Reclaim orphaned icons ONLY when reference scan across all recovery copies is 100% complete
    this._gcOrphanedIcons();
  }

  _writeIconPng(pngBuf) {
    if (!Buffer.isBuffer(pngBuf) || !pngBuf.length) return '';
    fs.mkdirSync(this.iconsDir, { recursive: true });
    const key = crypto.createHash('sha256').update(pngBuf).digest('hex').slice(0, 20);
    const dest = path.join(this.iconsDir, `${key}.png`);
    if (!fs.existsSync(dest)) {
      const tmp = dest + `.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, pngBuf);
      fs.renameSync(tmp, dest);
    }
    return key;
  }

  _collectReferencedIconKeys() {
    const keys = new Set();
    let complete = true;
    for (const it of this.data.items) {
      if (it && it.iconKey) keys.add(it.iconKey);
    }
    for (const candidatePath of [this.storePath, this.bakPath, this.tmpPath]) {
      const parsed = this._parseValidStoreFile(candidatePath);
      if (parsed.status === 'unreadable') {
        complete = false;
      } else if (parsed.status === 'valid' && parsed.data) {
        for (const it of parsed.data.items) {
          if (it && it.iconKey) keys.add(it.iconKey);
        }
      }
    }
    return { complete, keys };
  }

  _gcUnusedIcon(iconKey) {
    if (!iconKey || !/^[a-f0-9]{16,32}$/.test(iconKey)) return false;
    const ref = this._collectReferencedIconKeys();
    if (!ref.complete || ref.keys.has(iconKey)) return false;
    const p = path.join(this.iconsDir, `${iconKey}.png`);
    try {
      if (fs.existsSync(p)) {
        fs.unlinkSync(p);
        return true;
      }
    } catch {}
    return false;
  }

  _gcOrphanedIcons() {
    try {
      if (!fs.existsSync(this.iconsDir)) return false;
      const ref = this._collectReferencedIconKeys();
      if (!ref.complete) return false;
      for (const entry of fs.readdirSync(this.iconsDir)) {
        const m = /^([a-f0-9]{16,32})\.png$/.exec(entry);
        if (!m) continue;
        if (!ref.keys.has(m[1])) {
          try { fs.unlinkSync(path.join(this.iconsDir, entry)); } catch {}
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  getIconFilePath(iconKey) {
    if (!iconKey || !/^[a-f0-9]{16,32}$/.test(iconKey)) return null;
    const p = path.join(this.iconsDir, `${iconKey}.png`);
    return fs.existsSync(p) ? p : null;
  }

  getState() {
    const folders = this.data.folders.slice().sort((a, b) => a.order - b.order).map(f => ({ ...f }));
    const items = this.data.items.slice().sort((a, b) => a.order - b.order).map(it => ({ ...it }));
    return {
      folders,
      items,
      totalCount: items.length,
      storeStatus: {
        source: this.loadSource,
        canAutoSave: this.canAutoSave,
        errorCode: this.loadError,
      },
    };
  }

  getItemById(itemId) {
    const id = String(itemId || '');
    const found = this.data.items.find(it => it.id === id);
    return found ? { ...found } : null;
  }

  _ensureUncategorizedFolder(defaultName = '未分类') {
    let f = this.data.folders.find(x => x.id === UNCATEGORIZED_FOLDER_ID);
    if (!f) {
      f = {
        id: UNCATEGORIZED_FOLDER_ID,
        name: String(defaultName || '未分类').trim() || '未分类',
        order: this.data.folders.length,
      };
      this.data.folders.push(f);
    }
    return f;
  }

  _saveErrorResult(err, fallbackMsg) {
    const storePauseCodes = new Set([
      'WEB_STORE_UNAVAILABLE',
      'WEB_STORE_PRIMARY_UNREADABLE',
      'WEB_STORE_BACKUP_UNREADABLE',
      'WEB_STORE_CONFLICT_RELOAD',
      'WEB_SAVE_UNCONFIRMED',
    ]);
    const errorCode = storePauseCodes.has(err?.errorCode) ? err.errorCode : 'WEB_SAVE_FAILED';
    const detail = err?.message || String(err);
    const out = { ok: false, errorCode, detail, error: `${fallbackMsg}：${detail}` };
    if (storePauseCodes.has(errorCode) || !this.canAutoSave || err?.committedOnDisk) {
      out.needsReload = true;
      out.state = this.getState();
    }
    if (err?.committedOnDisk) {
      out.unconfirmed = true;
    }
    return out;
  }

  createFolder(rawName) {
    const name = String(rawName || '').trim().slice(0, 40);
    if (!name) return { ok: false, errorCode: 'WEB_FOLDER_NAME_EMPTY', error: '请输入分类名称' };
    const dup = this.data.folders.find(f => f.name.toLowerCase() === name.toLowerCase());
    if (dup) {
      return {
        ok: false,
        errorCode: 'WEB_FOLDER_EXISTS',
        folderName: dup.name,
        error: `分类「${dup.name}」已存在`,
        existingFolder: { ...dup },
      };
    }
    const folder = {
      id: makeId('wf'),
      name,
      order: this.data.folders.length,
    };
    this.data.folders.push(folder);
    try {
      this._save();
      return { ok: true, folder: { ...folder }, state: this.getState() };
    } catch (err) {
      if (!err?.committedOnDisk) this.data.folders.pop();
      return this._saveErrorResult(err, '保存分类失败');
    }
  }

  renameFolder(folderId, rawName) {
    const name = String(rawName || '').trim().slice(0, 40);
    if (!name) return { ok: false, errorCode: 'WEB_FOLDER_NAME_EMPTY', error: '分类名称不能为空' };
    const folder = this.data.folders.find(f => f.id === folderId);
    if (!folder) return { ok: false, errorCode: 'WEB_FOLDER_NOT_FOUND', error: '分类不存在' };
    const dup = this.data.folders.find(f => f.id !== folderId && f.name.toLowerCase() === name.toLowerCase());
    if (dup) {
      return { ok: false, errorCode: 'WEB_FOLDER_EXISTS', folderName: dup.name, error: `分类「${dup.name}」已存在` };
    }
    const prevName = folder.name;
    folder.name = name;
    try {
      this._save();
      return { ok: true, folder: { ...folder }, state: this.getState() };
    } catch (err) {
      if (!err?.committedOnDisk) folder.name = prevName;
      return this._saveErrorResult(err, '重命名失败');
    }
  }

  deleteFolder(folderId, migrateToFolderId = null, uncategorizedLabel = '未分类') {
    const idx = this.data.folders.findIndex(f => f.id === folderId);
    if (idx === -1) return { ok: false, errorCode: 'WEB_FOLDER_NOT_FOUND', error: '分类不存在' };
    const sourceFolder = this.data.folders[idx];
    const children = this.data.items.filter(it => it.folderId === folderId);
    const snapshot = JSON.stringify(this.data);
    try {
      if (children.length > 0) {
        if (!migrateToFolderId) {
          return {
            ok: false,
            errorCode: 'WEB_MIGRATE_REQUIRED',
            error: '非空分类删除前必须选择迁移目标分类',
            needsMigration: true,
            count: children.length,
          };
        }
        if (migrateToFolderId === folderId) {
          return { ok: false, errorCode: 'WEB_MIGRATE_SAME_FOLDER', error: '迁移目标不能是当前正在删除的分类' };
        }
        let targetFolder = this.data.folders.find(f => f.id === migrateToFolderId);
        const willCreateUncat = !targetFolder && migrateToFolderId === UNCATEGORIZED_FOLDER_ID;
        if (!targetFolder && !willCreateUncat) {
          return { ok: false, errorCode: 'WEB_TARGET_FOLDER_NOT_FOUND', error: '迁移目标分类不存在' };
        }

        // Pre-flight batch duplicate check: strictly separate target collisions vs source internal duplicates
        // without double-counting any source item.
        const targetId = willCreateUncat ? UNCATEGORIZED_FOLDER_ID : targetFolder.id;
        const targetName = willCreateUncat ? (String(uncategorizedLabel || '未分类').trim() || '未分类') : targetFolder.name;
        const targetKeyMap = new Map();
        for (const it of this.data.items) {
          if (it.folderId !== targetId) continue;
          const k = canonicalUrlKey(it.url);
          if (!targetKeyMap.has(k)) targetKeyMap.set(k, it);
        }
        const incomingSeen = new Map();
        const targetConflicts = [];
        const sourceDuplicates = [];
        const orderedChildren = children.slice().sort((a, b) => a.order - b.order);
        for (const child of orderedChildren) {
          const k = canonicalUrlKey(child.url);
          if (incomingSeen.has(k)) {
            sourceDuplicates.push({
              kind: 'source',
              canonicalKey: k,
              sourceItem: { ...child },
              existingItem: { ...incomingSeen.get(k) },
            });
          } else {
            incomingSeen.set(k, child);
            if (targetKeyMap.has(k)) {
              targetConflicts.push({
                kind: 'target',
                canonicalKey: k,
                sourceItem: { ...child },
                existingItem: { ...targetKeyMap.get(k) },
              });
            }
          }
        }
        const targetConflictCount = targetConflicts.length;
        const sourceDuplicateCount = sourceDuplicates.length;
        const conflictCount = targetConflictCount + sourceDuplicateCount;
        if (conflictCount > 0) {
          const conflictScope = (targetConflictCount > 0 && sourceDuplicateCount > 0)
            ? 'mixed'
            : (targetConflictCount > 0 ? 'target' : 'source');
          const conflicts = [...targetConflicts, ...sourceDuplicates];
          return {
            ok: false,
            conflict: true,
            errorCode: 'WEB_MIGRATE_CONFLICT',
            conflictScope,
            conflictCount,
            targetConflictCount,
            sourceDuplicateCount,
            targetConflicts,
            sourceDuplicates,
            conflicts,
            sourceFolderId: sourceFolder.id,
            sourceFolderName: sourceFolder.name,
            targetFolderId: targetId,
            targetFolderName: targetName,
            error: conflictScope === 'source'
              ? `原分类中有 ${sourceDuplicateCount} 处重复网址，请先处理重复项再迁移`
              : conflictScope === 'mixed'
                ? `目标分类中已有 ${targetConflictCount} 个相同网址，且原分类内有 ${sourceDuplicateCount} 处重复网址，已暂停迁移`
                : `目标分类中已有 ${targetConflictCount} 个相同网址，已暂停迁移`,
          };
        }

        if (willCreateUncat) {
          targetFolder = this._ensureUncategorizedFolder(uncategorizedLabel);
        }
        const existingCount = this.data.items.filter(it => it.folderId === targetFolder.id).length;
        const now = Date.now();
        orderedChildren.forEach((it, i) => {
          it.folderId = targetFolder.id;
          it.order = existingCount + i;
          it.updatedAt = now;
        });
      }
      this.data.folders = this.data.folders.filter(f => f.id !== folderId);
      this.data.folders.forEach((f, i) => { f.order = i; });
      this._save();
      return { ok: true, movedCount: children.length, state: this.getState() };
    } catch (err) {
      if (!err?.committedOnDisk) this.data = JSON.parse(snapshot);
      return this._saveErrorResult(err, '删除分类失败');
    }
  }

  reorderFolders(orderedIds) {
    if (!Array.isArray(orderedIds) || !orderedIds.length) {
      return { ok: false, errorCode: 'WEB_INVALID_ORDER', error: '排序参数无效' };
    }
    const snapshot = JSON.stringify(this.data);
    const byId = new Map(this.data.folders.map(f => [f.id, f]));
    const next = [];
    const seen = new Set();
    for (const id of orderedIds) {
      const f = byId.get(id);
      if (f && !seen.has(id)) { seen.add(id); next.push(f); }
    }
    for (const f of this.data.folders) {
      if (!seen.has(f.id)) next.push(f);
    }
    next.forEach((f, i) => { f.order = i; });
    this.data.folders = next;
    try {
      this._save();
      return { ok: true, state: this.getState() };
    } catch (err) {
      if (!err?.committedOnDisk) this.data = JSON.parse(snapshot);
      return this._saveErrorResult(err, '排序保存失败');
    }
  }

  saveItem(payload = {}, nativeImage = null) {
    const norm = normalizeWebsiteUrl(payload.url);
    if (!norm.ok) return { ok: false, errorCode: norm.errorCode || 'WEB_URL_INVALID', error: norm.error };

    const editId = payload.id ? String(payload.id) : '';
    const existingEdit = editId ? this.data.items.find(it => it.id === editId) : null;
    if (editId && !existingEdit) return { ok: false, errorCode: 'WEB_ITEM_NOT_FOUND', error: '收藏条目不存在' };

    const snapshot = JSON.stringify(this.data);
    try {
      let folderId = String(payload.folderId || '').trim();
      const newFolderName = String(payload.newFolderName || '').trim().slice(0, 40);
      if (newFolderName) {
        const dupF = this.data.folders.find(f => f.name.toLowerCase() === newFolderName.toLowerCase());
        if (dupF) {
          folderId = dupF.id;
        } else {
          const created = { id: makeId('wf'), name: newFolderName, order: this.data.folders.length };
          this.data.folders.push(created);
          folderId = created.id;
        }
      } else if (!folderId || !this.data.folders.some(f => f.id === folderId)) {
        const uncat = this._ensureUncategorizedFolder(payload.uncategorizedLabel || '未分类');
        folderId = uncat.id;
      }

      // Duplicate check strictly within the SAME folder (different paths/params/anchors remain distinct).
      // If editing an already-existing legacy duplicate without changing its folder or canonical URL,
      // allow renaming / changing icon so the user can distinguish or resolve legacy duplicates.
      const cmpKey = canonicalUrlKey(norm.url);
      const isMetadataOnlyEdit = !!(
        existingEdit &&
        existingEdit.folderId === folderId &&
        canonicalUrlKey(existingEdit.url) === cmpKey
      );
      if (!isMetadataOnlyEdit) {
        const dupItem = this.data.items.find(
          it => it.folderId === folderId && it.id !== editId && canonicalUrlKey(it.url) === cmpKey
        );
        if (dupItem) {
          this.data = JSON.parse(snapshot);
          return {
            ok: false,
            duplicate: true,
            errorCode: 'WEB_DUP_URL',
            error: '该分类下已收藏此网址',
            existingItem: { ...dupItem },
          };
        }
      }

      const rawTitle = String(payload.title || '').trim().slice(0, 80);
      const title = rawTitle || norm.hostname.replace(/^www\./i, '');
      const iconSource = payload.iconSource === 'custom' || payload.iconSource === 'auto' ? payload.iconSource : 'default';
      let iconKey = existingEdit ? existingEdit.iconKey : '';
      const prevIconKey = iconKey;

      if (iconSource === 'default') {
        iconKey = '';
      } else if (typeof payload.iconPngBase64 === 'string' && payload.iconPngBase64.length > 0) {
        const rawBuf = Buffer.from(payload.iconPngBase64, 'base64');
        const safePng = nativeImage ? decodeToSafeIconPng(rawBuf, nativeImage) : rawBuf;
        if (safePng && safePng.length > 0) {
          iconKey = this._writeIconPng(safePng);
        } else {
          iconKey = '';
        }
      }

      const now = Date.now();
      let savedItem;
      if (existingEdit) {
        const folderChanged = existingEdit.folderId !== folderId;
        existingEdit.folderId = folderId;
        existingEdit.title = title;
        existingEdit.url = norm.url;
        existingEdit.iconKey = iconKey;
        existingEdit.iconSource = iconKey ? iconSource : 'default';
        existingEdit.updatedAt = now;
        if (folderChanged) {
          const inTarget = this.data.items.filter(it => it.folderId === folderId && it.id !== existingEdit.id);
          existingEdit.order = inTarget.length;
        }
        savedItem = { ...existingEdit };
      } else {
        const inFolder = this.data.items.filter(it => it.folderId === folderId);
        const item = {
          id: makeId('ws'),
          folderId,
          title,
          url: norm.url,
          iconKey,
          iconSource: iconKey ? iconSource : 'default',
          order: inFolder.length,
          createdAt: now,
          updatedAt: now,
        };
        this.data.items.push(item);
        savedItem = { ...item };
      }

      this._save();
      if (prevIconKey && prevIconKey !== iconKey) {
        this._gcUnusedIcon(prevIconKey);
      }
      return { ok: true, item: savedItem, state: this.getState() };
    } catch (err) {
      if (!err?.committedOnDisk) this.data = JSON.parse(snapshot);
      return this._saveErrorResult(err, '保存收藏失败');
    }
  }

  deleteItem(itemId) {
    const idx = this.data.items.findIndex(it => it.id === itemId);
    if (idx === -1) return { ok: false, errorCode: 'WEB_ITEM_NOT_FOUND', error: '收藏条目不存在' };
    const snapshot = JSON.stringify(this.data);
    const removed = this.data.items[idx];
    try {
      this.data.items.splice(idx, 1);
      const siblings = this.data.items.filter(it => it.folderId === removed.folderId).sort((a, b) => a.order - b.order);
      siblings.forEach((it, i) => { it.order = i; });
      this._save();
      if (removed.iconKey) this._gcUnusedIcon(removed.iconKey);
      return { ok: true, state: this.getState() };
    } catch (err) {
      if (!err?.committedOnDisk) this.data = JSON.parse(snapshot);
      return this._saveErrorResult(err, '删除收藏失败');
    }
  }

  moveItem(itemId, targetFolderId, targetIndex = -1) {
    const item = this.data.items.find(it => it.id === itemId);
    if (!item) return { ok: false, errorCode: 'WEB_ITEM_NOT_FOUND', error: '收藏条目不存在' };
    if (!this.data.folders.some(f => f.id === targetFolderId)) {
      return { ok: false, errorCode: 'WEB_TARGET_FOLDER_NOT_FOUND', error: '目标分类不存在' };
    }
    // Check duplicate in target folder
    if (item.folderId !== targetFolderId) {
      const cmpKey = canonicalUrlKey(item.url);
      const dup = this.data.items.find(
        it => it.folderId === targetFolderId && it.id !== item.id && canonicalUrlKey(it.url) === cmpKey
      );
      if (dup) {
        return {
          ok: false,
          duplicate: true,
          errorCode: 'WEB_DUP_URL_TARGET',
          error: '目标分类中已收藏相同网址',
          existingItem: { ...dup },
        };
      }
    }
    const snapshot = JSON.stringify(this.data);
    try {
      const oldFolderId = item.folderId;
      item.folderId = targetFolderId;
      item.updatedAt = Date.now();
      const targetList = this.data.items
        .filter(it => it.folderId === targetFolderId && it.id !== item.id)
        .sort((a, b) => a.order - b.order);
      const insertAt = (Number.isInteger(targetIndex) && targetIndex >= 0 && targetIndex <= targetList.length)
        ? targetIndex
        : targetList.length;
      targetList.splice(insertAt, 0, item);
      targetList.forEach((it, i) => { it.order = i; });
      if (oldFolderId !== targetFolderId) {
        this.data.items
          .filter(it => it.folderId === oldFolderId)
          .sort((a, b) => a.order - b.order)
          .forEach((it, i) => { it.order = i; });
      }
      this._save();
      return { ok: true, item: { ...item }, state: this.getState() };
    } catch (err) {
      if (!err?.committedOnDisk) this.data = JSON.parse(snapshot);
      return this._saveErrorResult(err, '移动失败');
    }
  }

  reorderItems(folderId, orderedIds) {
    if (!Array.isArray(orderedIds) || !orderedIds.length) {
      return { ok: false, errorCode: 'WEB_INVALID_ORDER', error: '排序参数无效' };
    }
    const inFolder = this.data.items.filter(it => it.folderId === folderId);
    const byId = new Map(inFolder.map(it => [it.id, it]));
    const ordered = [];
    const seen = new Set();
    for (const id of orderedIds) {
      const it = byId.get(id);
      if (it && !seen.has(id)) { seen.add(id); ordered.push(it); }
    }
    for (const it of inFolder) {
      if (!seen.has(it.id)) ordered.push(it);
    }
    const snapshot = JSON.stringify(this.data);
    try {
      ordered.forEach((it, i) => { it.order = i; });
      this._save();
      return { ok: true, state: this.getState() };
    } catch (err) {
      if (!err?.committedOnDisk) this.data = JSON.parse(snapshot);
      return this._saveErrorResult(err, '排序保存失败');
    }
  }
}

module.exports = {
  UNCATEGORIZED_FOLDER_ID,
  WebsiteStore,
  normalizeWebsiteUrl,
  canonicalUrlKey,
  isPrivateIp,
  isPrivateOrLocalHostname,
  decodeToSafeIconPng,
  fetchSiteMetadata,
};
