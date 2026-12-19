// scholars.js — 浏览器原生 ES 模块，实时学术作者检索（主题论文驱动）
// 数据源：OpenAlex（主，提供 h_index）+ Crossref（兜底论文）
// 核心策略：默认按"主题"搜论文（不按人名搜作者）→ 取前 50 篇 → 合并去重作者
//           → 批量 authors 富化（h/orcid/机构/counts_by_year）→ 按"命中主题论文数"排序。
// 规则：h 仅标实际数据源；无默认 key；apiKey 严禁传给 Crossref 或写入错误消息。
// 支持 options.apiKey / options.limit / options.doi（以 DOI 查相关文章，排除种子作者）。
// L3 实现，不部署、不递归派发。

const OPENALEX_BASE = 'https://api.openalex.org';
const CROSSREF_BASE = 'https://api.crossref.org';

// ---- 内部工具 ----

export let personal=false
async function oaGetJson(url, unused, signal) {
  const endpoint=new URL(url)
  let res
  if(globalThis.location && (location.hostname==='127.0.0.1'||location.hash==='#personal')){
   try{
    res=await fetch('http://127.0.0.1:18762/oa',{method:'POST',headers:{'Content-Type':'application/json','X-Scholar-Desk':'1'},body:JSON.stringify({path:endpoint.pathname+endpoint.search}),signal:AbortSignal.any([signal,AbortSignal.timeout(16500)].filter(Boolean))})
    personal=res.ok
    if(!res.ok)res=null
   }catch{personal=false}
  }
  if(!res)res=await fetch(endpoint,{signal:AbortSignal.any([signal,AbortSignal.timeout(12000)].filter(Boolean))})
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    // 错误消息中不包含 apiKey。
    const tag = res.status === 429 ? 'OpenAlex rate-limited (429)' : `OpenAlex HTTP ${res.status}`;
    const err = new Error(tag);
    err.status = res.status;
    err.body = body;
    err.endpoint = 'openalex';
    if (res.status === 429) err.rateLimited = true;
    throw err;
  }
  return res.json();
}

// Crossref 请求：绝不携带 apiKey（不设 Authorization 头）。
async function crGetJson(url, signal) {
  const res = await fetch(url, { headers: { Accept: 'application/json' }, signal });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    const err = new Error(`Crossref HTTP ${res.status}`);
    err.status = res.status;
    err.body = body;
    err.endpoint = 'crossref';
    throw err;
  }
  return res.json();
}

