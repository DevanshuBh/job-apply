import { norm } from './util.js';
import { isDeprioritizedCompany, tierRank } from './companies.js';

/** Smallest number of years of experience the description asks for, or null when it does not say. */
export function minYearsRequired(text) {
  if (!text) return null;
  const found = [];
  // "3+ years", "3-5 years", "3 to 5 yrs", "minimum of 3 years", "at least three years" (digits only)
  const re = /(\d{1,2})\s*\+?\s*(?:(?:-|–|—|to)\s*\d{1,2}\s*\+?\s*)?(?:years?|yrs?)\b/gi;
  for (const m of text.matchAll(re)) {
    const n = Number(m[1]);
    if (n > 25) continue; // "20 years in business", "18 years of age" and similar
    const ctx = text.slice(Math.max(0, m.index - 80), m.index + m[0].length + 80).toLowerCase();
    if (/\b(founded|anniversary|years? old|over the (last|past)|for (over|more than) \d+ years,? (we|our)|years of age)\b/.test(ctx)) continue;
    if (/(experience|exp\b|background|hands-on|working|industry|professional|relevant|track record|developing|building|programming|software|engineering)/.test(ctx)) found.push(n);
  }
  return found.length ? Math.min(...found) : null;
}

export function titleMatches(title, search, extraTitles = []) {
  const t = String(title ?? '');
  if (!t.trim()) return { ok: false, reason: 'no title' };
  const ex = search.excludeRe.find((re) => re.test(t));
  if (ex) return { ok: false, reason: `title excluded by ${ex.source}` };
  if (search.includeRe.some((re) => re.test(t))) return { ok: true };
  if (search.use_resume_titles) {
    const nt = ` ${norm(t)} `;
    if (extraTitles.some((x) => norm(x) && nt.includes(` ${norm(x)} `))) return { ok: true };
  }
  return { ok: false, reason: 'title not relevant' };
}

const GLOBAL_REMOTE_WORDS = /\b(fully|remote|work from home|wfh|anywhere|worldwide|global|any country|all locations|distributed|virtual|hybrid|flexible|time ?zones?|available)\b/g;
const NEG_VISA_RE = /\b(not|no|never|neither|without|unable|cannot|can t|won t|will not|does not|do not|unavailable|not available|not eligible|not offer|not provide)\b/i;
const POS_VISA_RE = /\b(visa\s+sponsorship|sponsorship\s+(?:is\s+)?(?:available|provided|offered|included|possible)|(?:provide|provides|providing|offer|offers|offering|support|supports|supporting|willing to|open to|can|will|may)\s+(?:provide\s+|offer\s+)?(?:work\s+)?(?:visa\s+)?sponsorship|(?:h-?1b|work\s+visa)\s+(?:sponsorship|support|transfer)|visa\s+(?:and|&)\s+relocation|relocation\s+(?:and|&)\s+visa\s+sponsorship)\b/i;

