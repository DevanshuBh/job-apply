import { chromium } from 'playwright';
const names = process.argv.slice(2);
const b = await chromium.launch({ headless: true });
const ctx = await b.newContext({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36' });
const ATS = /myworkdayjobs|greenhouse|lever\.co|ashbyhq|smartrecruiters|workable|recruitee|eightfold|oraclecloud|successfactors|icims|phenompeople|taleo|amazon\.jobs|avature|jobvite|darwinbox|keka|zohorecruit|freshteam|teamtailor|personio|bamboohr|careers\.google|jobs\.netflix|cxs|api\/apply|widgets/i;
for (const n of names) {
  const p = await ctx.newPage();
  let first = null;
  try {
    await p.goto('https://www.bing.com/search?q=' + encodeURIComponent(n + ' careers jobs India'), { timeout: 20000 });
    const hrefs = await p.$$eval('li.b_algo h2 a', as => as.map(a => a.href).slice(0, 5));
    const dec = hrefs.map(h => { try { const u = new URL(h); const x=u.searchParams.get('u'); if(x&&x.startsWith('a1')){return Buffer.from(x.slice(2).replace(/-/g,'+').replace(/_/g,'/'),'base64').toString()} return h; } catch { return h; } });
    first = dec[0];
    console.log('##', n, '->', dec.slice(0,3).join(' , '));
  } catch (e) { console.log('##', n, 'search fail', e.message.split('\n')[0]); }
  if (first) {
    const reqs = new Set();
    p.on('request', r => { const u = r.url(); if (ATS.test(u)) reqs.add(u.slice(0, 160)); });
    try { await p.goto(first, { timeout: 25000, waitUntil: 'domcontentloaded' }); await p.waitForTimeout(6000); } catch (e) { console.log('  goto fail', e.message.split('\n')[0]); }
    const links = await p.$$eval('a[href],iframe[src]', as => as.map(a => a.href || a.src)).catch(() => []);
    links.filter(l => ATS.test(l)).slice(0, 4).forEach(l => reqs.add('LINK ' + l.slice(0, 160)));
    [...reqs].slice(0, 6).forEach(r => console.log('  ', r));
  }
  await p.close();
}
await b.close();