function normDoi(doi) {
  if (!doi) return null;
  let d = String(doi).trim();
  d = d.replace(/^https?:\/\/(dx\.)?doi\.org\//i, '');
  return d || null;
}

// 当前自然年起算的近 5 年（含今年）
function recentYearRange() {
  const now = new Date();
  const y = now.getUTCFullYear();
  return { fromYear: y - 4, toYear: y }; // 近 5 个自然年：y-4, y-3, y-2, y-1, y
}

// 由 counts_by_year 计算近 5 自然年 works_count 总计
function recentWorksTotal(countsByYear) {
  if (!Array.isArray(countsByYear)) return null;
  const { fromYear, toYear } = recentYearRange();
  let total = 0;
  let hasAny = false;
  for (const c of countsByYear) {
    const yr = c?.year;
    if (typeof yr === 'number' && yr >= fromYear && yr <= toYear) {
      total += Number(c?.works_count) || 0;
      hasAny = true;
    }
  }
  return hasAny ? total : null;
}

// 从富化后的 author 对象取机构类型（优先 last_known_institutions，回退 affiliations）
function pickInstitutionType(author) {
  const inst = author?.last_known_institutions?.[0]?.type ||
               author?.affiliations?.[0]?.institution?.type;
  return inst || null;
}
function pickCountry(author) {
  const inst = author?.last_known_institutions?.[0] ||
               author?.affiliations?.[0]?.institution;
  return inst?.country_code || null;
}
function pickAffiliation(author) {
  const inst = author?.last_known_institutions?.[0] ||
               author?.affiliations?.[0]?.institution;
  return inst?.display_name || null;
}

// OpenAlex work → 标准 paper（仅命中主题论文）
function workToPaper(w) {
  const doi = w?.doi ? normDoi(w.doi) : null;
  return {
    title: w?.title || w?.display_name || null,
    doi,
    year: w?.publication_year ?? null,
    url: doi ? `https://doi.org/${doi}` : (w?.id || null)
  };
}

// 由 OpenAlex 富化 author 对象 + 命中论文数 构建标准 item
function enrichedAuthorToItem(author, hitCount, papers) {
  const hVal = author?.summary_stats?.h_index;
  const hasH = typeof hVal === 'number';
  return {
    id: author?.id || null,
    name: author?.display_name || null,
    affiliation: pickAffiliation(author),
    country: pickCountry(author),
    orcid: author?.orcid || null,
    works: author?.works_count ?? null,
    recentWorks: recentWorksTotal(author?.counts_by_year),
    type: pickInstitutionType(author), // 机构类型
    h: hasH ? hVal : null,
    hSource: hasH ? 'openalex' : null,
    oaUpdated: author?.updated_date?.slice(0,10)||'',
    source: 'openalex',
    url: author?.id || null,
    papers: papers || []
  };
}

// ---- OpenAlex：主题搜论文 ----

// 取近 5 年内匹配主题的前 N 篇 works（保留 OpenAlex 搜索相关度排序，不按引用量排序）
async function searchTopicWorks(topic, perPage, apiKey, signal) {
  const { fromYear } = recentYearRange();
  const url = `${OPENALEX_BASE}/works?search=${encodeURIComponent(topic)}` +
    `&filter=from_publication_date:${fromYear}-01-01` +
    `&select=id,doi,title,publication_year,authorships,primary_location,cited_by_count` +
    `&per_page=${Math.min(perPage, 200)}`;
  const data = await oaGetJson(url, apiKey, signal);
  return data?.results || [];
}

// 批量富化作者：用 /authors?filter=openalex:A1|A2|... 一次取多个作者（≤100/批）
// 注意 OpenAlex OR 语法：前缀只写一次，如 openalex:A1|A2|A3（不可写 openalex:A1|openalex:A2）
async function enrichAuthors(authorIds, apiKey, signal) {
  if (!authorIds.length) return new Map();
  const ids = authorIds.map(id => id.replace(/^https?:\/\/openalex\.org\//i, ''));
  const out = new Map(); // openalexId -> author object
  const BATCH = 100;
  for (let i = 0; i < ids.length; i += BATCH) {
    const slice = ids.slice(i, i + BATCH);
    // 正确 OR 语法：openalex:<first>|<second>|<third>
    const filter = `openalex:${slice.join('|')}`;
    const url = `${OPENALEX_BASE}/authors?filter=${filter}` +
      `&select=id,display_name,orcid,works_count,cited_by_count,summary_stats,affiliations,last_known_institutions,counts_by_year,updated_date` +
      `&per_page=${Math.min(slice.length, 200)}`;
    const data = await oaGetJson(url, apiKey, signal);
    for (const a of (data?.results || [])) {
      out.set(a.id, a);
    }
  }
  return out;
}

// 批量取多个 work id 的元数据（用于 related_works 解析）
async function fetchWorksByIds(workIds, apiKey, signal) {
  if (!workIds.length) return [];
  const ids = workIds.map(id => id.replace(/^https?:\/\/openalex\.org\//i, ''));
  const out = [];
  const BATCH = 100;
  for (let i = 0; i < ids.length; i += BATCH) {
    const slice = ids.slice(i, i + BATCH);
    // 正确 OR 语法：openalex:<first>|<second>|...
    const filter = `openalex:${slice.join('|')}`;
    const url = `${OPENALEX_BASE}/works?filter=${filter}` +
      `&select=id,doi,title,publication_year,authorships,primary_location&per_page=${Math.min(slice.length, 200)}`;
    const data = await oaGetJson(url, apiKey, signal);
    out.push(...(data?.results || []));
  }
  return out;
}

// 按 DOI 取 OpenAlex work（用于"以 DOI 查相关文章"）
async function fetchWorkByDoi(doi, apiKey, signal) {
  const d = normDoi(doi);
  if (!d) return null;
  const url = `${OPENALEX_BASE}/works/doi:${encodeURIComponent(d)}` +
    `?select=id,doi,title,publication_year,referenced_works,authorships,primary_location,cited_by_count`;
  try {
    const data = await oaGetJson(url, apiKey, signal);
    return data || null;
  } catch (e) {
    if (e.status === 404) return null;
    throw e;
  }
}

// ---- Crossref：主题兜底（query.title） ----

// Crossref type 中代表"期刊或会议论文"的合法集合（排除 Acknowledgment/Reviewers 等非论文）
const CROSSREF_PAPER_TYPES = new Set([
  'journal-article',
  'proceedings-article',
  'conference-paper',
  'posted-content',
  'preprint'
]);

// Crossref author.ORCID 可能是裸 ID 或完整 URL；统一为完整 URL，避免重复前缀
function normalizeOrcidUrl(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  if (!s) return null;
  // 已是完整 URL
  if (/^https?:\/\/orcid\.org\//i.test(s)) return s;
  // 裸 ID（如 0000-0002-1825-0097）
  const stripped = s.replace(/^orcid\.org\//i, '').replace(/^https?:\/\//i, '');
  if (/^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/i.test(stripped)) {
    return `https://orcid.org/${stripped}`;
  }
  return null;
}

// OpenAlex 无主题命中时，用 Crossref query.title 兜底。
// 过滤：近 5 年 + 期刊或会议论文类型；排除 Acknowledgment/Reviewers 等非论文。
async function crossrefTopicFallback(topic, rows, signal) {
  const { fromYear, toYear } = recentYearRange();
  const url = `${CROSSREF_BASE}/works?query.title=${encodeURIComponent(topic)}` +
    `&filter=from-pub-date:${fromYear}-01-01,until-pub-date:${toYear}-12-31,type:journal-article,type:proceedings-article,type:posted-content` +
    `&select=DOI,title,author,published,container-title,type,is-referenced-by-count` +
    `&rows=${Math.min(rows, 200)}`;
  // 不传 apiKey。
  const data = await crGetJson(url, signal);
  let items = data?.message?.items || [];
  // 二次过滤：仅保留明确论文类型，剔除 Acknowledgment/Reviewers 等异常标题
  items = items.filter(it => {
    const t = it?.type;
    if (t && !CROSSREF_PAPER_TYPES.has(t)) return false;
    const title = (it?.title?.[0] || '').toLowerCase();
    if (/^(acknowledgment|acknowledgement|reviewer|reviewers|editorial|erratum|correction)/i.test(title)) return false;
    return true;
  });
  return items;
}

// 将 Crossref items 转为去重作者 items。
// 合并规则：ORCID 存在 → 按 ORCID 合并同人；无 ORCID → 用 doi+作者位次 唯一 id（不按姓名合并）。
// 匿名无名者（无 name 且无 orcid）剔除。
function crossrefItemsToAuthors(items) {
  const byKey = new Map(); // key -> item
  for (const it of items) {
    const dateParts = it?.published?.['date-parts']?.[0] || [];
    const paper = {
      title: it?.title?.[0] || null,
      doi: normDoi(it?.DOI),
      year: dateParts[0] || null,
      url: it?.DOI ? `https://doi.org/${normDoi(it.DOI)}` : null
    };
    const authors = it?.author || [];
    authors.forEach((a, idx) => {
      const orcid = normalizeOrcidUrl(a.ORCID);
      const name = [a.given, a.family].filter(Boolean).join(' ') || null;
      const affil = a.affiliation?.[0]?.name || null;
      // 剔除匿名无名者：无 ORCID 且无 name
      if (!orcid && !name) return;
      // key：ORCID 优先；否则 doi+位次（无 ORCID 时不按姓名合并）
      const key = orcid || `cr:${paper.doi || 'nodoi'}#${idx}`;
      if (!byKey.has(key)) {
        byKey.set(key, {
          id: key,
          name,
          affiliation: affil,
          country: null, // Crossref author.affiliation 不含国家码
          orcid,
          works: null, recentWorks: null, type: null,
          h: null, hSource: null,
          source: 'crossref', url: orcid || paper.url, papers: []
        });
      }
      byKey.get(key).papers.push(paper);
    });
  }
  return [...byKey.values()];
}

// ---- 主入口 ----

/**
 * 按"主题"检索学者与论文。
 * @param {string} query - 主题（如 "graph neural networks"）。不按人名搜。
 * @param {object} [options]
 * @param {string} [options.apiKey] - OpenAlex API key（可选；绝不会传给 Crossref）。
 * @param {number} [options.limit=10] - 返回作者数量上限。
 * @param {number} [options.topicWorks=50] - 主题检索取多少篇论文（默认前 50）。
 * @param {number} [options.papersPerAuthor=10] - 每作者保留的命中主题论文数上限。
 * @param {string} [options.doi] - 以 DOI 查相关文章（query 为空时使用；排除种子作者）。
 * @param {number} [options.relatedLimit=10] - 相关文章数量上限。
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<{items: Array, errors: Array<string>}>}
 */
export async function searchScholars(query, options = {}) {
  const opts = options || {};
  const apiKey = null;
  const limit = Math.max(1, Math.min(opts.limit ?? 10, 200));
  const topicWorks = Math.max(1, Math.min(opts.topicWorks ?? 50, 200));
  const papersPerAuthor = Math.max(0, Math.min(opts.papersPerAuthor ?? 10, 200));
  const signal = opts.signal ?? undefined;
  const errors = [];
  const items = [];

  // ===== 模式 A：以 DOI 查相关文章（排除种子作者） =====
  if (opts.doi) {
    const doi = opts.doi;
    const relatedLimit = Math.max(1, Math.min(opts.relatedLimit ?? 10, 200));

    let seedWork = null;
    let seedLookupFailed = false;
    try {
      seedWork = await fetchWorkByDoi(doi, apiKey, signal);
    } catch (e) {
      errors.push(`OpenAlex DOI lookup failed: ${e.message}`);
      seedLookupFailed = true;
    }

    if (seedWork) {
      const seedAuthorIds = new Set(
        (seedWork.authorships || [])
          .map(s => s?.author?.id)
          .filter(Boolean)
      );

      // 相关文章：referenced_works + cited_by（引用该文的文章）
      const refs = seedWork.referenced_works || [];
      const seedOaId = seedWork.id.replace(/^https?:\/\/openalex\.org\//i, '');
      const citingUrl = `${OPENALEX_BASE}/works?filter=cited_by:${seedOaId}` +
        `&select=id,doi,title,publication_year,authorships,primary_location&per_page=${Math.min(relatedLimit, 200)}`;
      let citing = [];
      try {
        const cdata = await oaGetJson(citingUrl, apiKey, signal);
        citing = cdata?.results || [];
      } catch (e) {
        errors.push(`OpenAlex cited_by fetch failed: ${e.message}`);
      }

      const seen = new Set([seedWork.id]);
      const relatedIds = [];
      for (const r of refs) {
        if (r && !seen.has(r)) { relatedIds.push(r); seen.add(r); }
      }
      for (const c of citing) {
        if (c?.id && !seen.has(c.id)) seen.add(c.id);
      }

      let refWorks = [];
      if (relatedIds.length) {
        try {
          refWorks = await fetchWorksByIds(relatedIds.slice(0, relatedLimit), apiKey, signal);
        } catch (e) {
          errors.push(`OpenAlex related-works fetch failed: ${e.message}`);
        }
      }

      const relatedPapers = [
        ...(seedWork ? [workToPaper(seedWork)] : []),
        ...refWorks.map(workToPaper),
        ...citing.map(workToPaper)
      ].slice(0, relatedLimit);

      // 从相关 work 提取作者，排除种子作者
      const allWorks = [...refWorks, ...citing].filter(Boolean);
      const authorMap = new Map(); // openalexId -> {papers, name, orcid}
      for (const w of allWorks) {
        for (const s of (w.authorships || [])) {
          const aid = s?.author?.id;
          if (!aid) continue;
          // 排除种子论文作者
          if (seedAuthorIds.has(aid)) continue;
          if (!authorMap.has(aid)) {
            authorMap.set(aid, {
              id: aid,
              name: s?.author?.display_name || null,
              orcid: s?.author?.orcid || null,
              affiliation: s?.institutions?.[0]?.display_name ||
                           s?.raw_affiliation_strings?.[0] || null,
              country: s?.institutions?.[0]?.country_code || null,
              papers: []
            });
          }
          authorMap.get(aid).papers.push(workToPaper(w));
        }
      }

      // 排序：按命中相关论文数降序
      const ranked = [...authorMap.values()]
        .sort((a, b) => b.papers.length - a.papers.length)
        .slice(0, limit);

      // 批量富化（h / 机构类型 / recentWorks）
      if (ranked.length) {
        try {
          const enriched = await enrichAuthors(ranked.map(r => r.id), apiKey, signal);
          for (const r of ranked) {
            const a = enriched.get(r.id);
            const hVal = a?.summary_stats?.h_index;
            const hasH = typeof hVal === 'number';
            items.push({
              id: r.id,
              name: a?.display_name || r.name,
              affiliation: (a && pickAffiliation(a)) || r.affiliation,
              country: (a && pickCountry(a)) || r.country,
              orcid: (a?.orcid) || r.orcid,
              works: a?.works_count ?? null,
              recentWorks: a ? recentWorksTotal(a.counts_by_year) : null,
              type: a ? pickInstitutionType(a) : null,
              h: hasH ? hVal : null,
              hSource: hasH ? 'openalex' : null,
              oaUpdated: a?.updated_date?.slice(0,10)||'',
              source: 'openalex-related',
              url: r.id,
              papers: r.papers.slice(0, papersPerAuthor)
            });
          }
        } catch (e) {
          errors.push(`OpenAlex author enrichment failed: ${e.message}`);
          // 降级：用 work 内联的 authorship 信息（无 h / recentWorks / type）
          for (const r of ranked) {
            items.push({
              id: r.id, name: r.name, affiliation: r.affiliation, country: r.country,
              orcid: r.orcid, works: null, recentWorks: null, type: null,
              h: null, hSource: null, source: 'openalex-related', url: r.id,
              papers: r.papers.slice(0, papersPerAuthor)
            });
          }
        }
      }

      // 无作者时也返回相关论文匿名条目
      if (!items.length && relatedPapers.length) {
        items.push({
          id: null, name: null, affiliation: null, country: null, orcid: null,
          works: null, recentWorks: null, type: null,
          h: null, hSource: null, source: 'openalex-related', url: null,
          papers: relatedPapers
        });
      }

      return { items, errors };
    }

    // 种子 DOI 查找失败（含限流）或 OpenAlex 无该 DOI：
    // 不返回种子作者、不返回种子论文本身（验收：DOI 种子失败不能返回种子作者）。
    // Crossref 单 work 端点也无法提供"相关文章"，故仅返回 errors。
    if (!errors.length) errors.push('No related works found for DOI (seed lookup failed or not found)');
    return { items, errors };
  }

  // ===== 模式 B：按主题检索（默认路径） =====
  if (!query || !String(query).trim()) {
    return { items, errors: ['query (topic) is required (unless options.doi is provided)'] };
  }

  let works = [];
  try {
    works = await searchTopicWorks(query, topicWorks, apiKey, signal);
  } catch (e) {
    errors.push(`OpenAlex topic search failed: ${e.message}`);
  }

  if (works.length) {
    // 1) 合并去重作者，统计命中主题论文数
    const authorMap = new Map(); // openalexId -> {id, name, orcid, affiliation, country, papers}
    for (const w of works) {
      const paper = workToPaper(w);
      for (const s of (w.authorships || [])) {
        const aid = s?.author?.id;
        if (!aid) continue;
        if (!authorMap.has(aid)) {
          authorMap.set(aid, {
            id: aid,
            name: s?.author?.display_name || null,
            orcid: s?.author?.orcid || null,
            affiliation: s?.institutions?.[0]?.display_name ||
                         s?.raw_affiliation_strings?.[0] || null,
            country: s?.institutions?.[0]?.country_code || null,
            papers: []
          });
        }
        authorMap.get(aid).papers.push(paper);
      }
    }

    // 2) 按命中主题论文数降序排序，取前 limit
    const ranked = [...authorMap.values()]
      .sort((a, b) => b.papers.length - a.papers.length)
      .slice(0, limit);

    // 3) 批量 authors 富化（不逐人请求）
    if (ranked.length) {
      try {
        const enriched = await enrichAuthors(ranked.map(r => r.id), apiKey, signal);
        for (const r of ranked) {
          const a = enriched.get(r.id);
          if (a) {
            items.push(enrichedAuthorToItem(a, r.papers.length, r.papers.slice(0, papersPerAuthor)));
          } else {
            // 富化缺失：用内联信息（h/recentWorks/type 为 null）
            items.push({
              id: r.id, name: r.name, affiliation: r.affiliation, country: r.country,
              orcid: r.orcid, works: null, recentWorks: null, type: null,
              h: null, hSource: null, source: 'openalex', url: r.id,
              papers: r.papers.slice(0, papersPerAuthor)
            });
          }
        }
      } catch (e) {
        errors.push(`OpenAlex author enrichment failed: ${e.message}`);
        for (const r of ranked) {
          items.push({
            id: r.id, name: r.name, affiliation: r.affiliation, country: r.country,
            orcid: r.orcid, works: null, recentWorks: null, type: null,
            h: null, hSource: null, source: 'openalex', url: r.id,
            papers: r.papers.slice(0, papersPerAuthor)
          });
        }
      }
    }

    return { items: items.slice(0, limit), errors };
  }

  // ===== Crossref 主题兜底（query.bibliographic） =====
  try {
    const crItems = await crossrefTopicFallback(query, Math.max(limit, 1) * 5, signal);
    const crAuthors = crossrefItemsToAuthors(crItems);
    // 无身份 ID 不按姓名合并：每位作者独立条目（已由 crossrefItemsToAuthors 保证）
    // 按论文数（这里每位仅 1 篇）排序后截断
    items.push(...crAuthors.slice(0, limit));
  } catch (e) {
    errors.push(`Crossref topic fallback failed: ${e.message}`);
  }

  return { items: items.slice(0, limit), errors };
}

/** Refresh author statistics using exact author IDs, or a unique ORCID match. */
export async function refreshMetrics(rows, signal, progress=()=>{}){
 const oid=v=>String(v||'').split('/').pop().toUpperCase()
 const aid=v=>String(v||'').match(/^(?:https?:\/\/openalex\.org\/)?(A\d+)$/i)?.[1].toUpperCase()
 const groups={openalex:new Map(),orcid:new Map()}
 for(const x of rows){
  const a=aid(x.id),o=oid(x.orcid)
  if(!a&&!/^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/.test(o))continue
  const map=a?groups.openalex:groups.orcid,k=a||o
  map.set(k,[...(map.get(k)||[]),x])
 }
 let hits=0,checked=0,failed=0
 for(const [type,map] of Object.entries(groups)){
  const keys=[...map.keys()]
  for(let i=0;i<keys.length;i+=40){
   if(signal.aborted)return {hits,checked,failed}
   const chunk=keys.slice(i,i+40)
   const url=new URL(OPENALEX_BASE+'/authors')
   url.searchParams.set('filter',type+':'+chunk.join('|'))
   url.searchParams.set('select','id,orcid,summary_stats,updated_date,counts_by_year')
   url.searchParams.set('per_page','100')
   try{
    const data=await oaGetJson(url,null,signal)
    if(!Array.isArray(data.results)||data.meta?.count>data.results.length)throw Error('Incomplete')
    for(const k of chunk){
     const candidates=data.results.filter(a=>(type==='openalex'?aid(a.id):oid(a.orcid))===k)
     if(candidates.length!==1||map.get(k).length!==1)continue
     const a=candidates[0],x=map.get(k)[0],h=a.summary_stats?.h_index
     if(x.orcid&&a.orcid&&oid(x.orcid)!==oid(a.orcid))continue
     if(!Number.isSafeInteger(h)||h<0)continue
     x.h=h;x.hSource='openalex';x.oaId=a.id;x.oaChecked=new Date().toISOString()
     x.oaUpdated=a.updated_date?.slice(0,10)||''
     x.recentWorks=recentWorksTotal(a.counts_by_year)??x.recentWorks
     if(!x.orcid&&a.orcid)x.orcid=a.orcid
     hits++
    }
   }catch(e){if(signal.aborted)break;failed+=chunk.length;if([401,403,429].includes(e.status))return {hits,checked,failed}}
   checked+=chunk.length;progress(hits,checked)
  }
 }
 return {hits,checked,failed}
}
