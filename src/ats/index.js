import { fetchJson, fetchText, isNotFound } from '../http.js';
import { htmlToText, norm, squash } from '../util.js';
import { inspectPortal, describePortalJob } from '../portal.js';

// Companies' own careers sites (unlike the job-board APIs) refuse unknown clients.
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';

/**
 * One adapter per applicant-tracking system. Each exposes:
 *   fromUrl(url)   -> board id if the URL belongs to this ATS, else null
 *   list(board)    -> { name, jobs[] } or null when the board does not exist
 *   describe(job)  -> full description text (only when list() does not already include it)
 * A job is { id, title, location, remote, url, applyUrl, description, postedAt, department }.
 *
 * `apply` says how far the tool may go on that system:
 *   auto     - single-page form; can be filled and (if you allow it) submitted
 *   assisted - form is filled where possible, but you always press submit yourself
 *   manual   - needs an account / multi-step wizard; the tool opens the page and hands you the documents
 */
const toIso = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};
const REMOTE_RE = /\b(remote|work from home|wfh|anywhere)\b/i;

export const greenhouse = {
  id: 'greenhouse', apply: 'auto',
  fromUrl(u) {
    if (!/^(?:job-boards|boards)(?:\.eu)?\.greenhouse\.io$/.test(u.hostname)) return null;
    const q = u.searchParams.get('for');
    if (q) return q;
    const first = u.pathname.split('/').filter(Boolean)[0];
    return first && first !== 'embed' ? first : null;
  },
  async list(board) {
    let data;
    try {
      data = await fetchJson(`https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(board)}/jobs?content=true`);
    } catch (err) { if (isNotFound(err)) return null; throw err; }
    let name = board;
    try { name = (await fetchJson(`https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(board)}`)).name ?? board; } catch { /* name is only used for verification */ }
    return {
      name,
      jobs: (data.jobs ?? []).map((j) => ({
        id: String(j.id), title: j.title ?? '', location: j.location?.name ?? '',
        remote: REMOTE_RE.test(j.location?.name ?? ''),
        url: j.absolute_url ?? `https://job-boards.greenhouse.io/${board}/jobs/${j.id}`,
        applyUrl: `https://job-boards.greenhouse.io/${board}/jobs/${j.id}`,
        altApplyUrl: `https://boards.greenhouse.io/embed/job_app?for=${board}&token=${j.id}`,
        description: htmlToText(j.content), postedAt: toIso(j.first_published ?? j.updated_at),
        department: (j.departments ?? []).map((d) => d.name).join(', '),
      })),
    };
  },
};

function leverAdapter(id, apiHost, siteHost) {
  return {
    id, apply: 'auto',
    fromUrl(u) { return u.hostname === siteHost ? (/^\/([\w.-]+)/.exec(u.pathname)?.[1] ?? null) : null; },
    async list(board) {
      let data;
      try { data = await fetchJson(`https://${apiHost}/v0/postings/${encodeURIComponent(board)}?mode=json`); }
      catch (err) { if (isNotFound(err)) return null; throw err; }
      if (!Array.isArray(data)) return null;
      return {
        name: board,
        jobs: data.map((j) => {
          const loc = [j.categories?.location, ...(j.categories?.allLocations ?? [])].filter(Boolean);
          const location = [...new Set(loc)].join(' / ');
          const lists = (j.lists ?? []).map((l) => `${l.text}\n${htmlToText(l.content)}`).join('\n\n');
          return {
            id: String(j.id), title: j.text ?? '', location,
            remote: /remote/i.test(j.workplaceType ?? '') || REMOTE_RE.test(location),
            url: j.hostedUrl, applyUrl: j.applyUrl ?? `${j.hostedUrl}/apply`,
            description: [j.descriptionPlain ?? htmlToText(j.description), lists, j.additionalPlain ?? htmlToText(j.additional)].filter(Boolean).join('\n\n'),
            postedAt: toIso(j.createdAt), department: [j.categories?.department, j.categories?.team].filter(Boolean).join(', '),
          };
        }),
      };
    },
  };
}
export const lever = leverAdapter('lever', 'api.lever.co', 'jobs.lever.co');
export const leverEu = leverAdapter('lever-eu', 'api.eu.lever.co', 'jobs.eu.lever.co');

