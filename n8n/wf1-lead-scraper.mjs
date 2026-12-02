import { Workflow, webhook, respond, ifNode, http, code, postgres, noop, sticky, dashboardNotify, smartleadUrl, PG_CRED_ID, PG_CRED_NAME, REPORT_JS, MODEL_JS, keysNode, keyExpr } from "./lib.mjs";
import { QUALIFY_AND_SEQUENCE_SYSTEM, EMAIL_RULES_JS } from "./prompts.mjs";
import { DEFAULT_SERVICE_LINES, DEFAULT_DELIVER, BRAND_FACTS } from "./services.mjs";
import { COUNTRIES, EMPLOYEE_BUCKETS, EUROPE_CORE, ROLE_CATALOG, TZ_FROM_LOCATION_JS } from "./targeting.mjs";
import { PHONE_JS } from "./helpers.mjs";

// Shared lists baked into the Code nodes (same lists the dashboard Launch form uses).
const TARGETING_JS =
  "const ROLE_CATALOG = " + JSON.stringify(ROLE_CATALOG.map(({ id, titles, rx, not }) => ({ id, titles, rx, not: not || null }))) + ";\n" +
  "const COUNTRIES = " + JSON.stringify(COUNTRIES.map(({ code, name, region }) => [code, name, region])) + ";\n" +
  "const ALL_EMP = " + JSON.stringify(EMPLOYEE_BUCKETS.map((b) => b.id)) + ";\n" +
  "const EUROPE_CORE = " + JSON.stringify(EUROPE_CORE) + ";\n" + TZ_FROM_LOCATION_JS;

