import { launchHeadless } from './browser.js';
import { fetchText } from './http.js';
import { htmlToText } from './util.js';

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const ATS_URL_RE = /https?:(?:\\?\/){2}[^\s"'<>()\\]*?(?:greenhouse\.io|lever\.co|ashbyhq\.com|smartrecruiters\.com|workable\.com|recruitee\.com|myworkdayjobs\.com|darwinbox\.(?:com|in)|zohorecruit\.(?:com|in))[^\s"'<>()]*/gi;
const REMOTE_RE = /\b(remote|work from home|wfh|anywhere)\b/i;
const ANTI_BOT_RE = /\b(confirm you are human|verify you are human|just a moment|attention required|access denied|captcha|cloudflare|bot protection)\b/i;
const NAV_TEXT_RE = /^(careers?|jobs?|openings?|current openings|open positions|view (all )?jobs|see (all )?jobs|join us|life at|about|home|sign in|log in|login|register|apply|privacy|terms|cookie|benefits|diversity|engineering|sales|marketing|support|all|next|previous|more|\d+)$/i;
const BAD_HREF_RE = /(linkedin\.com|twitter\.com|x\.com|facebook\.com|instagram\.com|youtube\.com|github\.com|mailto:|tel:|javascript:|\.(pdf|png|jpg|jpeg|svg|css|js)(\?|$)|\/(privacy|terms|cookie|login|signin|sign-in|signup|register|about|blog|news|press|culture|benefits)(\/|$))/i;
const JOB_HREF_RE = /(\/jobs?\/|\/careers?\/.*\/|\/positions?\/|\/openings?\/|\/vacanc|\/roles?\/|\/requisition|job[_-]?id=|gh_jid=|posting|allJobs)/i;

let sharedBrowser = null;
let browserPromise = null;
let activePages = 0;
const waiters = [];
const MAX_CONCURRENT_PAGES = 3;

async function getPortalBrowser() {
  if (sharedBrowser?.isConnected()) return sharedBrowser;
  browserPromise ??= launchHeadless().then((b) => {
    sharedBrowser = b;
    return b;
  }).catch((err) => {
    browserPromise = null;
    throw err;
  });
  return browserPromise;
}

async function withPortalPage(fn) {
  if (activePages >= MAX_CONCURRENT_PAGES) await new Promise((r) => waiters.push(r));
  activePages++;
  let context, page;
  try {
    const browser = await getPortalBrowser();
    context = await browser.newContext({ userAgent: BROWSER_UA, viewport: { width: 1280, height: 900 } });
    page = await context.newPage();
    return await fn(page);
  } finally {
    await page?.close().catch(() => {});
    await context?.close().catch(() => {});
    activePages--;
    const next = waiters.shift();
    if (next) next();
  }
}

export async function closePortalBrowser() {
  const b = sharedBrowser ?? (browserPromise ? await browserPromise.catch(() => null) : null);
  sharedBrowser = null;
  browserPromise = null;
  if (b) await b.close().catch(() => {});
}

export function isAntiBotPage(title, text) {
  return ANTI_BOT_RE.test(`${title ?? ''}\n${String(text ?? '').slice(0, 1500)}`);
}

const toIso = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

const absUrl = (href, base) => {
  if (!href) return '';
  try { return new URL(String(href), base).href; } catch { return ''; }
};

function locString(v) {
  if (!v) return '';
  if (typeof v === 'string') return v.trim();
  if (Array.isArray(v)) return v.map(locString).filter(Boolean).join(' / ');
  if (typeof v === 'object') {
    if (v.address) return locString(v.address);
    return [v.name, v.city, v.addressLocality, v.state, v.addressRegion, v.country, v.addressCountry].filter((x) => typeof x === 'string' && x.trim()).join(', ');
  }
  return '';
}

function findJobArrays(node, depth = 0, out = []) {
  if (!node || typeof node !== 'object' || depth > 5) return out;
  if (Array.isArray(node)) {
    if (node.length >= 1 && node.length <= 5000 && typeof node[0] === 'object' && node[0] !== null) {
      const sample = node[0];
      const hasTitle = typeof (sample.title ?? sample.jobTitle ?? sample.name ?? sample.position ?? sample.Job_Opening_Name) === 'string';
      const hasJobHint = Boolean(sample.location ?? sample.city ?? sample.country ?? sample.applyUrl ?? sample.url ?? sample.jobUrl ?? sample.slug ?? sample.department ?? sample.Job_Opening_Name ?? sample.job_id);
      if (hasTitle && hasJobHint) out.push(node);
    }
    return out;
  }
  for (const v of Object.values(node)) findJobArrays(v, depth + 1, out);
  return out;
}

/** Extract job objects from a portal's JSON API response payload. */
export function extractJobsFromJson(data, pageUrl) {
  const out = [];
  const seen = new Set();
  for (const arr of findJobArrays(data)) {
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue;
      if (String(item.status ?? '').toUpperCase() === 'NOT_PUBLISHED') continue;
      const title = String(item.title ?? item.jobTitle ?? item.Job_Opening_Name ?? item.name ?? item.position ?? '').trim();
      if (!title || title.length < 3 || title.length > 180) continue;
      const rawUrl = item.applyUrl ?? item.apply_url ?? item.jobUrl ?? item.url ?? item.hostedUrl ?? item.slug ?? '';
      const id = String((item.id ?? item.jobId ?? item.job_id ?? item.reqId ?? item.shortcode ?? rawUrl) || title);
      const url = absUrl(rawUrl, pageUrl) || pageUrl;
      const key = `${title.toLowerCase()}|${url}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const location = locString(item.location ?? item.locations ?? item.city ?? item.City ?? item.country ?? item.Country);
      const desc = htmlToText(item.description ?? item.jobDescription ?? item.Job_Description ?? item.content ?? '');
      out.push({
        id, title, location,
        remote: item.remote === true || item.isRemote === true || item.Remote_Job === true || REMOTE_RE.test(location),
        url, applyUrl: url, description: desc,
        postedAt: toIso(item.postedAt ?? item.posted_at ?? item.createdAt ?? item.created_at ?? item.publishedAt ?? item.datePosted),
        department: String(item.department ?? item.Department ?? item.team ?? '').trim(),
      });
    }
  }
  return out;
}

/** Extract Schema.org JobPosting entries from JSON-LD blocks. */
export function extractJobsFromJsonLd(ldStrings, pageUrl) {
  const out = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const x of node) walk(x); return; }
    if (node['@graph']) walk(node['@graph']);
    const type = Array.isArray(node['@type']) ? node['@type'].join(' ') : String(node['@type'] ?? '');
    if (/JobPosting/i.test(type) && node.title) {
      const url = absUrl(node.url ?? node.sameAs, pageUrl) || pageUrl;
      const location = locString(node.jobLocation);
      out.push({
        id: String(node.identifier?.value ?? node.identifier ?? url ?? node.title),
        title: String(node.title).trim(),
        location,
        remote: /TELECOMMUTE/i.test(String(node.jobLocationType ?? '')) || REMOTE_RE.test(location),
        url, applyUrl: url,
        description: htmlToText(node.description ?? ''),
        postedAt: toIso(node.datePosted),
        department: String(node.occupationalCategory ?? node.industry ?? '').trim(),
      });
    }
  };
  for (const s of ldStrings ?? []) {
    try { walk(JSON.parse(s)); } catch { /* malformed JSON-LD */ }
  }
  return out;
}

function dedupeJobs(jobs) {
  const out = [];
  const seen = new Set();
  for (const j of jobs) {
    const k = `${j.title.toLowerCase()}|${j.url}`;
    if (!seen.has(k)) { seen.add(k); out.push(j); }
  }
  return out;
}

async function scrapeCurrentPage(page, apiPayloads, rawAtsUrls) {
  const dom = await page.evaluate(() => {
    const ld = [...document.querySelectorAll('script[type="application/ld+json"]')].map((s) => s.textContent);
    const links = [...document.querySelectorAll('a[href], iframe[src]')].map((el) => {
      const href = el.href || el.src || '';
      const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
      const box = el.closest('li, tr, article, [class*="job" i], [class*="role" i], [class*="opening" i], [class*="position" i], [class*="career" i], div');
      const cardText = box ? (box.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 260) : '';
      return { href, text, cardText, tag: el.tagName };
    });
    return {
      url: location.href,
      title: document.title,
      bodyText: (document.body?.innerText || '').slice(0, 4000),
      html: document.documentElement?.outerHTML?.slice(0, 350000) ?? '',
      ld,
      links,
    };
  });

  if (isAntiBotPage(dom.title, dom.bodyText)) return { blocked: true, atsUrls: [], jobs: [], links: [], url: dom.url, title: dom.title };

  const atsSet = new Set(rawAtsUrls);
  for (const m of `${dom.url} ${dom.html}`.matchAll(ATS_URL_RE)) atsSet.add(m[0].replace(/\\\//g, '/').replace(/&amp;/g, '&'));
  for (const l of dom.links) if (ATS_URL_RE.test(l.href)) atsSet.add(l.href);

  const ldJobs = extractJobsFromJsonLd(dom.ld, dom.url);
  const jsonJobs = apiPayloads.flatMap((p) => extractJobsFromJson(p, dom.url));

  const domJobs = [];
  for (const l of dom.links) {
    if (l.tag !== 'A' || !l.href || BAD_HREF_RE.test(l.href)) continue;
    if (!JOB_HREF_RE.test(l.href)) continue;
    // Ignore same-page anchor links (except SPA hash-router URLs like #/jobs/123).
    if (!/#\//.test(l.href) && l.href.split('#')[0].replace(/\/+$/, '') === dom.url.split('#')[0].replace(/\/+$/, '')) continue;
    const title = l.text.split('\n')[0].trim();
    if (title.length < 4 || title.length > 130 || NAV_TEXT_RE.test(title)) continue;
    const extra = l.cardText.replace(title, ' ').replace(/\s+/g, ' ').trim();
    const locMatch = /(Remote[^·|•\n]{0,40}|Bengaluru|Bangalore|Hyderabad|Pune|Gurugram|Gurgaon|Noida|Mumbai|Chennai|Delhi|India|United States|USA|UK|United Kingdom|Europe|Singapore|Global|Anywhere)/i.exec(extra);
    const location = locMatch ? locMatch[0].trim() : '';
    domJobs.push({
      id: l.href.replace(/^https?:\/\//, '').slice(-80),
      title, location,
      remote: REMOTE_RE.test(`${title} ${extra}`),
      url: l.href, applyUrl: l.href,
      description: '', postedAt: null, department: '',
    });
  }

  // Prefer structured JSON / JSON-LD when it yielded multiple jobs; fall back to DOM job links.
  const jobs = dedupeJobs(jsonJobs.length >= ldJobs.length && jsonJobs.length ? jsonJobs : ldJobs.length ? ldJobs : domJobs);
  return { blocked: false, atsUrls: [...atsSet], jobs, links: dom.links, url: dom.url, title: dom.title };
}

/**
 * Open a real careers page in headless Chromium, capture hidden ATS calls/links, and extract job
 * listings (following an "open positions / view jobs" link once when landing on an intro page).
 */
export async function inspectPortal(url) {
  return withPortalPage(async (page) => {
    const apiPayloads = [];
    const rawAtsUrls = new Set();
    page.on('request', (req) => {
      const ru = req.url();
      if (ATS_URL_RE.test(ru)) rawAtsUrls.add(ru);
    });
    page.on('response', async (res) => {
      try {
        const ct = res.headers()['content-type'] || '';
        if (!ct.includes('json') || res.status() !== 200) return;
        if (/google|gtm|facebook|segment|cookie|onetrust|analytics/i.test(res.url())) return;
        const txt = await res.text();
        if (txt.length > 80 && txt.length < 2_500_000) apiPayloads.push(JSON.parse(txt));
      } catch { /* ignore non-JSON or aborted */ }
    });

    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25000 });
    await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {});
    await page.waitForTimeout(1500);

    let snap = await scrapeCurrentPage(page, apiPayloads, rawAtsUrls);
    if (snap.blocked) return snap;

    // If this page is a careers landing page with few/no jobs, follow a prominent "open jobs" link once.
    if (snap.jobs.length < 3 && !snap.atsUrls.length) {
      const host = (() => { try { return new URL(snap.url).hostname.split('.').slice(-2).join('.'); } catch { return ''; } })();
      const next = snap.links.find((l) => {
        if (l.tag !== 'A' || !l.href || l.href.split('#')[0] === snap.url.split('#')[0] || BAD_HREF_RE.test(l.href)) return false;
        if (!/openings|all-jobs|alljobs|job-openings|search.*jobs|view.*jobs|open.*positions|open.*roles|vacancies/i.test(`${l.text} ${l.href}`)) return false;
        try { return !host || new URL(l.href).hostname.endsWith(host) || ATS_URL_RE.test(l.href); } catch { return false; }
      });
      if (next) {
        apiPayloads.length = 0;
        await page.goto(next.href, { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
        await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {});
        await page.waitForTimeout(1500);
        const deeper = await scrapeCurrentPage(page, apiPayloads, rawAtsUrls);
        if (!deeper.blocked && (deeper.jobs.length >= snap.jobs.length || deeper.atsUrls.length)) snap = deeper;
      }
    }
    return snap;
  });
}

/** Fetch the full job description from a custom career-portal posting URL. */
export async function describePortalJob(url) {
  const staticPage = await fetchText(url, { timeoutMs: 12000, userAgent: BROWSER_UA });
  if (staticPage?.ok) {
    const ld = [...staticPage.text.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
    const fromLd = extractJobsFromJsonLd(ld, url).find((j) => j.description.length >= 200);
    if (fromLd) return fromLd.description.slice(0, 12000);
    const plain = htmlToText(staticPage.text);
    if (plain.length >= 400 && !isAntiBotPage('', plain)) return plain.slice(0, 12000);
  }
  return withPortalPage(async (page) => {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25000 });
    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(1000);
    const text = await page.evaluate(() => {
      const main = document.querySelector('main, article, [role="main"], [class*="description" i], [class*="job-detail" i]') ?? document.body;
      return (main?.innerText ?? '').replace(/\s+\n/g, '\n').trim();
    });
    if (isAntiBotPage('', text)) return '';
    return text.slice(0, 12000);
  }).catch(() => '');
}
