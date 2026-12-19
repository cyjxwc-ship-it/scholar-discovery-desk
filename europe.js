// europe.js — Europe PMC 作者发现（浏览器原生 ES 模块）
// 依赖：fetch、AbortController（浏览器原生）。无第三方依赖。
//
// 官方接口：https://www.ebi.ac.uk/europepmc/webservices/rest/search
//   query=...&resultType=core&format=json&pageSize=...
//
// 设计要点：
// 1. 标题/摘要/主题搜索，限定近 5 年（PUB_YEAR 范围）。
// 2. 只保留有明确作者单位的候选（authorAffiliationDetailsList 非空）。
// 3. 解析 ORCID、机构、country 二字码、明确个人 email（仅当能确认属于该人）。
// 4. 按 ORCID 合并；无 ORCID 用「文献ID:位次」作 id。
// 5. 前最多 80 人。超时 12 秒。

const EUROPE_PMC_ENDPOINT = 'https://www.ebi.ac.uk/europepmc/webservices/rest/search';
const REQUEST_TIMEOUT_MS = 12000;
const MAX_PERSONS = 80;
const YEARS_BACK = 5;

// ---- 内部工具 ----

/** 当前年份，按本地时区。 */
function currentYear() {
  return new Date().getFullYear();
}

/** 构造近 5 年的 query 片段：PUB_YEAR:[from TO to]（含今年共 5 年）。 */
function buildYearRange() {
  const y = currentYear();
  const from = y - (YEARS_BACK - 1);
  return `(PUB_YEAR:[${from} TO ${y}])`;
}