export function buildWorkflow1() {
  const w = new Workflow("Fenebris_01_Lead_Scraper_And_AI_Enrichment");

  sticky(
    w,
    "## Fenebris_01 — Lead Scraper & AI Enrichment\n**Email-only.** Dashboard chooses AI Ark or Apify. Same ICP filter, dedupe, site/PageSpeed audit, LLM qualification ($1,000+ gate) and Smartlead push either way.\n\nAI Ark: people search → BounceBan verified email (export/single). Apify: actor b2bsearch/b2b-leads-finder (live email at the current company; phones off). Every email gets a mailbox check in the dashboard (/api/internal/verify-emails); the Launch bounce level decides which ones go on.\n\nTrigger: dashboard **Launch campaign** only. No daily auto-launch.\n\nEnv: AI_ARK_API_KEY, APIFY_TOKEN, EMAIL_VALIDATION_API_KEY, PAGESPEED_API_KEY, OPENAI_API_KEY, OPENAI_MODEL, SMARTLEAD_API_KEY, SMARTLEAD_CAMPAIGN_ID, BOOKING_LINK, SENDER_NAME, CASE_STUDIES, DASHBOARD_URL, DASHBOARD_WEBHOOK_SECRET.",
    [0, -2],
    [760, 190],
  );

  /* ── triggers ── */
  webhook(w, "Webhook: Scraper Batch (Dashboard)", [0, 0], "fenebris-scraper-batch");
  keysNode(w, "Keys: Scraper", [1, -1.4], "Webhook: Scraper Batch (Dashboard)"); // API keys from Settings > Integrations
  ifNode(w, "Authorized?", [1, 0], "={{ $json.headers['x-fenebris-secret'] === $env.DASHBOARD_WEBHOOK_SECRET && !!$env.DASHBOARD_WEBHOOK_SECRET }}");
  respond(w, "Respond 202 Accepted", [2, -0.5], 202, '{"accepted": true, "workflow": "Fenebris_01_Lead_Scraper_And_AI_Enrichment"}');
  respond(w, "Respond 401 Unauthorized", [2, 0.6], 401, '{"error": "unauthorized"}');
  w.connect("Webhook: Scraper Batch (Dashboard)", "Authorized?");
  w.connect("Authorized?", "Respond 202 Accepted", 0);
  w.connect("Authorized?", "Respond 401 Unauthorized", 1);

  /* ── 1. ICP query ── */
  code(
    w,
    "Build ICP Query",
    [3, 0],
    TARGETING_JS + String.raw`
// Strict ICP: US / UK / Europe / UAE · Founder, Co-Founder, CEO, CTO, Operations Director · $100k–$10M revenue.
const input = $input.first().json;
const body = input.body || {};
const REGION_COUNTRIES = {
  US: ['United States'],
  UK: ['United Kingdom'],
  EUROPE: ['Germany','France','Netherlands','Spain','Italy','Sweden','Ireland','Denmark','Belgium','Switzerland','Austria','Poland','Portugal','Finland','Norway'],
  UAE: ['United Arab Emirates'],
};
const INDUSTRY_KEYWORDS = {
  ECOMMERCE_RETAIL: ['e-commerce','ecommerce','online retail','retail','shopify','direct to consumer'],
  FINTECH: ['fintech','payments','financial technology','digital lending','neobank'],
  REAL_ESTATE_LOGISTICS: ['real estate','proptech','logistics','freight','supply chain','warehousing'],
  EDTECH: ['edtech','online education','e-learning','online courses'],
  HOSPITALITY: ['restaurants','cafe','coffee shop','hospitality','fitness center','gym'],
};
const REGIONS = Object.keys(REGION_COUNTRIES);
const INDUSTRIES = Object.keys(INDUSTRY_KEYWORDS);
const ROLE_TITLES = Object.fromEntries(ROLE_CATALOG.map(r => [r.id, r.titles]));
const ALL_ROLES = Object.keys(ROLE_TITLES);
// Custom industries typed in the Launch form (e.g. "Jewelry"). With them the five core industries may be empty.
const customIndustries = (Array.isArray(body.industryTerms) ? body.industryTerms : String(body.industryQuery || '').split(/[,;]/))
  .map(s => String(s).trim()).filter(s => s.length >= 2 && s.length <= 60).slice(0, 20);
const apifyIndustryNames = (Array.isArray(body.apifyIndustries) ? body.apifyIndustries : []).map(s => String(s).trim()).filter(s => s.length >= 3 && s.length <= 64).slice(0, 20);
const pick = (list, allowed, allToken) => {
  if (Array.isArray(list) && list.length) {
    const hit = list.filter(x => allowed.includes(x));
    if (!hit.length) throw new Error('Selection outside ICP');
    return hit;
  }
  if (!list || list === 'ALL' || list === allToken) return allowed.slice();
  if (!allowed.includes(list)) throw new Error('Selection outside ICP: ' + list);
  return [list];
};
const regionsSel = pick(body.regions || body.region, REGIONS);
const industriesSel = (Array.isArray(body.industries) && body.industries.length === 0 && customIndustries.length) ? [] : pick(body.industries || body.industry, INDUSTRIES);
const roles = pick(body.roles, ALL_ROLES);
const employees = pick(body.employees, ALL_EMP);
const limit = Math.min(200, Math.max(5, parseInt(body.limit || $env.DAILY_LEAD_LIMIT || 40, 10)));
const keyword = String(body.keyword || '').replace(/[^\w\s&+-]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
const tags = industriesSel.flatMap(i => INDUSTRY_KEYWORDS[i]);
if (keyword) tags.push(keyword);

const bounds = employees.map(e => e.split(',').map(n => parseInt(n, 10)));
const sizeMin = Math.min(...bounds.map(b => b[0]));
const sizeMax = Math.max(...bounds.map(b => b[1]));
const EUROPE_NAME = {
  de: 'Germany', fr: 'France', nl: 'Netherlands', es: 'Spain', it: 'Italy', se: 'Sweden', ie: 'Ireland',
  dk: 'Denmark', be: 'Belgium', ch: 'Switzerland', at: 'Austria', pl: 'Poland', pt: 'Portugal', fi: 'Finland', no: 'Norway',
};
const EUROPE = Object.keys(EUROPE_NAME);
const europePick = Array.isArray(body.europeCountries) && body.europeCountries.length
  ? body.europeCountries.map(c => String(c).toLowerCase()).filter(c => EUROPE.includes(c))
  : EUROPE;
const locations = [];
const placeList = Array.isArray(body.places) ? body.places.map(p => String(p).trim()).filter(Boolean) : [];
if (placeList.length) locations.push(...placeList);
else {
  if (regionsSel.includes('US')) locations.push('United States');
  if (regionsSel.includes('UK')) locations.push('United Kingdom');
  if (regionsSel.includes('UAE')) locations.push('United Arab Emirates');
  if (regionsSel.includes('EUROPE')) europePick.forEach(c => locations.push(EUROPE_NAME[c]));
}
const industryNames = {
  ECOMMERCE_RETAIL: 'retail', FINTECH: 'financial services', REAL_ESTATE_LOGISTICS: 'logistics and supply chain',
  EDTECH: 'e-learning', HOSPITALITY: 'hospitality',
};
const industryTerms = industriesSel.map(i => industryNames[i]).concat(customIndustries);
const titles = [...new Set(roles.flatMap(r => ROLE_TITLES[r]).concat(String(body.extraTitles || '').split(/[,;\n]/).map(s => s.trim()).filter(Boolean)))].slice(0, 40);
const excludeTitles = String(body.excludeNote || '').split(/[,;\n]/).map(s => s.trim()).filter(Boolean).slice(0, 20);
const titleInclude = { mode: 'WORD', content: titles };
const titleFilter = { any: { include: titleInclude } };
if (excludeTitles.length) titleFilter.any.exclude = { mode: 'WORD', content: excludeTitles };
const provider = body.provider === 'apify' ? 'apify' : 'ai-ark';
const COUNTRY_CODE = {
  'united states': 'us', usa: 'us', us: 'us', america: 'us',
  'united kingdom': 'gb', uk: 'gb', britain: 'gb', england: 'gb', scotland: 'gb',
  'united arab emirates': 'ae', uae: 'ae', emirates: 'ae',
  germany: 'de', france: 'fr', netherlands: 'nl', holland: 'nl', spain: 'es', italy: 'it',
  sweden: 'se', ireland: 'ie', denmark: 'dk', belgium: 'be', switzerland: 'ch', austria: 'at',
  poland: 'pl', portugal: 'pt', finland: 'fi', norway: 'no',
};
const countries = [];
const cities = [];
COUNTRIES.forEach(([code, name]) => { COUNTRY_CODE[name.toLowerCase()] = code; });
const formCodes = (Array.isArray(body.placeCountries) ? body.placeCountries : []).map(c => String(c).toLowerCase()).filter(c => /^[a-z]{2}$/.test(c));
const formCities = (Array.isArray(body.placeCities) ? body.placeCities : []).map(c => String(c).trim()).filter(c => c.length >= 3 && c.length <= 64);
if (placeList.length && (formCodes.length || formCities.length)) {
  countries.push(...formCodes);
  cities.push(...formCities);
} else if (placeList.length) {
  placeList.forEach(p => {
    const code = COUNTRY_CODE[String(p).toLowerCase()];
    if (code) countries.push(code);
    else if (p.length >= 3 && p.length <= 64) cities.push(p);
  });
} else {
  if (regionsSel.includes('US')) countries.push('us');
  if (regionsSel.includes('UK')) countries.push('gb');
  if (regionsSel.includes('UAE')) countries.push('ae');
  if (regionsSel.includes('EUROPE')) europePick.forEach(c => countries.push(c));
}
const APIFY_INDUSTRY = {
  ECOMMERCE_RETAIL: ['Retail', 'Consumer Goods'],
  FINTECH: ['Financial Services'],
  REAL_ESTATE_LOGISTICS: ['Logistics and Supply Chain', 'Real Estate'],
  EDTECH: ['E-Learning'],
  HOSPITALITY: ['Hospitality', 'Restaurants'],
};
const apifyIndustries = [...new Set(industriesSel.flatMap(i => APIFY_INDUSTRY[i] || []).concat(apifyIndustryNames))];
const apifyKeywords = [];
if (keyword && keyword.length >= 3) apifyKeywords.push(keyword.slice(0, 64));
// Apify ANDs headline keywords with the industries, so typed industries become headline keywords ONLY when none of
// them maps to a LinkedIn industry. Mixing both made every person need e.g. "dental" in their headline AND a
// Retail / Medical company: three launches found almost only dentists, then nobody (2026-11-25).
if (!apifyIndustries.length) customIndustries.filter(c => c.length >= 3).forEach(c => apifyKeywords.push(c.slice(0, 64)));
const maxPerCompany = Math.min(5, Math.max(1, parseInt(body.maxPerCompany || 2, 10)));
// Same list as apifyTitleList() in targeting.mjs: extra titles a picked role already covers are not sent twice.
const coveredTitles = new Set(roles.flatMap(r => ROLE_TITLES[r] || []).map(t => t.toLowerCase()));
const seenTitles = new Set();
const apifyTitles = roles.map(r => (ROLE_TITLES[r] || [])[0]).filter(Boolean)
  .concat(String(body.extraTitles || '').split(/[,;\n]/).map(s => s.trim()).filter(t => t.length >= 3 && t.length <= 64 && !coveredTitles.has(t.toLowerCase())))
  .filter(t => { const k = t.toLowerCase(); if (seenTitles.has(k)) return false; seenTitles.add(k); return true; });
const apifyInput = {
  jobTitles: apifyTitles.slice(0, 10), // Apify allows 10; the Launch form refuses more
  titleMatch: 'word',
  emailType: body.emailType === 'any' ? 'any' : 'work',
  includePhones: true, // verified mobile when Apify has one (about 1 in 4 US leads); shown in the dashboard only, never emailed
  companySizeMin: sizeMin,
  companySizeMax: sizeMax,
  maxResults: limit,
  maxPerCompany,
};
if (countries.length) apifyInput.countries = [...new Set(countries)].slice(0, 60);
if (cities.length) apifyInput.cities = cities.slice(0, 10);
if (apifyIndustries.length) apifyInput.industries = apifyIndustries.slice(0, 20);
if (apifyKeywords.length) apifyInput.keywords = apifyKeywords.slice(0, 10);
const apifyExclude = excludeTitles.filter(t => t.length >= 3 && t.length <= 64).slice(0, 10);
if (apifyExclude.length) apifyInput.excludeJobTitles = apifyExclude;
const aiArkSearch = {
  contact: {
    experience: { latest: { title: titleFilter } },
    seniority: { any: { include: ['founder', 'owner', 'c_suite', 'vp', 'director', 'head'] } },
    location: { any: { include: locations } },
  },
  account: {
    industries: { any: { include: { mode: 'SMART', content: industryTerms.concat(keyword ? [keyword] : []).slice(0, 12) } } },
    employeeSize: { type: 'RANGE', range: employees.map(e => { const [start, end] = e.split(',').map(n => parseInt(n, 10)); return { start, end }; }) },
  },
  page: 0,
  size: Math.min(limit, 100),
};
return [{ json: { aiArkSearch, apifyInput, ctx: {
  region: regionsSel.join(','), industry: industriesSel.join(','), service: body.service || null, keyword, limit,
  source: 'dashboard', provider, regionsSel, industriesSel, roles, sizeMin, sizeMax, maxPerCompany,
  emailType: body.emailType === 'any' ? 'any' : 'work',
  // Launch "Bounce protection": 3 = only mailboxes the server confirmed, 2 = also catch-all domains, 1 = drop only dead ones
  bounceLevel: [1, 2, 3].includes(Number(body.bounceLevel)) ? Number(body.bounceLevel) : 1,
  extraTitles: String(body.extraTitles || '').split(/[,;\n]/).map(s => s.trim()).filter(Boolean).slice(0, 20),
  name: String(body.name || '').slice(0, 80),
  offering: String(body.offering || '').slice(0, 80),
  places: placeList,
  customIndustries,
  anyRevenue: body.anyRevenue === true || body.revenueBand === 'any',
  // small = under $100k a year, icp = $100k-$10M, any = no revenue rule
  revenueBand: ['small', 'icp', 'any'].includes(body.revenueBand) ? body.revenueBand : (body.anyRevenue === true ? 'any' : 'icp'),
  campaignId: ['4238486','4238487','4238488','4238489','4238491'].includes(String(body.campaignId || '')) ? String(body.campaignId) : '4238486',
  runId: typeof body.runId === 'string' && /^[0-9a-f-]{36}$/i.test(body.runId) ? body.runId : null, // dashboard progress card
} } }];
`,
  );
  w.connect("Respond 202 Accepted", "Build ICP Query");

  http(w, "AI Ark: People Search", [4, 0], {
    url: "https://api.ai-ark.com/api/developer-portal/v1/people",
    headers: { "X-TOKEN": `={{ ${keyExpr("AI_ARK_API_KEY")} }}`, "content-type": "application/json" },
    json: "={{ JSON.stringify($json.aiArkSearch) }}",
    timeout: 60000,
    onError: "continueRegularOutput", // the error item reaches "Split AI Ark People", which reports the reason
  });
  code(
    w,
    "Split AI Ark People",
    [5, 0],
    REPORT_JS + String.raw`
const ctx = $('Build ICP Query').first().json.ctx;
const first = $input.first().json || {};
const people = (first.content || []).filter(p => p && p.id).slice(0, ctx.limit);
if (!people.length) {
  if (first.error) await reportRun(this.helpers, ctx.runId, 'failed', apiFailReason('AI Ark', first.error));
  else await reportRun(this.helpers, ctx.runId, 'stopped', 'AI Ark found no people for these filters. Try wider places, industries or roles.');
}
return people.map(p => ({ json: { personId: p.id } }));
`,
  );
  http(w, "AI Ark: Export Verified Email", [6, 0], {
    url: "https://api.ai-ark.com/api/developer-portal/v1/people/export/single",
    headers: { "X-TOKEN": `={{ ${keyExpr("AI_ARK_API_KEY")} }}`, "content-type": "application/json" },
    json: "={{ JSON.stringify({ id: $json.personId }) }}",
    timeout: 60000,
    batching: [2, 400],
  });

  ifNode(w, "Use Apify?", [3.5, 1.2], "={{ $json.ctx.provider === 'apify' }}");
  // Without these, the same filters return the same people every launch, all already in the list ("no new leads").
  postgres(
    w,
    "DB: Known Companies",
    [3.5, 2.6],
    "SELECT coalesce(json_agg(d), '[]'::json) AS domains FROM (SELECT d FROM (SELECT lower(company_domain) AS d, max(created_at) AS t FROM leads WHERE coalesce(company_domain, '') <> '' GROUP BY 1) x ORDER BY t DESC LIMIT 1000) y;",
    null,
    { alwaysOutput: true, once: true },
  );
  code(
    w,
    "Apify: Skip Known People",
    [4, 2.6],
    String.raw`
// Every launch skips (1) everyone Apify returned in earlier runs of this actor ("Skip people from earlier runs":
// those people are not delivered or charged again) and (2) every company already in the dashboard.
const base = $('Build ICP Query').first().json;
const ctx = base.ctx;
const input = { ...base.apifyInput };
const helpers = this.helpers;
const actor = String(${keyExpr("APIFY_ACTOR_ID")}).replace('/', '~');
const token = ${keyExpr("APIFY_TOKEN")};
const domains = (($input.first().json || {}).domains || []).map(d => String(d).toLowerCase()).filter(d => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(d)).slice(0, 1000);
if (domains.length) input.excludeCompanyDomains = domains;
let datasets = [];
try {
  const r = await helpers.httpRequest({ method: 'GET', url: 'https://api.apify.com/v2/acts/' + actor + '/runs', qs: { token, desc: 1, limit: 100, status: 'SUCCEEDED' }, json: true, timeout: 20000 });
  const ids = [...new Set(((r.data && r.data.items) || []).map(x => x.defaultDatasetId).filter(Boolean))];
  // A dataset past Apify's retention is gone; only pass the ones that still exist.
  const alive = await Promise.all(ids.map(id => helpers.httpRequest({ method: 'GET', url: 'https://api.apify.com/v2/datasets/' + id, qs: { token }, json: true, timeout: 10000 }).then(() => id).catch(() => null)));
  datasets = alive.filter(Boolean);
} catch (e) { /* no run history: search without it */ }
if (datasets.length) input.excludeDatasets = datasets;
// Every Apify row is paid for and kept (its own filters are trusted), so only a small margin is needed for the rows
// that still drop: no company domain, a personal address, the per-company cap, a dead mail domain.
input.maxResults = Math.min(200, Math.ceil(ctx.limit * 1.2));
return [{ json: { ...base, apifyInput: input, skipped: { companies: domains.length, earlierRuns: datasets.length } } }];
`,
  );
  http(w, "Apify: Run Leads Finder", [4.5, 2.2], {
    url: `=https://api.apify.com/v2/acts/{{ String(${keyExpr("APIFY_ACTOR_ID")}).replace('/', '~') }}/run-sync-get-dataset-items?token={{ ${keyExpr("APIFY_TOKEN")} }}&timeout=300`,
    json: "={{ JSON.stringify($json.apifyInput) }}",
    timeout: 300000,
    // The error item goes on to "Split Apify Leads", which reports the real reason to the progress card (a rejected
    // token used to look like "the search returned no people").
    onError: "continueRegularOutput",
  });
  code(
    w,
    "Split Apify Leads",
    [5.5, 2.2],
    REPORT_JS + String.raw`
const ctx = $('Build ICP Query').first().json.ctx;
const rows = [];
for (const it of $input.all()) {
  const j = it.json;
  if (Array.isArray(j)) rows.push(...j);
  else if (j && Array.isArray(j.data)) rows.push(...j.data);
  else if (j) rows.push(j);
}
const leads = rows.filter(r => r && r.email && (!r._status || r._status === 'found') && !r.error); // actor marks good rows _status "found", bad ones "skipped_*"
// A failed Apify call (bad token, no credit, timeout) ends the run with its real reason on the progress card; an
// empty search says so too (it used to look the same as a failure).
const failed = rows.find(r => r && r.error);
if (!leads.length) {
  if (failed) await reportRun(this.helpers, ctx.runId, 'failed', apiFailReason('Apify', failed.error));
  else await reportRun(this.helpers, ctx.runId, 'stopped', 'Apify found no new people for these filters (people found before are skipped). Try wider places, industries or roles.');
  return [];
}
// Apify is asked for a small margin over the target; "Drop Existing Leads" cuts to the target.
return leads.slice(0, 200).map(r => ({ json: { apify: r } }));
`,
  );

  code(
    w,
    "Normalize + ICP Hard Filter",
    [7, 0],
    TARGETING_JS + PHONE_JS + String.raw`
const ctx = $('Build ICP Query').first().json.ctx;
// Country name -> dashboard region (US/UK/EUROPE/UAE, everything else OTHER). Region filters still use only the 15 core European countries.
const NAME_TO_REGION = {};
COUNTRIES.forEach(([code, name, region]) => { NAME_TO_REGION[name.toLowerCase()] = region === 'EUROPE' && !EUROPE_CORE.includes(code) ? 'OTHER' : region; });
Object.assign(NAME_TO_REGION, { usa: 'US', 'united states of america': 'US', uk: 'UK', 'great britain': 'UK', england: 'UK', scotland: 'UK', wales: 'UK', uae: 'UAE' });
const INDUSTRY_RX = {
  ECOMMERCE_RETAIL: /e-?commerce|retail|consumer goods|apparel|shopify|marketplace|direct to consumer|software/i,
  FINTECH: /fintech|financial|payment|banking|lending|insurtech/i,
  REAL_ESTATE_LOGISTICS: /real estate|proptech|logistics|freight|supply chain|warehous|transport/i,
  EDTECH: /edtech|education|e-?learning|online course|training/i,
  HOSPITALITY: /restaurant|cafe|coffee|hospitality|food|fitness|gym|wellness|hotel/i,
};
const out = [], seen = new Set();
const ROLE_RX = Object.fromEntries(ROLE_CATALOG.map(r => [r.id, { rx: new RegExp(r.rx, 'i'), not: r.not ? new RegExp(r.not, 'i') : null }]));
// Custom industries match on the first letters of each word ("jewel" finds Jewelry and Jewellery).
const customRx = (ctx.customIndustries || []).map(c => ({ label: c, rx: new RegExp(c.toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 3).map(w => w.slice(0, Math.max(4, w.length - 2))).join('|') || '^$', 'i') }));
const roleOk = (title) => {
  const roleHit = (ctx.roles || []).some(r => {
    const m = ROLE_RX[r];
    return !!m && m.rx.test(title) && !(m.not && m.not.test(title));
  });
  const extraHit = (ctx.extraTitles || []).some(t => String(title).toLowerCase().includes(String(t).toLowerCase()));
  return roleHit || extraHit;
};
const pushLead = (lead) => {
  const email = String(lead.email || '').toLowerCase().trim();
  if (!email || seen.has(email)) return;
  const region = NAME_TO_REGION[String(lead.country || '').toLowerCase()] || (lead.country ? 'OTHER' : null);
  const namedPlace = Array.isArray(ctx.places) && ctx.places.length > 0;
  if (!namedPlace && (!region || !ctx.regionsSel.includes(region))) return;
  // Apify already matched the roles (in every language: "Geschäftsführer", "Fondatore", "Inhaber"...) and the
  // industries (sub-industries included) and charged for each row, so its rows are not re-checked against the
  // English-only role list; that threw away a third of every paid search. The AI qualification step still decides fit.
  if (!lead.trusted && !roleOk(lead.role || '')) return;
  const employees = Number(lead.employeeCount || 0);
  if (employees && (employees < ctx.sizeMin || employees > ctx.sizeMax)) return;
  const annual = Number(lead.annualRevenue || 0);
  const band = ctx.revenueBand || (ctx.anyRevenue ? 'any' : 'icp');
  if (annual && band !== 'any' && (band === 'small' ? annual >= 100000 : (annual < 100000 || annual > 10000000))) return;
  const hay = lead.hay || '';
  const custom = customRx.find(c => c.rx.test(hay));
  // Only custom industries chosen: the people search already filtered by them, so a lead with no industry text is kept.
  const industry = ctx.industriesSel.find(k => INDUSTRY_RX[k].test(hay)) || (custom && custom.label)
    // The search already filtered by the one chosen industry; a lead whose text names none is kept under its OWN industry
    // (e.g. "Software Development"), never relabelled as the chosen one (that mislabelled software firms as shops).
    || (ctx.industriesSel.length === 1 && !customRx.length ? (String(lead.industryRaw || '').trim().slice(0, 60) || ctx.industriesSel[0]) : null)
    || (!ctx.industriesSel.length && customRx.length && !hay.replace(/[\s,]/g, '') ? customRx[0].label : null)
    // An Apify row whose industry text names none of ours keeps its own industry ("Insurance", "Manufacturing").
    || (lead.trusted ? (String(lead.industryRaw || '').trim().slice(0, 60) || ctx.industriesSel[0] || (customRx[0] && customRx[0].label) || 'Other') : null);
  if (!industry) return;
  const domain = String(lead.domain || '').toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0];
  if (!domain) return;
  seen.add(email);
  out.push({ json: {
    email, firstName: lead.firstName || '', lastName: lead.lastName || '', role: lead.role || '',
    linkedinUrl: lead.linkedinUrl || null,
    companyName: lead.companyName || domain, companyDomain: domain, companyWebsite: 'https://' + domain,
    country: lead.country, region: region || 'OTHER', industry, timezone: tzFor(lead.location, lead.country) || null,
    employeeCount: employees || null, annualRevenue: annual || null, sourceId: lead.sourceId || null, phone: lead.phone || null,
    leadSource: ctx.provider || 'ai-ark',
    headline: String(lead.headline || '').slice(0, 200), companyAbout: String(lead.about || '').replace(/\s+/g, ' ').slice(0, 600),
    preverified: true, emailStatus: 'VALID',
  } });
};
const CODE_TO_COUNTRY = Object.fromEntries(COUNTRIES.map(([code, name]) => [code, name]));
const staffCount = (v) => {
  if (typeof v === 'number') return v;
  const nums = String(v || '').match(/\d+/g);
  return nums ? parseInt(nums[0], 10) : 0;
};
for (const it of $input.all()) {
  const m = it.json || {};
  if (m.error) continue;
  if (m.apify) {
    const a = m.apify;
    const email = String(a.email || a.workEmail || '').toLowerCase().trim();
    const personal = a.emailType === 'personal' || /@(gmail|googlemail|yahoo|hotmail|outlook|live|icloud|aol)\./i.test(email);
    if (ctx.emailType !== 'any' && personal) continue;
    const country = CODE_TO_COUNTRY[String(a.countryCode || '').toLowerCase()] || String(a.country || '').trim();
    // First number that passes the numbering-plan check (country code, length, real US area code); junk is dropped.
    const phone = [a.phone].concat(Array.isArray(a.phones) ? a.phones : []).map(x => cleanPhone(x && typeof x === 'object' ? (x.number || x.phone) : x, a.countryCode)).find(Boolean) || null;
    pushLead({ phone, trusted: true,
      email, firstName: a.firstName || '', lastName: a.lastName || '', role: a.jobTitle || a.primaryTitle || '',
      linkedinUrl: a.linkedinUrl || null, companyName: a.companyName || '', domain: a.companyDomain || '',
      country, employeeCount: staffCount(a.companySize), annualRevenue: 0, sourceId: a.personId || null,
      headline: a.headline || '', about: a.companyDescription || a.companyAbout || '', location: a.location || '',
      hay: [a.companyIndustry, a.headline, a.companyName, a.jobTitle].join(' '), industryRaw: a.companyIndustry || '',
    });
    continue;
  }
  const emails = (m.email && m.email.output) || [];
  const hit = emails.find(e => e && e.found && e.status === 'VALID' && e.address && !e.generic && (ctx.emailType === 'any' || !e.free));
  if (!hit) continue;
  const profile = m.profile || {};
  const company = m.company || {};
  const summary = company.summary || {};
  const loc = m.location || {};
  const hq = (company.location && company.location.headquarter) || {};
  const staff = summary.staff || {};
  const revObj = company.financial && company.financial.revenue && company.financial.revenue.annual;
  pushLead({
    email: hit.address, firstName: profile.first_name || '', lastName: profile.last_name || '', role: profile.title || '',
    linkedinUrl: (m.link && m.link.linkedin) || null, companyName: summary.name || '',
    domain: (company.link && (company.link.domain || company.link.website)) || '',
    country: loc.country || hq.country || '',
    employeeCount: Number(staff.total || (staff.range && staff.range.start) || 0),
    annualRevenue: revObj ? Number(revObj.amount || revObj.start || 0) : 0,
    sourceId: m.id || null,
    headline: profile.headline || '', about: summary.description || summary.overview || company.description || '',
    location: [loc.city, loc.state, loc.country].filter(Boolean).join(', '),
    hay: [summary.industry, (company.industries || []).join(' '), (company.keywords || []).join(' '), summary.name, profile.headline].join(' '), industryRaw: summary.industry || '',
  });
}
const cap = ctx.maxPerCompany || 2;
const perCo = new Map();
return out.filter(row => {
  const key = String(row.json.companyDomain || '').toLowerCase();
  const n = perCo.get(key) || 0;
  if (n >= cap) return false;
  perCo.set(key, n + 1);
  return true;
});
`,
  );

  /* ── dedupe vs DB ── */
  postgres(
    w,
    "DB: Existing Leads Check",
    [8, 0],
    "SELECT email FROM leads WHERE email IN (SELECT jsonb_array_elements_text($1::jsonb));",
    "={{ [JSON.stringify($input.all().map(i => i.json.email))] }}",
    { alwaysOutput: true, once: true },
  );
  code(
    w,
    "Drop Existing Leads",
    [9, 0],
    String.raw`
const existing = new Set($input.all().map(i => i.json.email).filter(Boolean));
const ctx = $('Build ICP Query').first().json.ctx;
// Apify rows are already paid for (and skipped forever after this run), so all of them go on; AI Ark is cut to the target.
return $('Normalize + ICP Hard Filter').all().filter(i => !existing.has(i.json.email)).slice(0, ctx.provider === 'apify' ? 200 : ctx.limit);
`,
  );

  /* ── 2. email verification ── */
  // Every lead (Apify and AI Ark) gets a real mailbox check before the AI writes to it: Apify's emails are "on record,
  // not verified at run time" and 22 of the first 100 sent bounced (2026-11-30). The dashboard runs the SMTP check (n8n
  // Code nodes cannot open port 25) and answers per email: ok / invalid / catch_all / unknown / blocked / disposable.
  http(w, "Dashboard: Verify Emails", [10, 0], {
    url: "={{ $env.DASHBOARD_URL }}/api/internal/verify-emails",
    headers: { "x-fenebris-secret": "={{ $env.DASHBOARD_WEBHOOK_SECRET }}" },
    json: "={{ JSON.stringify({ emails: $('Drop Existing Leads').all().map(i => i.json.email), level: $('Build ICP Query').first().json.ctx.bounceLevel || 1 }) }}",
    timeout: 600000,
  });
  w.nodes.find((n) => n.name === "Dashboard: Verify Emails").executeOnce = true;
  code(
    w,
    "Verified Emails",
    [11, 0],
    REPORT_JS + String.raw`
const ctx = $('Build ICP Query').first().json.ctx;
const leads = $('Drop Existing Leads').all();
const res = $input.first().json || {};
if (!Array.isArray(res.results)) {
  const why = String((res.error && (res.error.message || res.error)) || 'no answer').slice(0, 140);
  await reportRun(this.helpers, ctx.runId, 'failed', 'The email check did not answer (' + why + '). Nothing was added to Smartlead; launch again in a few minutes.');
  return [];
}
const by = Object.fromEntries(res.results.map(r => [String(r.email).toLowerCase(), r]));
const out = [];
for (const it of leads) {
  const r = by[String(it.json.email || '').toLowerCase()];
  if (r && r.keep) out.push({ json: { ...it.json, emailStatus: 'VALID', emailCheck: r.verdict, emailCheckReason: r.reason } });
}
if (!out.length) {
  // name the reasons in plain words; "not checked in time" (the server's 6-minute budget ran out) is not a mail-server answer
  const c = {};
  for (const r of res.results) {
    const k = String(r.reason || '').startsWith('not checked in time') ? 'not checked in time' : ({ ok: 'confirmed', invalid: 'do not exist', catch_all: 'catch-all', unknown: 'no answer from their mail server', blocked: 'refused by their mail server', disposable: 'throwaway inbox' })[r.verdict] || r.verdict;
    c[k] = (c[k] || 0) + 1;
  }
  const counts = Object.entries(c).map(([k, v]) => v + ' ' + k).join(', ');
  const level = ctx.bounceLevel || 1;
  const how = level > 1 ? ' To send to them, launch again and pick Level 1 under "Bounce protection" (step 5 of the Launch form, at the bottom); it removes only dead addresses.' : ' Launch again with more leads.';
  await reportRun(this.helpers, ctx.runId, 'stopped', 'No email passed the bounce check at Level ' + level + ' (' + res.results.length + ' checked: ' + counts + ').' + how);
}
return out;
`,
  );

  /* ── 3. live website + pain-point audit ── */
  http(w, "Fetch Website Home Page", [12, 0], {
    method: "GET",
    url: "={{ $json.companyWebsite }}",
    // A normal browser identity: many sites block self-declared bots, which made live sites look "unreachable".
    headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36", Accept: "text/html,application/xhtml+xml", "Accept-Language": "en-US,en;q=0.9" },
    timeout: 20000,
    text: true,
    batching: [5, 500],
  });
  http(w, "PageSpeed: Mobile Performance", [13, 0], {
    method: "GET",
    url: "https://www.googleapis.com/pagespeedonline/v5/runPagespeed",
    query: {
      url: "={{ $('Verified Emails').all()[$itemIndex].json.companyWebsite }}",
      strategy: "mobile",
      category: "performance",
      key: `={{ ${keyExpr("PAGESPEED_API_KEY")} }}`,
    },
    timeout: 90000,
    batching: [3, 1500],
  });
  code(
    w,
    "Site Audit Extract",
    [14, 0],
    String.raw`
// Builds ONLY verifiable facts. The LLM is forbidden from claiming anything not listed in verifiedHooks.
const leads = $('Verified Emails').all();
const sites = $('Fetch Website Home Page').all();
const out = [];
$input.all().forEach((it, i) => {
  const lead = leads[i].json;
  const site = sites[i] ? sites[i].json : {};
  const html = typeof site.data === 'string' ? site.data : '';
  const hdr = {};
  Object.entries(site.headers || {}).forEach(([k, v]) => { hdr[k.toLowerCase()] = v; });
  const reachable = !!html && (site.statusCode || 200) < 400;

  // PageSpeed
  const lh = (it.json && it.json.lighthouseResult) || null;
  const perf = lh && lh.categories && lh.categories.performance ? Math.round(lh.categories.performance.score * 100) : null;
  const lcp = lh && lh.audits && lh.audits['largest-contentful-paint'] ? +(lh.audits['largest-contentful-paint'].numericValue / 1000).toFixed(1) : null;
  const tbt = lh && lh.audits && lh.audits['total-blocking-time'] ? Math.round(lh.audits['total-blocking-time'].numericValue) : null;

  // Tech stack + tracking
  const stack = [];
  if (/cdn\.shopify\.com|Shopify\.theme/i.test(html)) stack.push('Shopify');
  if (/woocommerce/i.test(html)) stack.push('WooCommerce');
  // Magento ships Magento_* modules, mage-init and versioned static paths; a bare "mage/" also matched "image/" everywhere.
  if (/Magento_[A-Z]|data-mage-init|x-magento-init|\/static\/version\d{6,}\//.test(html)) stack.push('Magento');
  if (/wp-content|wp-includes/i.test(html)) stack.push('WordPress');
  if (/wixstatic\.com/i.test(html)) stack.push('Wix');
  if (/squarespace/i.test(html)) stack.push('Squarespace');
  if (/__NEXT_DATA__|\/_next\//i.test(html)) stack.push('Next.js');
  else if (/data-reactroot|react(\.production)?\.min\.js/i.test(html)) stack.push('React');
  const jq = html.match(/jquery[-.\/]?v?(\d+)\.(\d+)(?:\.(\d+))?/i);
  const jqVersion = jq ? jq[1] + '.' + jq[2] + (jq[3] ? '.' + jq[3] : '') : null;
  if (jqVersion) stack.push('jQuery ' + jqVersion);
  const poweredBy = hdr['x-powered-by'] || null;
  if (poweredBy) stack.push(String(poweredBy));

  const hasMetaPixel = /fbq\(|connect\.facebook\.net\/[a-z_A-Z]+\/fbevents\.js/i.test(html);
  const hasGa4 = /gtag\(|googletagmanager\.com\/gtag\/js\?id=G-/i.test(html);
  const hasGtm = /googletagmanager\.com\/gtm\.js/i.test(html);
  const title = (html.match(/<title[^>]*>([^<]*)<\/title>/i) || [])[1] || '';
  const metaDesc = /<meta[^>]+name=["']description["'][^>]+content=["'][^"']{20,}/i.test(html);
  const viewport = /<meta[^>]+name=["']viewport["']/i.test(html);
  // What the company says about itself: meta / og description, top headings and the first visible text of the home page.
  const attr = (re) => ((html.match(re) || [])[1] || '').trim();
  const decode = (t) => t.replace(/&amp;/g, '&').replace(/&#0?39;|&apos;|&rsquo;/g, "'").replace(/&quot;/g, '"').replace(/&nbsp;/g, ' ').replace(/&[a-z#0-9]+;/gi, ' ');
  const describe = decode(attr(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']{10,400})/i)
    || attr(/<meta[^>]+content=["']([^"']{10,400})["'][^>]+name=["']description/i)
    || attr(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']{10,400})/i));
  const body = decode(html.replace(/<(script|style|noscript|svg|nav|footer)[\s\S]*?<\/\1>/gi, ' ').replace(/<!--[\s\S]*?-->/g, ' '));
  const headings = [...body.matchAll(/<h[1-2][^>]*>([\s\S]*?)<\/h[1-2]>/gi)].map(m => m[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()).filter(t => t.length > 3 && t.length < 160).slice(0, 6);
  const visible = body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 900);
  const siteText = [describe, headings.join(' | '), visible].filter(Boolean).join('\n').slice(0, 1400);
  const security = {
    hsts: !!hdr['strict-transport-security'],
    csp: !!hdr['content-security-policy'],
    xFrameOptions: !!hdr['x-frame-options'] || /frame-ancestors/i.test(String(hdr['content-security-policy'] || '')),
  };

  // Verified hooks in priority order
  const hooks = [];
  if ((lcp !== null && lcp > 4) || (perf !== null && perf < 50)) {
    hooks.push({ type: 'SLOW', service: 'WEB_ECOM', evidence: 'Mobile PageSpeed performance score ' + perf + '/100 with Largest Contentful Paint of ' + lcp + 's on the home page (good is <= 2.5s).' });
  }
  if (reachable && !hasMetaPixel && !hasGtm) {
    hooks.push({ type: 'ADS', service: 'DIGITAL_MARKETING', evidence: 'No Meta Pixel' + (hasGa4 ? '' : ' and no GA4/Google Tag Manager') + ' detected on the home page, so paid campaigns cannot be tracked or optimised.' });
  } else if (reachable && !hasGa4 && !hasGtm) {
    hooks.push({ type: 'ADS', service: 'DIGITAL_MARKETING', evidence: 'No GA4 / Google Tag Manager detected on the home page; conversions cannot be attributed.' });
  }
  if (reachable && !security.hsts && !security.csp) {
    hooks.push({ type: 'SEC', service: 'MANAGED_IT', evidence: 'The site is served without HSTS and without a Content-Security-Policy header.' });
  }
  if (jq && Number(jq[1]) < 3) {
    hooks.push({ type: 'DEV', service: 'STAFF_AUG', evidence: 'The home page still loads jQuery ' + jqVersion + ', an end-of-life major version, which points to a stale front-end stack.' });
  }

  out.push({ json: { ...lead, auditFindings: {
    domain: lead.companyDomain, reachable, pageSpeedMobile: perf, lcpSeconds: lcp, totalBlockingTimeMs: tbt,
    hasMetaPixel, hasGa4, hasGtm, https: /^https:/i.test(lead.companyWebsite), securityHeaders: security,
    techStack: stack, metaDescriptionPresent: metaDesc, mobileViewport: viewport, title: title.trim().slice(0, 120),
    siteDescription: describe.slice(0, 300), siteText,
    verifiedHooks: hooks, auditedAt: new Date().toISOString(),
  } } });
});
return out;
`,
  );

  /* ── 4. AI qualification + sequence ── */
  // The client's service catalogue (Services page, app_settings.service_lines) is what every email may offer.
  w.add(
    "DB: Service Catalogue",
    "n8n-nodes-base.postgres",
    2.5,
    [14.5, 0],
    { operation: "executeQuery", query: "select (select value from app_settings where key = 'service_lines') as lines", options: {} },
    { credentials: { postgres: { id: PG_CRED_ID, name: PG_CRED_NAME } }, alwaysOutputData: true, executeOnce: true, onError: "continueRegularOutput" },
  );
  code(
    w,
    "Build LLM Request",
    [15, 0],
    MODEL_JS + "const SYSTEM = " + JSON.stringify(QUALIFY_AND_SEQUENCE_SYSTEM) + ";\nconst DEFAULT_LINES = " + JSON.stringify(DEFAULT_SERVICE_LINES) +
      ";\nconst DEFAULT_DELIVER = " + JSON.stringify(DEFAULT_DELIVER) + ";\nconst BRAND_FACTS = " + JSON.stringify(BRAND_FACTS) + ";\n" + String.raw`
const ctx = $('Build ICP Query').first().json.ctx;
const booking = $env.BOOKING_LINK;
const MODEL = ${keyExpr("OPENAI_MODEL")} || 'gpt-4o';
const sender = $env.SENDER_NAME || 'Aarav Mehta';
if (!booking) throw new Error('BOOKING_LINK env var is required');
const stored = (($('DB: Service Catalogue').first() || {}).json || {}).lines;
const lines = Array.isArray(stored) && stored.length ? stored : DEFAULT_LINES;
const brand = String(ctx.campaignId) === '4238487' ? 'Expert in SEO' : 'TapadiaTech';
// The campaign's own service line first, so the AI leans to what this campaign sells.
const ordered = [...lines].sort((a, b) => (String(b.campaignId) === String(ctx.campaignId)) - (String(a.campaignId) === String(ctx.campaignId)));
const ourServices = ordered.map(l => '- ' + l.name + (String(l.campaignId) === String(ctx.campaignId) ? ' (this campaign)' : '') + ':\n' +
  (l.items || []).map(i => '  - ' + i.name + ' | signals: ' + (i.signals || '-') + ' | deliver: ' + (i.deliver || DEFAULT_DELIVER[String(i.name).toLowerCase()] || i.name)).join('\n')).join('\n');
return $('Site Audit Extract').all().map(it => {
  const l = it.json;
  const user =
    '<prospect>' + JSON.stringify({ first_name: l.firstName, role: l.role, company: l.companyName, website: l.companyWebsite, country: l.country, region: l.region,
      industry: l.industry, employees: l.employeeCount, annual_revenue_usd: l.annualRevenue, headline: l.headline || null, company_about: l.companyAbout || null }) + '</prospect>\n' +
    '<website_text>\n' + (l.auditFindings.siteText || l.auditFindings.title || '(not available)') + '\n</website_text>\n' +
    '<audit>' + JSON.stringify({ verified_hooks: l.auditFindings.verifiedHooks, site_reachable: l.auditFindings.reachable ? true : 'unknown',
      mobile_pagespeed: l.auditFindings.pageSpeedMobile, lcp_seconds: l.auditFindings.lcpSeconds, tech_stack: l.auditFindings.techStack }) + '</audit>\n' +
    '<case_studies>' + (($env.CASE_STUDIES) || '') + '</case_studies>\n' +
    '<booking_link>' + booking + '</booking_link>\n<sender_name>' + sender + '</sender_name>\n' +
    '<brand>' + brand + '</brand>\n<brand_facts>' + (BRAND_FACTS[brand] || '') + '</brand_facts>\n' +
    '<our_services>\n' + ourServices + '\n</our_services>\n' +
    '<offering>' + (ctx.offering || ctx.service || 'none') + '</offering>\n' +
    '<preferred_service_tiebreaker>' + (ctx.service || 'none') + '</preferred_service_tiebreaker>\n' +
    '<ticket_gate>' + ($env.TICKET_GATE === 'off' ? 'off' : 'on') + '</ticket_gate>\n' +
    '<campaign_targeting>' + JSON.stringify({ places: ctx.places || [], industries: (ctx.industriesSel || []).concat(ctx.customIndustries || []),
      roles: ctx.roles || [], revenue: ctx.revenueBand === 'small' ? 'under 100k' : (ctx.anyRevenue || ctx.revenueBand === 'any') ? 'any' : '100k-10M', offering: ctx.offering || null }) + '</campaign_targeting>';
  return { json: { ...l, llmRequest: { model: MODEL, ...tempFor(MODEL, 0.4), ...effortFor(MODEL, 'low'), response_format: { type: 'json_object' },
    messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: user }] } } };
});
`,
  );
  http(w, "AI: Qualify + Generate 4-Step Sequence", [16, 0], {
    url: "https://api.openai.com/v1/chat/completions",
    headers: { Authorization: `=Bearer {{ ${keyExpr("OPENAI_API_KEY")} }}`, "content-type": "application/json" },
    json: "={{ JSON.stringify($json.llmRequest) }}",
    timeout: 120000,
    batching: [3, 1500],
  });
  code(
    w,
    "Parse AI + Qualification Gate",
    [17, 0],
    EMAIL_RULES_JS + REPORT_JS + MODEL_JS + String.raw`
const src = $('Build LLM Request').all();
const ctx = $('Build ICP Query').first().json.ctx;
const booking = $env.BOOKING_LINK;
const SERVICES = ['WEB_ECOM', 'DIGITAL_MARKETING', 'STAFF_AUG', 'MANAGED_IT'];
const DAYS = [0, 3, 7, 11];
// Smartlead custom fields email_1..4 hold ready HTML paragraphs that drop into the campaign's branded template.
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const toHtml = s => String(s).trim().split(/\r?\n\s*\r?\n/).map(p => '<p style="margin:0 0 16px;">' + esc(p.trim()).replace(/\r?\n/g, '<br>') + '</p>').join('');
// The template carries the signature, so a sign-off the model adds anyway is cut.
const stripSignoff = s => String(s).replace(/\n+\s*(best|kind|warm)?\s*regards,?[\s\S]*$/i, '').replace(/\n+\s*(cheers|thanks|best),?\s*\n+\s*jay[\s\S]*$/i, '').trim();
const out = [];
// Quality check: a sequence that breaks the email rules (jargon, salesy or repeated subjects, boilerplate, no concrete
// offer, an "unknown site" pain point) goes back to the model ONCE with the list of problems; the fixed version is used.
const helpers = this.helpers;
async function fixSequence(req, original, problems) {
  const r = await helpers.httpRequest({ method: 'POST', url: 'https://api.openai.com/v1/chat/completions', json: true, timeout: 90000,
    headers: { Authorization: 'Bearer ' + ${keyExpr("OPENAI_API_KEY")}, 'content-type': 'application/json' },
    body: { ...req, ...tempFor(req.model, 0.3), messages: [...req.messages, { role: 'assistant', content: original },
      { role: 'user', content: 'Your JSON breaks these rules:\n- ' + problems.join('\n- ') + '\nFix every one and return the complete JSON again (same keys). Keep the facts; change only the wording.' }] } });
  return JSON.parse(r.choices[0].message.content);
}
const llmItems = $input.all();
// When OpenAI itself refused every request (no credit, bad key, rate limit), the progress card says so instead of
// "the AI did not qualify any lead". The error items only say "status code 429", so one tiny call reads OpenAI's reason.
const aiErrors = llmItems.filter(it => it.json && it.json.error && !it.json.choices);
if (llmItems.length && aiErrors.length === llmItems.length) {
  let reason = apiFailReason('OpenAI', aiErrors[0].json.error);
  try {
    const p = await helpers.httpRequest({ method: 'POST', url: 'https://api.openai.com/v1/chat/completions', json: true, timeout: 20000, ignoreHttpStatusErrors: true, returnFullResponse: true,
      headers: { Authorization: 'Bearer ' + ${keyExpr("OPENAI_API_KEY")}, 'content-type': 'application/json' },
      body: { model: ${keyExpr("OPENAI_MODEL")} || 'gpt-4o', max_completion_tokens: 16, messages: [{ role: 'user', content: 'ok' }] } });
    const e = (p && p.body && p.body.error) || {};
    const t = [e.type, e.code, e.message].join(' ');
    if (/insufficient_quota|credit|billing/i.test(t)) reason = 'OpenAI is out of credit, so no emails could be written. Add credits at platform.openai.com > Settings > Billing (the AI replies use the same account), then launch again.';
    else if (p && p.statusCode === 401) reason = apiFailReason('OpenAI', '401 ' + t);
    else if (p && p.statusCode === 429) reason = 'OpenAI is busy (too many requests right now). Launch again in a few minutes.';
  } catch (e) { /* keep the general reason */ }
  await reportRun(helpers, ctx.runId, 'failed', reason);
  return [];
}
for (let i = 0; i < llmItems.length; i++) await (async (it, i) => {
  const lead = src[i].json;
  let ai;
  try { ai = JSON.parse(it.json.choices[0].message.content); } catch (e) { return; } // unparsable => skipped, never half-synced
  let problems = emailProblems(ai, lead.firstName);
  const firstProblems = problems.slice();
  // Only body problems (jargon, boilerplate, wrong offer, missing paragraphs) pay for a second AI call. Subject-only
  // problems are fixed for free by the subject fallback below: GPT-4o broke the subject rules in 38 of 40 drafts, and
  // rewriting all of them doubled the OpenAI cost per lead.
  const aiRewrite = problems.some(x => !/subject/.test(x));
  if (aiRewrite) {
    try {
      const fixed = await fixSequence(src[i].json.llmRequest, it.json.choices[0].message.content, problems);
      if (fixed && Array.isArray(fixed.emails) && fixed.emails.length === 4) { ai = fixed; problems = emailProblems(ai, lead.firstName); }
    } catch (e) { /* keep the first version; the problems are stored with the lead */ }
  }
  // Last resort: a subject that still breaks the rules (salesy, pushy or repeated) is replaced by a plain one.
  if (Array.isArray(ai.emails)) {
    const co = String(lead.companyName || '').trim() || 'your team';
    const first = String(lead.firstName || '').trim() || co;
    const safe = [co + ' ' + (ai.offer_service ? String(ai.offer_service).toLowerCase() : 'idea'), 'Idea for ' + co, 'Question for ' + first, 'Closing the loop, ' + first];
    const seen = new Set();
    ai.emails.forEach((e, k) => {
      if (!e) return;
      const s = String(e.subject || '');
      const long = s.split(/\s+/).filter(Boolean).length > 7;
      if (!s.trim() || long || BANNED_SUBJECT.test(s) || PUSHY.test(s) || seen.has(s.trim().toLowerCase())) e.subject = safe[k] || 'Note for ' + co;
      seen.add(String(e.subject).trim().toLowerCase());
    });
    problems = emailProblems(ai, lead.firstName);
  }
  const emails = Array.isArray(ai.emails) ? ai.emails : [];
  const emailsOk = emails.length === 4 && emails.every((e, k) => e && e.step === k + 1 && e.subject && e.body && !/\{\{|\}\}|\[(name|company|first)/i.test(e.subject + e.body));
  const ticket = Number.isInteger(ai.estimated_ticket_usd) ? ai.estimated_ticket_usd : 0;
  // HARD GATE: ICP + $1,000+ ticket + valid service + valid sequence. TICKET_GATE=off (config) drops the ticket test only.
  const gateOn = $env.TICKET_GATE !== 'off';
  const serviceName = String(ai.recommended_service || ctx.offering || '').trim();
  const qualified = ai.fits_ticket_threshold === true && (!gateOn || ticket >= 1000) && serviceName.length > 1 && emailsOk;
  let reason = qualified ? null : (ai.disqualify_reason || (gateOn && ticket < 1000 ? 'Estimated ticket below $1,000' : !emailsOk ? 'Invalid email sequence from LLM' : 'Did not fit ICP'));
  if (!qualified) { out.push({ json: { qualified: false, email: lead.email, company: lead.companyName, reason } }); return; }

  const bodies = emails.map(e => stripSignoff(e.body.split(booking).join('the button below'))); // CTA is the template's booking button
  const now = Date.now();
  const sequences = emails.map((e, k) => ({ step: k + 1, subject: e.subject, body: bodies[k], scheduled_at: new Date(now + DAYS[k] * 86400000).toISOString() }));
  const cv = { pain_point: ai.pain_point_tag, pain_point_detail: ai.pain_point_detail, recommended_service: ai.offer_service || serviceName,
    ticket_size: String(ticket), booking_link: booking };
  emails.forEach((e, k) => { cv['subject_' + (k + 1)] = e.subject; cv['email_' + (k + 1)] = toHtml(bodies[k]); });

  out.push({ json: {
    qualified: true, email: lead.email, company: lead.companyName,
    smartleadPayload: { lead_list: [{ email: lead.email, first_name: lead.firstName, last_name: lead.lastName,
      company_name: lead.companyName, website: lead.companyWebsite, linkedin_profile: lead.linkedinUrl, location: lead.country,
      custom_fields: { ...cv, job_title: lead.role } }],
      settings: { ignore_global_block_list: false, ignore_unsubscribe_list: false, ignore_duplicate_leads_in_other_campaign: true } },
    record: {
      email: lead.email, emailStatus: 'VALID', firstName: lead.firstName, lastName: lead.lastName, role: lead.role, linkedinUrl: lead.linkedinUrl,
      companyName: lead.companyName, companyDomain: lead.companyDomain, companyWebsite: lead.companyWebsite, country: lead.country, region: lead.region, timezone: lead.timezone || null, phone: lead.phone || null,
      industry: lead.industry, employeeCount: lead.employeeCount, annualRevenue: lead.annualRevenue, painPoint: ai.pain_point_tag, painPointDetail: ai.pain_point_detail,
      auditFindings: lead.auditFindings, recommendedService: serviceName, qualificationScore: Math.max(0, Math.min(100, Math.round(ai.qualification_score || 0))),
      estimatedTicket: ticket, dossier: { summary: ai.dossier_summary, business: ai.business_summary && ai.business_summary !== 'unknown' ? ai.business_summary : null, opportunity: ai.opportunity_reason || ai.pain_point_detail, discoveryQuestions: ai.discovery_questions, talkingPoints: ai.talking_points,
        offer: ai.offer_service || null, offerLine: ai.offer_line || null, qualityIssues: problems.length ? problems : null, rewritten: aiRewrite, subjectsFixed: firstProblems.some(x => /subject/.test(x)) },
      campaignId: ctx.campaignId, leadSource: lead.leadSource || ctx.provider || 'ai-ark', sequences,
    },
  } });
})(llmItems[i], i);
return out;
`,
  );
  ifNode(w, "Qualified? (Ticket >= $1,000)", [18, 0], "={{ $json.qualified === true }}");
  noop(w, "Disqualified (not synced)", [19, 1.4]);

  /* ── 5. outreach push + DB sync ── */
  http(w, "Smartlead: Add Lead", [19, 0], {
    url: smartleadUrl("/campaigns/{{ $('Build ICP Query').first().json.ctx.campaignId }}/leads"),
    json: "={{ JSON.stringify($json.smartleadPayload) }}",
    timeout: 30000,
    batching: [2, 800],
  });
  code(
    w,
    "Prepare DB Record",
    [20, 0],
    String.raw`
const src = $('Qualified? (Ticket >= $1,000)').all();
return $input.all().map((it, i) => ({ json: { record: { ...src[i].json.record, outreachLeadId: it.json.id || null } } }));
`,
  );
  postgres(
    w,
    "DB: Upsert Lead + 4 Sequence Emails",
    [21, 0],
    `WITH r AS (SELECT $1::jsonb AS d),
l AS (
  INSERT INTO leads (email, email_status, first_name, last_name, role, linkedin_url, company_name, company_domain, company_website,
    country, region, timezone, phone, industry, employee_count, annual_revenue, pain_point, pain_point_detail, audit_findings, recommended_service,
    qualification_score, estimated_ticket, dossier, stage, current_step, outreach_lead_id, campaign_id, source, updated_at)
  SELECT lower(d->>'email'), d->>'emailStatus', d->>'firstName', coalesce(d->>'lastName',''), d->>'role', d->>'linkedinUrl',
    d->>'companyName', d->>'companyDomain', d->>'companyWebsite', d->>'country', d->>'region', nullif(d->>'timezone', ''), nullif(d->>'phone', ''), d->>'industry',
    nullif(d->>'employeeCount','')::int, COALESCE(NULLIF(d->>'annualRevenue','')::int, 0), d->>'painPoint', d->>'painPointDetail', d->'auditFindings',
    d->>'recommendedService', (d->>'qualificationScore')::int, (d->>'estimatedTicket')::int, d->'dossier', 'VERIFIED', 0,
    d->>'outreachLeadId', d->>'campaignId', coalesce(d->>'leadSource','ai-ark'), now()
  FROM r
  ON CONFLICT (email) DO UPDATE SET
    pain_point = EXCLUDED.pain_point, pain_point_detail = EXCLUDED.pain_point_detail, audit_findings = EXCLUDED.audit_findings,
    recommended_service = EXCLUDED.recommended_service, qualification_score = EXCLUDED.qualification_score,
    estimated_ticket = EXCLUDED.estimated_ticket, dossier = EXCLUDED.dossier, timezone = coalesce(EXCLUDED.timezone, leads.timezone), phone = coalesce(EXCLUDED.phone, leads.phone),
    outreach_lead_id = coalesce(EXCLUDED.outreach_lead_id, leads.outreach_lead_id), updated_at = now()
  RETURNING id
),
seq AS (
  INSERT INTO campaign_sequences (lead_id, step, subject, body, scheduled_at, status, updated_at)
  SELECT l.id, s.step, s.subject, s.body, s.scheduled_at, 'SCHEDULED', now()
  FROM l, r, jsonb_to_recordset(r.d->'sequences') AS s(step int, subject text, body text, scheduled_at timestamptz)
  ON CONFLICT (lead_id, step) DO UPDATE SET subject = EXCLUDED.subject, body = EXCLUDED.body,
    scheduled_at = EXCLUDED.scheduled_at, updated_at = now()
    WHERE campaign_sequences.status <> 'SENT'
  RETURNING lead_id
)
SELECT id AS lead_id, (SELECT count(*) FROM seq) AS sequence_rows FROM l;`,
    "={{ [JSON.stringify($json.record)] }}",
  );

  dashboardNotify(
    w,
    "Dashboard: Lead Synced",
    [22, 0],
    "={{ JSON.stringify({ event: 'lead_synced', ingest: false, data: { lead: { companyName: $('Prepare DB Record').all()[$itemIndex].json.record.companyName, email: $('Prepare DB Record').all()[$itemIndex].json.record.email } } }) }}",
  );
  code(
    w,
    "Batch Summary",
    [23, 0],
    String.raw`
const ctx = $('Build ICP Query').first().json.ctx;
const sourced = $('Normalize + ICP Hard Filter').all().length;
const fresh = $('Drop Existing Leads').all().length;
const valid = $('Verified Emails').all().length;
const qualified = $('Prepare DB Record').all().length;
return [{ json: { event: 'batch_finished', ingest: false, data: { runId: ctx.runId || null, source: ctx.source, provider: ctx.provider || 'ai-ark', region: ctx.region, industry: ctx.industry,
  sourced, new_leads: fresh, valid_emails: valid, qualified, rejected: sourced - qualified } } }];
`,
  );
  dashboardNotify(w, "Dashboard: Batch Finished", [24, 0], "={{ JSON.stringify($json) }}");


  /* ── live progress for the dashboard's Launch card (side branches: they never change the items of the main chain) ── */
  const progress = (name, pos, from, data, output = 0) => {
    dashboardNotify(w, name, pos, "={{ JSON.stringify({ event: 'launch_progress', ingest: false, data: Object.assign({ runId: $('Build ICP Query').first().json.ctx.runId }, " + data + ") }) }}");
    w.nodes.find((n) => n.name === name).executeOnce = true;
    w.connect(from, name, output);
  };
  progress("Progress: Searching", [1.5, -1.6], "Build ICP Query", "{ stage: 'searching' }");
  progress("Progress: Found (Apify)", [4, -1.6], "Split Apify Leads", "{ stage: 'filtering', found: $('Split Apify Leads').all().length }");
  progress("Progress: Found (AI Ark)", [4, 1.6], "Split AI Ark People", "{ stage: 'filtering', found: $('Split AI Ark People').all().length }");
  progress("Progress: Already Known", [8, -1.6], "DB: Existing Leads Check", "{ stage: 'filtering', matched: $('Normalize + ICP Hard Filter').all().length, known: $('DB: Existing Leads Check').all().filter(i => i.json && i.json.email).length }");
  progress("Progress: Checking Websites", [12.5, -1.6], "Verified Emails", "{ stage: 'checking', passed: $('Verified Emails').all().length, removed: Math.max(0, $('Drop Existing Leads').all().length - $('Verified Emails').all().length) }");
  progress("Progress: Writing Emails", [14.5, -1.6], "Site Audit Extract", "{ stage: 'writing', writing: $('Site Audit Extract').all().length }");
  progress("Progress: Adding To Smartlead", [18.5, -1.6], "Qualified? (Ticket >= $1,000)", "{ stage: 'adding', qualified: $('Qualified? (Ticket >= $1,000)').all(0).length }");

  /* ── wiring ── */
  w.connect("Build ICP Query", "Use Apify?");
  w.connect("Use Apify?", "DB: Known Companies", 0);
  w.connect("DB: Known Companies", "Apify: Skip Known People");
  w.connect("Apify: Skip Known People", "Apify: Run Leads Finder");
  w.connect("Use Apify?", "AI Ark: People Search", 1);
  w.connect("Apify: Run Leads Finder", "Split Apify Leads");
  w.connect("Split Apify Leads", "Normalize + ICP Hard Filter");
  w.chain(
    "AI Ark: People Search",
    "Split AI Ark People",
    "AI Ark: Export Verified Email",
    "Normalize + ICP Hard Filter",
    "DB: Existing Leads Check",
    "Drop Existing Leads",
  );
  w.chain("Drop Existing Leads", "Dashboard: Verify Emails", "Verified Emails");
  w.chain(
    "Verified Emails",
    "Fetch Website Home Page",
    "PageSpeed: Mobile Performance",
    "Site Audit Extract",
    "DB: Service Catalogue",
    "Build LLM Request",
    "AI: Qualify + Generate 4-Step Sequence",
    "Parse AI + Qualification Gate",
    "Qualified? (Ticket >= $1,000)",
  );
  w.connect("Qualified? (Ticket >= $1,000)", "Smartlead: Add Lead", 0);
  w.connect("Qualified? (Ticket >= $1,000)", "Disqualified (not synced)", 1);
  w.chain(
    "Smartlead: Add Lead",
    "Prepare DB Record",
    "DB: Upsert Lead + 4 Sequence Emails",
    "Dashboard: Lead Synced",
    "Batch Summary",
    "Dashboard: Batch Finished",
  );

  return w;
}