export const ashby = {
  id: 'ashby', apply: 'auto',
  fromUrl(u) { return u.hostname === 'jobs.ashbyhq.com' ? (/^\/([^/]+)/.exec(u.pathname)?.[1] ? decodeURIComponent(/^\/([^/]+)/.exec(u.pathname)[1]) : null) : null; },
  async list(board) {
    let data;
    try { data = await fetchJson(`https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(board)}`); }
    catch (err) { if (isNotFound(err)) return null; throw err; }
    if (!Array.isArray(data?.jobs)) return null;
    return {
      name: board,
      jobs: data.jobs.filter((j) => j.isListed !== false).map((j) => {
        const location = [j.location, ...(j.secondaryLocations ?? []).map((s) => s.location)].filter(Boolean).join(' / ');
        return {
          id: String(j.id), title: j.title ?? '', location, remote: j.isRemote === true || REMOTE_RE.test(location),
          url: j.jobUrl, applyUrl: j.applyUrl ?? `${j.jobUrl}/application`,
          description: j.descriptionPlain ?? htmlToText(j.descriptionHtml), postedAt: toIso(j.publishedAt),
          department: [j.department, j.team].filter(Boolean).join(', '),
        };
      }),
    };
  },
};

export const smartrecruiters = {
  id: 'smartrecruiters', apply: 'assisted',
  fromUrl(u) { return /^(jobs|careers)\.smartrecruiters\.com$/.test(u.hostname) ? (/^\/([^/]+)/.exec(u.pathname)?.[1] ?? null) : null; },
  async list(board) {
    const jobs = [];
    for (let offset = 0; offset < 2000; offset += 100) {
      let page;
      try { page = await fetchJson(`https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(board)}/postings?limit=100&offset=${offset}`); }
      catch (err) { if (isNotFound(err)) return null; throw err; }
      const content = page.content ?? [];
      for (const j of content) {
        const l = j.location ?? {};
        const location = l.fullLocation ?? [l.city, l.region, l.country?.toUpperCase?.()].filter(Boolean).join(', ');
        jobs.push({
          id: String(j.id), title: j.name ?? '', location, remote: l.remote === true || REMOTE_RE.test(location),
          url: `https://jobs.smartrecruiters.com/${board}/${j.id}`, applyUrl: `https://jobs.smartrecruiters.com/${board}/${j.id}`,
          description: '', detailUrl: `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(board)}/postings/${j.id}`,
          postedAt: toIso(j.releasedDate), department: j.department?.label ?? '', companyName: j.company?.name,
        });
      }
      if (content.length < 100 || jobs.length >= (page.totalFound ?? 0)) break;
    }
    // This API answers 200 with zero postings for ids that do not exist, so "empty" means "not found".
    if (!jobs.length) return null;
    return { name: jobs[0].companyName ?? board, jobs };
  },
  async describe(job) {
    const d = await fetchJson(job.detailUrl);
    const s = d.jobAd?.sections ?? {};
    return ['companyDescription', 'jobDescription', 'qualifications', 'additionalInformation']
      .map((k) => (s[k]?.text ? `${s[k].title ?? ''}\n${htmlToText(s[k].text)}` : '')).filter(Boolean).join('\n\n');
  },
};

export const workable = {
  id: 'workable', apply: 'assisted',
  fromUrl(u) { return u.hostname === 'apply.workable.com' ? (/^\/([^/]+)/.exec(u.pathname)?.[1] ?? null) : null; },
  async list(board) {
    let data;
    try { data = await fetchJson(`https://apply.workable.com/api/v1/widget/accounts/${encodeURIComponent(board)}?details=true`); }
    catch (err) { if (isNotFound(err)) return null; throw err; }
    if (!Array.isArray(data?.jobs)) return null;
    return {
      name: data.name ?? board,
      jobs: data.jobs.map((j) => {
        const location = [j.city, j.state, j.country].filter(Boolean).join(', ');
        return {
          id: String(j.shortcode ?? j.id), title: j.title ?? '', location, remote: j.telecommuting === true || REMOTE_RE.test(location),
          url: j.url ?? j.shortlink, applyUrl: j.application_url ?? j.url,
          description: htmlToText(j.description), postedAt: toIso(j.published_on ?? j.created_at), department: j.department ?? '',
        };
      }),
    };
  },
};