/** 转义 query 中的特殊字符，避免破坏 Europe PMC query 语法。 */
function escapeQuery(q) {
  return String(q).replace(/["()]/g, ' ').trim();
}

/**
 * 规范化 ORCID：去前缀、去破折号、支持末尾 X。
 * 返回带连字符的标准 XXXX-XXXX-XXXX-XXXX（小写），非法返回 null。
 */
function normalizeOrcid(raw) {
  if (!raw) return null;
  let s = String(raw).trim().toLowerCase();
  s = s.replace(/^https?:\/\/orcid\.org\//i, '').replace(/-/g, '');
  if (!/^\d{15}[0-9x]$/.test(s)) return null;
  return s.slice(0, 4) + '-' + s.slice(4, 8) + '-' + s.slice(8, 12) + '-' + s.slice(12, 16);
}

/**
 * 从 affiliation 文本中提取国家二字码。
 * Europe PMC 的 affiliation 末尾常以国家结尾（如 "... Newcastle upon Tyne UK."）。
 * 取最后一段、去标点，与已知二字码集合比对。
 */
const COUNTRY_CODES = new Set([
  'US', 'GB', 'UK', 'CN', 'DE', 'FR', 'JP', 'IN', 'BR', 'CA', 'AU', 'KR',
  'ES', 'IT', 'NL', 'SE', 'CH', 'NO', 'DK', 'FI', 'BE', 'AT', 'IE', 'PT',
  'PL', 'RU', 'MX', 'AR', 'CL', 'CO', 'ZA', 'EG', 'NG', 'KE', 'SA', 'AE',
  'IL', 'IR', 'TR', 'GR', 'CZ', 'HU', 'RO', 'SK', 'SI', 'HR', 'RS', 'BG',
  'EE', 'LV', 'LT', 'IS', 'LU', 'MT', 'CY', 'SG', 'MY', 'TH', 'ID', 'PH',
  'VN', 'TW', 'HK', 'NZ', 'PK', 'BD', 'LK', 'UA', 'BY', 'KZ', 'UY', 'PE',
  'VE', 'EC', 'BO', 'PY', 'UY', 'CR', 'PA', 'GT', 'CU', 'DO', 'JM', 'TT',
]);

const regions=new Intl.DisplayNames(['en'],{type:'region'})
const countries=new Map([...COUNTRY_CODES].map(x=>[regions.of(x).toLowerCase(),x]))
for(const [k,v] of Object.entries({'usa':'US','u.s.a':'US','uk':'GB','u.k':'GB','england':'GB','scotland':'GB','republic of korea':'KR','south korea':'KR','p.r. china':'CN',"people's republic of china":'CN','the netherlands':'NL','taiwan':'TW','turkey':'TR'}))countries.set(k,v)
function extractCountryCode(affil){
 const last=affil.replace(/\S+@\S+/g,'').replace(/(?:electronic address|email|e-mail)\s*:.*$/i,'').replace(/[.;,\s]+$/,'').split(/[,;]/).pop().trim()
 if(/^[A-Z]{2}$/.test(last)&&COUNTRY_CODES.has(last))return last==='UK'?'GB':last
 return countries.get(last.toLowerCase())||null
}

/**
 * 提取机构主名（affiliation 的首个机构片段）。
 * 通常取第一个逗号前的内容。
 */
function extractAffiliationName(affil) {
  if (!affil) return null;
  const s = affil.replace(/[.;]+$/, '').trim();
  const first = s.split(',')[0].trim();
  return first || null;
}

/**
 * 提取 email。Europe PMC 偶尔在 affiliation 或 abstract 里出现通讯邮箱。
 * 仅当邮箱「能确认属于该人」时返回——判定规则：
 *   - 邮箱出现在该作者自己的 affiliation 文本内（同一 affiliation 字符串），视为属于该人。
 *   - 仅出现在 abstract / 期刊级字段、无法归属到具体作者的不取。
 * 返回 {email} 或 null。
 */
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;

function extractPersonalEmail(authorAffiliations) {
  if (!authorAffiliations || authorAffiliations.length === 0) return null;
  for (const aff of authorAffiliations) {
    const text = aff && aff.affiliation ? aff.affiliation : '';
    if (!text) continue;
    const m = text.match(EMAIL_RE);
    if (m) return m[0].toLowerCase();
  }
  return null;
}

/** 去除 HTML/简单标签，trim。 */
function stripHtml(s) {
  if (!s) return '';
  return String(s).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

/** 构造文献 URL（优先 fullTextUrlList 中 DOI 链接，回退 PMID）。 */
function buildArticleUrl(result) {
  if (result && result.fullTextUrlList && result.fullTextUrlList.fullTextUrl) {
    const urls = result.fullTextUrlList.fullTextUrl;
    const doiUrl = urls.find((u) => u.documentStyle === 'doi' && u.url);
    if (doiUrl) return doiUrl.url;
    const any = urls.find((u) => u.url);
    if (any) return any.url;
  }
  if (result && result.pmid) {
    return 'https://europepmc.org/article/MED/' + result.pmid;
  }
  if (result && result.id) {
    return 'https://europepmc.org/article/' + (result.source || 'MED') + '/' + result.id;
  }
  return null;
}

/** 从 result 抽取单篇论文信息。 */
function extractPaper(result) {
  if (!result) return null;
  const title = stripHtml(result.title) || null;
  const year = result.pubYear ? Number(result.pubYear) : (result.journalInfo && result.journalInfo.yearOfPublication) || null;
  const doi = result.doi || null;
  const url = buildArticleUrl(result);
  return { title, year, doi, url };
}

/**
 * 主函数：使用 Europe PMC 官方 REST search（resultType=core）搜索 query，
 * 标题/摘要/主题搜索近 5 年文献，解析作者，按 ORCID 合并，返回前 80 人。
 *
 * @param {string} query  搜索词（如 "CORS" 或 "graph neural networks"）
 * @returns {Promise<Array<{id,name,affiliation,country,email,orcid,url,source,papers}>>}
 * @throws {Error} 中文原因：参数缺失 / CORS / 超时 / 服务异常
 */
export async function europe(query) {
  if (!query || typeof query !== 'string' || !query.trim()) {
    throw new Error('搜索词缺失');
  }
  const q = escapeQuery(query);
  if (!q) {
    throw new Error('搜索词经转义后为空');
  }

  // Europe PMC query：标题或摘要中含搜索词，并限定近 5 年。
  // 注意：Europe PMC 字段搜索不支持引号包裹短语，直接用 TITLE:词 / ABSTRACT:词。
  const fullQuery = `((TITLE:${q} OR ABSTRACT:${q}) AND ${buildYearRange()})`;
  const params = new URLSearchParams({
    query: fullQuery,
    resultType: 'core',
    format: 'json',
    pageSize: '32', // 拉够候选，前端再截 80 人
  });
  const url = EUROPE_PMC_ENDPOINT + '?' + params.toString();

  const headers = { 'Accept': 'application/json' };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let resp;
  try {
    resp = await fetch(url, { method: 'GET', headers, signal: AbortSignal.timeout(13000) });
  } catch (e) {
    clearTimeout(timer);
    const msg = String(e && e.message ? e.message : e);
    if (controller.signal.aborted || /abort|timeout/i.test(msg)) {
      throw new Error('Europe PMC 请求超时（12 秒未响应）');
    }
    if (/Failed to fetch|NetworkError|Load failed|CORS|cross-origin/i.test(msg)) {
      throw new Error('浏览器跨域或网络拦截，无法访问 Europe PMC（CORS）');
    }
    throw new Error('网络请求失败，请检查浏览器网络连接');
  }
  clearTimeout(timer);

  if (!resp.ok) {
    const status = resp.status;
    if (status === 429) throw new Error('Europe PMC 请求过于频繁，请稍后再试（限流）');
    if (status >= 500) throw new Error('Europe PMC 服务端异常，请稍后再试');
    if (status === 400) throw new Error('搜索词不合法');
    throw new Error('Europe PMC 接口返回异常状态：' + status);
  }

  let json;
  try {
    json = await resp.json();
  } catch (e) {
    throw new Error('Europe PMC 返回内容无法解析为 JSON');
  }

  const results = (json && json.resultList && json.resultList.result) || [];
  if (results.length === 0) {
    return [];
  }

  // ---- 解析作者，按 ORCID 合并 ----
  // key: orcid 标准串（无 ORCID 用 fallback id）
  const persons = new Map();

  for (const result of results) {
    const paper = extractPaper(result);
    if (!paper) continue;

    const authors = (result.authorList && result.authorList.author) || [];
    if (authors.length === 0) continue;

    for (let i = 0; i < authors.length; i++) {
      const a = authors[i];

      // 必须有明确作者单位
      const affilDetails = a.authorAffiliationDetailsList &&
                           a.authorAffiliationDetailsList.authorAffiliation;
      if (!affilDetails || affilDetails.length === 0) continue;

      const affilStrings = affilDetails
        .map((x) => x && x.affiliation ? x.affiliation : null)
        .filter(Boolean);
      if (affilStrings.length === 0) continue;

      // ORCID
      let orcid = null;
      if (a.authorId && a.authorId.type === 'ORCID' && a.authorId.value) {
        orcid = normalizeOrcid(a.authorId.value);
      }

      // 姓名
      const name = a.fullName ||
                   ((a.firstName || '') + ' ' + (a.lastName || '')).trim() || null;
      if (!name) continue;

      // 机构主名（取第一个 affiliation 的首个机构片段）
      const affiliation = affilStrings[0].replace(/\S+@\S+/g,'').replace(/[.;,\s]+$/,'');

      // 国家二字码（从所有 affiliation 中找，取首个命中）
      let country = null;
      for (const s of affilStrings) {
        country = extractCountryCode(s);
        if (country) break;
      }

      // 明确个人 email（仅出现在该作者自己的 affiliation 内才取）
      const candidate = extractPersonalEmail(affilDetails);
      const family=(a.lastName||'').toLowerCase().replace(/[^a-z]/g,'');
      const email=candidate && family.length>=4 && candidate.split('@')[0].includes(family) ? candidate : null;

      // id：优先 ORCID，否则用「文献ID:位次」
      const id = orcid
        ? ('orcid:' + orcid)
        : ((result.source || 'MED') + ':' + (result.id || '') + ':' + (i + 1));

      if (persons.has(id)) {
        const p = persons.get(id);
        // 合并 papers（去重：按 doi 或 url）
        const exists = p.papers.some((pp) =>
          (pp.doi && paper.doi && pp.doi === paper.doi) ||
          (pp.url && paper.url && pp.url === paper.url));
        if (!exists) p.papers.push(paper);

        // 补全缺失字段（若本次解析更完整）
        if (!p.affiliation && affiliation) p.affiliation = affiliation;
        if (!p.country && country) p.country = country;
        if (!p.email && email) p.email = email;
      } else {
        persons.set(id, {
          id,
          name,
          affiliation: affiliation || null,
          country: country || null,
          email: email || null,
          orcid: orcid || null,
          url: orcid ? ('https://orcid.org/' + orcid) : null,
          source: 'Europe PMC',
          papers: [paper],
        });
      }
    }
  }

  // ---- 截前 80 人 ----
  const out = [];
  for (const p of persons.values()) {
    out.push(p);
    if (out.length >= MAX_PERSONS) break;
  }
  return out;
}