/** True when a job description explicitly states visa sponsorship is available (and does not negate it). */
export function offersVisaSponsorship(text) {
  if (!text) return false;
  const sentences = String(text).split(/[\n.!?;]+/);
  for (const raw of sentences) {
    const s = raw.replace(/['’]/g, ' ');
    if (!POS_VISA_RE.test(s)) continue;
    if (!NEG_VISA_RE.test(s)) return true;
  }
  return false;
}

export function isIndiaLocation(location, search) {
  const loc = norm(location);
  if (!search?.locations?.length) return false;
  return search.locations.some((l) => norm(l) && ` ${loc} `.includes(` ${norm(l)} `));
}

export function isUnrestrictedRemote(job, search) {
  if (!job.remote) return false;
  if (isIndiaLocation(job.location, search)) return false;
  const stripped = norm(job.location).replace(GLOBAL_REMOTE_WORDS, ' ').replace(/\s+/g, ' ').trim();
  return stripped.length === 0;
}

/**
 * Priority tier for ordering and reporting:
 *   1 = Based in India
 *   2 = Global / unrestricted remote
 *   3 = Outside India, but remote
 *   4 = Outside India (non-remote) with visa sponsorship
 *   5 = Other (e.g. unknown location when allowed)
 */
export function jobLocationTier(job, search) {
  if (isIndiaLocation(job.location, search)) return 1;
  if (job.remote) return isUnrestrictedRemote(job, search) ? 2 : 3;
  if (job.visaSponsored || offersVisaSponsorship(job.description)) return 4;
  return 5;
}

export const TIER_LABELS = {
  1: 'India',
  2: 'Remote',
  3: 'Outside (Remote)',
  4: 'Outside (Visa Sponsorship)',
  5: 'Other',
};

export function locationMatches(job, search) {
  const loc = norm(job.location);
  if (!search.locations.length) return { ok: true };
  if (isIndiaLocation(job.location, search)) return { ok: true };
  if (job.remote && search.allow_remote) return { ok: true, note: isUnrestrictedRemote(job, search) ? 'remote' : 'outside remote' };
  if (search.allow_visa_sponsorship && offersVisaSponsorship(job.description)) return { ok: true, note: 'visa sponsorship' };
  if (!loc) return search.keep_unknown_location ? { ok: true, note: 'location not stated' } : { ok: false, reason: 'no location listed' };
  return { ok: false, reason: `location "${job.location}" not in your list` };
}

export function isFresh(job, search, now = Date.now()) {
  if (!search.posted_within_days || !job.postedAt) return true;
  return now - new Date(job.postedAt).getTime() <= search.posted_within_days * 86400000;
}

/** Cheap checks that need only what the listing returns (no description fetch). */
export function preFilter(job, search, extraTitles) {
  const t = titleMatches(job.title, search, extraTitles);
  if (!t.ok) return t;
  const l = locationMatches(job, search);
  if (!l.ok) return l;
  if (!isFresh(job, search)) return { ok: false, reason: 'posting too old' };
  return { ok: true, note: l.note };
}

export function experienceOk(description, search) {
  const years = minYearsRequired(description);
  if (search.max_years_required !== null && search.max_years_required !== undefined && years !== null && years > search.max_years_required) {
    return { ok: false, years, reason: `asks for ${years}+ years (your limit is ${search.max_years_required})` };
  }
  return { ok: true, years };
}

const APPLY_MODE_RANK = { auto: 0, assisted: 1, manual: 2, guided: 2 };
const applyModeRank = (j) => APPLY_MODE_RANK[j?.applyMode] ?? 2;

/**
 * Shared comparator for ordering jobs:
 *   1. Realistic / high-hiring-success companies first, then deprioritized FAANG / Big Tech
 *   2. Location priority tier (India -> Remote -> Outside Remote -> Outside Visa Sponsorship)
 *   3. Auto-fillable boards first (auto -> assisted -> manual Workday/portal wizards)
 *   4. Verified board confidence ahead of id-only guesses
 *   5. Company spreadsheet fit (Tier 1..3 -> Location Priority -> Resume Match Score)
 *   6. Newest posting first
 */
export function compareJobsForApply(a, b, cfg, companyByKey = null) {
  const ca = companyByKey?.get(a.companyKey);
  const cb = companyByKey?.get(b.companyKey);
  return (
    (isDeprioritizedCompany(a.company, cfg) ? 1 : 0) - (isDeprioritizedCompany(b.company, cfg) ? 1 : 0) ||
    jobLocationTier(a, cfg?.search) - jobLocationTier(b, cfg?.search) ||
    applyModeRank(a) - applyModeRank(b) ||
    (/check/.test(a.boardConfidence ?? '') ? 1 : 0) - (/check/.test(b.boardConfidence ?? '') ? 1 : 0) ||
    (ca && cb ? tierRank(ca.tier) - tierRank(cb.tier) || String(ca.priority ?? '').localeCompare(String(cb.priority ?? '')) || (cb.score ?? 0) - (ca.score ?? 0) : 0) ||
    String(b.postedAt ?? '').localeCompare(String(a.postedAt ?? ''))
  );
}