export const recruitee = {
  id: 'recruitee', apply: 'assisted',
  fromUrl(u) { return /^([\w-]+)\.recruitee\.com$/.exec(u.hostname)?.[1] ?? null; },
  async list(board) {
    let data;
    try { data = await fetchJson(`https://${encodeURIComponent(board)}.recruitee.com/api/offers/`); }
    catch (err) { if (isNotFound(err)) return null; throw err; }
    if (!Array.isArray(data?.offers)) return null;
    return {
      name: data.offers[0]?.company_name ?? board,
      jobs: data.offers.map((j) => ({
        id: String(j.id), title: j.title ?? '', location: j.location ?? [j.city, j.country].filter(Boolean).join(', '),
        remote: j.remote === true || REMOTE_RE.test(j.location ?? ''),
        url: j.careers_url, applyUrl: j.careers_apply_url ?? j.careers_url,
        description: [htmlToText(j.description), htmlToText(j.requirements)].filter(Boolean).join('\n\n'),
        postedAt: toIso(j.published_at ?? j.created_at), department: j.department ?? '',
      })),
    };
  },
};

export const workday = {
  id: 'workday', apply: 'manual',
  // board id is "host|tenant|site" or "host|tenant|site|search text", e.g. "acme.wd5.myworkdayjobs.com|acme|External|India".
  // The search text comes from a ?q= in the careers link; big employers list thousands of jobs worldwide,
  // so "?q=India" is what makes the Indian ones reachable within the page limit.
  fromUrl(u) {
    const m = /^([\w-]+)\.(wd\d+)\.myworkdayjobs\.com$/.exec(u.hostname);
    if (!m) return null;
    const parts = u.pathname.split('/').filter(Boolean).filter((p) => !/^[a-z]{2}-[A-Z]{2}$/.test(p));
    if (!parts[0]) return null;
    const q = (u.searchParams.get('q') ?? '').replace(/\|/g, ' ').trim();
    return `${u.hostname}|${m[1]}|${parts[0]}${q ? `|${q}` : ''}`;
  },
  async list(board) {
    const [host, tenant, site, searchText = ''] = board.split('|');
    const jobs = [];
    let total = 0;
    for (let offset = 0; offset < 1000; offset += 20) {
      let page;
      try {
        page = await fetchJson(`https://${host}/wday/cxs/${tenant}/${site}/jobs`, { method: 'POST', body: { appliedFacets: {}, limit: 20, offset, searchText } });
      } catch (err) { if (isNotFound(err)) return null; throw err; }
      const posts = page.jobPostings ?? [];
      for (const j of posts) {
        if (!j.externalPath) continue;
        jobs.push({
          id: j.bulletFields?.[0] ?? j.externalPath, title: j.title ?? '', location: j.locationsText ?? '',
          remote: REMOTE_RE.test(`${j.locationsText ?? ''} ${j.remoteType ?? ''}`),
          url: `https://${host}/${site}${j.externalPath}`, applyUrl: `https://${host}/${site}${j.externalPath}`,
          description: '', detailUrl: `https://${host}/wday/cxs/${tenant}/${site}${j.externalPath}`,
          postedAt: null, postedText: j.postedOn ?? '', department: '',
        });
      }
      // Workday reports the total on the first page only (later pages say 0).
      total = Math.max(total, page.total ?? 0);
      if (posts.length < 20 || jobs.length >= total) break;
    }
    return { name: tenant, jobs };
  },
  async describe(job) {
    const d = await fetchJson(job.detailUrl);
    return htmlToText(d.jobPostingInfo?.jobDescription);
  },
};

/** amazon.jobs: Amazon's own careers site has a public JSON search. Board id is the location query, e.g. "India". */
export const amazon = {
  id: 'amazon', apply: 'manual',
  fromUrl(u) {
    if (!/(^|\.)amazon\.jobs$/.test(u.hostname)) return null;
    return u.searchParams.get('loc_query') || u.searchParams.get('country') || 'India';
  },
  async list(board) {
    const jobs = [];
    for (let offset = 0; offset < 2000; offset += 100) {
      // loc_query alone is only a ranking hint; the country code is what actually filters.
      const country = /^india$/i.test(board) ? { country: 'IND' } : {};
      const q = new URLSearchParams({ loc_query: board, ...country, result_limit: '100', offset: String(offset), sort: 'recent' });
      let page;
      try { page = await fetchJson(`https://www.amazon.jobs/en/search.json?${q}`, { headers: { 'user-agent': BROWSER_UA } }); }
      catch (err) { if (isNotFound(err)) return null; throw err; }
      const posts = page.jobs ?? [];
      for (const j of posts) {
        const location = j.normalized_location ?? j.location ?? [j.city, j.country_code].filter(Boolean).join(', ');
        const url = `https://www.amazon.jobs${j.job_path}`;
        jobs.push({
          id: String(j.id_icims ?? j.id), title: j.title ?? '', location, remote: REMOTE_RE.test(location),
          url, applyUrl: url,
          description: [htmlToText(j.description), `Basic qualifications\n${htmlToText(j.basic_qualifications)}`, `Preferred qualifications\n${htmlToText(j.preferred_qualifications)}`].join('\n\n'),
          postedAt: toIso(j.posted_date), department: j.job_category ?? '', companyName: j.company_name,
        });
      }
      if (posts.length < 100 || jobs.length >= (page.hits ?? 0)) break;
    }
    return { name: 'Amazon', jobs };
  },
};

/** Parse the JSON array that follows `data:` inside Google's AF_initDataCallback({key: 'ds:1', ...}). */
export function googleJobsData(html) {
  const i = html.indexOf("AF_initDataCallback({key: 'ds:1'");
  if (i < 0) return null;
  const start = html.indexOf('data:', i) + 5;
  let depth = 0, j = start;
  for (; j < html.length; j++) {
    const c = html[j];
    if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') { depth--; if (!depth) break; }
    else if (c === '"') { j++; while (j < html.length && html[j] !== '"') { if (html[j] === '\\') j++; j++; } }
  }
  try { return JSON.parse(html.slice(start, j + 1)); } catch { return null; }
}

/** Google's careers site. Board id is the location filter, e.g. "India". */
export const google = {
  id: 'google', apply: 'manual',
  fromUrl(u) {
    if (!/^(www\.)?google\.com$/.test(u.hostname) || !u.pathname.startsWith('/about/careers')) return null;
    return u.searchParams.get('location') || 'India';
  },
  async list(board) {
    const jobs = [];
    for (let page = 1; page <= 60; page++) {
      const res = await fetchText(`https://www.google.com/about/careers/applications/jobs/results?location=${encodeURIComponent(board)}&page=${page}`, { timeoutMs: 20000, maxBytes: 5e6, userAgent: BROWSER_UA });
      if (!res?.ok) { if (page === 1) throw new Error('Google careers did not answer'); break; }
      const data = googleJobsData(res.text);
      const rows = data?.[0] ?? [];
      for (const r of rows) {
        const location = (r[9] ?? []).map((l) => l?.[0]).filter(Boolean).join(' / ');
        const url = `https://www.google.com/about/careers/applications/jobs/results/${r[0]}`;
        jobs.push({
          id: String(r[0]), title: r[1] ?? '', location, remote: REMOTE_RE.test(location), url, applyUrl: r[2] || url,
          description: [htmlToText(r[10]?.[1]), htmlToText(r[3]?.[1]), htmlToText(r[4]?.[1]), htmlToText(r[19]?.[1])].filter(Boolean).join('\n\n'),
          postedAt: Array.isArray(r[12]) ? toIso(r[12][0] * 1000) : null, department: r[7] ?? '',
        });
      }
      const total = Number(data?.[2]) || 0;
      if (!rows.length || jobs.length >= total) break;
    }
    return { name: 'Google', jobs };
  },
};

/** D. E. Shaw India's own careers site: every opening is a /careers/<title>-<id> page, all of them in India. */
export const deshaw = {
  id: 'deshaw', apply: 'manual',
  fromUrl(u) { return /(^|\.)deshawindia\.com$/.test(u.hostname) ? 'deshawindia' : null; },
  async list() {
    const res = await fetchText('https://www.deshawindia.com/careers', { timeoutMs: 30000, maxBytes: 2e7, userAgent: BROWSER_UA });
    if (!res?.ok) throw new Error('D. E. Shaw India careers page did not answer');
    const titles = new Map();
    for (const m of res.text.matchAll(/"displayName":"((?:[^"\\]|\\.)*)"/g)) {
      try { const t = JSON.parse(`"${m[1]}"`); titles.set(squash(t), t); } catch { /* ignore */ }
    }
    const seen = new Set();
    const jobs = [];
    for (const m of res.text.matchAll(/href="\/careers\/([a-z0-9-]+)-(\d+)"/g)) {
      const [, slug, id] = m;
      if (seen.has(id) || /^all-positions/.test(slug)) continue;
      seen.add(id);
      const url = `https://www.deshawindia.com/careers/${slug}-${id}`;
      jobs.push({ id, title: titles.get(squash(slug.replace(/-/g, ' '))) ?? slug.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
        location: 'India', remote: false, url, applyUrl: url, description: '', detailUrl: url, postedAt: null, department: '' });
    }
    return { name: 'D. E. Shaw India', jobs };
  },
  async describe(job) {
    const res = await fetchText(job.detailUrl, { timeoutMs: 30000, maxBytes: 2e7, userAgent: BROWSER_UA });
    if (!res?.ok) return '';
    const text = htmlToText(res.text);
    const at = text.search(/what you'?ll do|the role|about the role|responsibilities|we are looking|is seeking|is looking/i);
    return text.slice(Math.max(0, at), Math.max(0, at) + 8000);
  },
};

export const darwinbox = {
  id: 'darwinbox', apply: 'manual',
  fromUrl(u) { return /^([\w-]+)\.darwinbox\.(com|in)$/.test(u.hostname) ? u.hostname : null; },
  async list(board) {
    const snap = await inspectPortal(`https://${board}/ms/candidatev2/main/careers/allJobs`);
    if (snap.blocked) throw new Error('Darwinbox blocked automated access');
    return { name: board.split('.')[0], jobs: snap.jobs };
  },
  async describe(job) { return describePortalJob(job.url); },
};

export const zohorecruit = {
  id: 'zohorecruit', apply: 'manual',
  fromUrl(u) {
    if (!/^([\w-]+)\.zohorecruit\.(com|in)$/.test(u.hostname)) return null;
    const pagename = u.searchParams.get('pagename') || 'Careers';
    return `${u.hostname}|${pagename}`;
  },
  async list(board) {
    const [host, pagename = 'Careers'] = board.split('|');
    let page;
    try {
      page = await fetchJson(`https://${host}/recruit/v2/public/Job_Openings?pagename=${encodeURIComponent(pagename)}&source=CareerSite`, { headers: { 'user-agent': BROWSER_UA } });
    } catch (err) { if (isNotFound(err)) return null; throw err; }
    const rows = page.data ?? [];
    return {
      name: host.split('.')[0],
      jobs: rows.map((j) => {
        const location = [j.City, j.State, j.Country].filter(Boolean).join(', ');
        const url = j.Job_Opening_URL ?? `https://${host}/jobs/${pagename}/${j.id}`;
        return {
          id: String(j.id), title: j.Job_Opening_Name ?? j.Posting_Title ?? '', location,
          remote: j.Remote_Job === true || REMOTE_RE.test(location),
          url, applyUrl: url,
          description: [htmlToText(j.Job_Description), htmlToText(j.Requirements), htmlToText(j.Benefits)].filter(Boolean).join('\n\n'),
          postedAt: toIso(j.Date_Opened ?? j.Created_Time), department: j.Department_Name ?? '',
        };
      }),
    };
  },
};

export const portal = {
  id: 'portal', apply: 'manual',
  fromUrl() { return null; },
  async list(boardUrl) {
    const snap = await inspectPortal(boardUrl);
    if (snap.blocked) throw new Error('Career site showed a bot/CAPTCHA check');
    if (!snap.jobs.length) return null;
    return { name: new URL(snap.url || boardUrl).hostname.replace(/^www\./, ''), jobs: snap.jobs };
  },
  async describe(job) { return describePortalJob(job.url); },
};

export const ADAPTERS = [greenhouse, lever, leverEu, ashby, smartrecruiters, workable, recruitee, workday, amazon, google, deshaw, darwinbox, zohorecruit, portal];
export const adapterById = (id) => ADAPTERS.find((a) => a.id === id);

/** Work out which ATS (if any) a careers URL belongs to. */
export function detectFromUrl(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  for (const a of ADAPTERS) {
    const board = a.fromUrl(u);
    if (board) return { ats: a.id, board };
  }
  return null;
}

/** Does the name the board reports for itself plausibly belong to this company? */
export function nameMatches(boardName, variants) {
  const b = squash(boardName);
  if (!b) return false;
  return variants.some((v) => {
    const s = squash(v);
    if (!s) return false;
    if (s === b) return true;
    // Allow "MongoDB" vs "MongoDB, Inc." style containment, but only on whole words and for names long
    // enough that a coincidence is unlikely ("Box" must not match "Dropbox").
    const bw = ` ${norm(boardName)} `, vw = ` ${norm(v)} `;
    return Math.min(s.length, b.length) >= 5 && (bw.includes(vw) || vw.includes(bw));
  });
}
