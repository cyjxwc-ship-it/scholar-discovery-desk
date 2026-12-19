// verify.js — Scopus 作者 h-index 核验工具（浏览器原生 ES 模块）
// 依赖：fetch、AbortController（浏览器原生）。无第三方依赖。
//
// 设计原则：
// 1. key 永远走 HTTP 头，绝不进 URL / 日志 / 异常消息。
// 2. 身份一致性强校验：item.orcid 或 item.scopusId 必须与 API 返回匹配，否则视为身份不一致。
// 3. CORS / 鉴权 / 限流 / 超时分别以可读中文原因抛出，不泄露技术细节以外的敏感信息。
// 4. 官方路径：
//    - Scopus Author ID: https://api.elsevier.com/content/author/author_id/{id}?view=ENHANCED
//    - ORCID:             https://api.elsevier.com/content/author/orcid/{orcid-with-hyphens}?view=ENHANCED

const SCOPUS_AUTHOR_BASE = 'https://api.elsevier.com/content/author';
const SCOPUS_AUTHOR_PAGE = 'https://www.scopus.com/authid/detail.uri?authorId=';
const REQUEST_TIMEOUT_MS = 15000;

// ---- 内部工具 ----

/**
 * 规范化 ORCID：去前缀，支持末尾校验位 X。
 * 返回带连字符的标准格式 XXXX-XXXX-XXXX-XXXX（小写），非法返回 null。
 * 校验：16 位字符，前 15 位为数字，末位为数字或 X。
 */
function normalizeOrcid(raw) {
  if (raw == null) return null;
  let s = String(raw).trim().toLowerCase();
  // 去前缀
  s = s.replace(/^https?:\/\/orcid\.org\//i, '');
  // 去破折号
  const stripped = s.replace(/-/g, '');
  // 末位允许 X；前 15 位必须为数字
  if (!/^\d{15}[0-9x]$/.test(stripped)) return null;
  // 重组为带连字符标准格式
  return stripped.slice(0, 4) + '-' + stripped.slice(4, 8) + '-' +
         stripped.slice(8, 12) + '-' + stripped.slice(12, 16);
}

/**
 * 规范化 Scopus Author ID：去空白，必须是正整数数字字符串。
 * 返回字符串形式（去前导 0），非法返回 null。
 */
function normalizeScopusId(raw) {
  if (raw == null) return null;
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) return null;
  return String(Number(s));
}

/**
 * 从单个 author-retrieval-response 节点抽取核心字段。
 * 返回 { scopusId, orcid, hIndex }，缺字段为 null。
 */
function extractFromAuthorNode(author) {
  const result = { scopusId: null, orcid: null, hIndex: null };
  if (!author) return result;

  // Scopus Author ID
  if (author.coredata && author.coredata['dc:identifier']) {
    result.scopusId = String(author.coredata['dc:identifier']).replace(/^AUTHOR_ID:/i, '');
  } else if (author['dc:identifier']) {
    result.scopusId = String(author['dc:identifier']).replace(/^AUTHOR_ID:/i, '');
  } else if (author.coredata && author.coredata['eid']) {
    result.scopusId = String(author.coredata['eid']);
  }

  // ORCID
  let orcidRaw = null;
  if (author.coredata && author.coredata['orcid']) {
    orcidRaw = author.coredata['orcid'];
  } else if (author['orcid']) {
    orcidRaw = author['orcid'];
  } else if (author.author && author.author['orcid']) {
    orcidRaw = author.author['orcid'];
  }
  if (orcidRaw) {
    result.orcid = normalizeOrcid(orcidRaw);
  }

  // h-index（0 是合法值，需区分 "缺字段" 与 "值为 0"）
  let hRaw = null;
  if (author.coredata && author.coredata['h-index'] != null) {
    hRaw = author.coredata['h-index'];
  } else if (author['h-index'] != null) {
    hRaw = author['h-index'];
  } else if (author.coredata && author.coredata['hIndex'] != null) {
    hRaw = author.coredata['hIndex'];
  }
  if (hRaw != null && String(hRaw).trim() !== '' && /^\d+$/.test(String(hRaw).trim())) {
    result.hIndex = Number(String(hRaw).trim());
  }

  return result;
}

/**
 * 从 API 响应里收集所有 author 节点。
 * 返回节点数组（可能为空）。
 */
function collectAuthorNodes(json) {
  if (!json) return [];
  const ar = json['author-retrieval-response'];
  if (ar == null) return [];
  return Array.isArray(ar) ? ar : [ar];
}

/**
 * 判断 fetch 错误属于超时 / CORS / 网络 / 鉴权 / 限流 / 其他中的哪一类，抛出中文原因。
 * key 绝不出现在错误消息里。
 */
function classifyHttpError(resp, err, abortSignal) {
  // 超时优先判定
  if (err) {
    const msg = String(err && err.message ? err.message : err);
    if (abortSignal && abortSignal.aborted) {
      throw new Error('Scopus 接口请求超时（15 秒未响应）');
    }
    if (/Failed to fetch|NetworkError|Load failed|CORS|cross-origin/i.test(msg)) {
      throw new Error('浏览器跨域或网络拦截，无法访问 Scopus 接口（CORS）');
    }
    if (/abort|timeout/i.test(msg)) {
      throw new Error('Scopus 接口请求超时（15 秒未响应）');
    }
    throw new Error('网络请求失败，请检查浏览器网络连接');
  }

  const status = resp ? resp.status : 0;

  if (status === 401 || status === 403) {
    throw new Error('Elsevier key 无效或无权访问 Scopus Author API（鉴权失败）');
  }
  if (status === 429) {
    throw new Error('Scopus 接口请求过于频繁，请稍后再试（限流）');
  }
  if (status === 400) {
    throw new Error('请求参数不合法，请确认 ORCID 或 Scopus ID 格式正确');
  }
  if (status === 404) {
    throw new Error('未在 Scopus 中找到对应作者');
  }
  if (status >= 500) {
    throw new Error('Scopus 服务端异常，请稍后再试');
  }
  throw new Error('Scopus 接口返回异常状态：' + status);
}

/**
 * 主核验函数：通过用户自填 Elsevier key 请求官方 Scopus Author Retrieval API。
 *
 * 官方路径：
 *   - Scopus Author ID: /content/author/author_id/{id}?view=ENHANCED
 *   - ORCID:             /content/author/orcid/{orcid-with-hyphens}?view=ENHANCED
 *
 * @param {Object} item  待核验对象，至少含 orcid 或 scopusId 之一
 * @param {string} key   用户自填的 Elsevier API key（仅用于请求头，不进 URL / 日志 / 异常）
 * @returns {Promise<{h:number,id:string,url:string}>}
 *   - h:   Scopus h-index（可为 0）
 *   - id:  匹配到的 Scopus Author ID
 *   - url: 构建的 Scopus 作者主页（不含 key）
 * @throws {Error} 中文原因：参数缺失 / key 缺失 / CORS / 鉴权 / 限流 / 超时 / 身份不一致 / 解析失败
 */
export async function verifyScopus(item, key) {
  // ---- 参数校验 ----
  if (!item || typeof item !== 'object') {
    throw new Error('待核验对象缺失');
  }
  if (!key || typeof key !== 'string' || !key.trim()) {
    throw new Error('Elsevier API key 缺失');
  }

  const orcidNorm = normalizeOrcid(item.orcid);
  const scopusIdNorm = normalizeScopusId(item.scopusId);

  if (!orcidNorm && !scopusIdNorm) {
    throw new Error('item 必须提供合法的 orcid 或 scopusId（至少其一）');
  }

  // ---- 构造官方路径 ----
  // 身份优先级：scopusId 优先走 author_id 路径；否则用 orcid 走 orcid 路径。
  let url;
  let expectField;
  let expectValue;

  if (scopusIdNorm) {
    url = SCOPUS_AUTHOR_BASE + '/author_id/' + encodeURIComponent(scopusIdNorm) + '?view=ENHANCED';
    expectField = 'scopusId';
    expectValue = scopusIdNorm;
  } else {
    // orcidNorm 已是带连字符的标准格式，直接用于路径
    url = SCOPUS_AUTHOR_BASE + '/orcid/' + encodeURIComponent(orcidNorm) + '?view=ENHANCED';
    expectField = 'orcid';
    expectValue = orcidNorm;
  }

  // 防御性断言：url 严禁包含 key
  if (/[?&]apikey=/i.test(url)) {
    throw new Error('内部错误：key 不应进入 URL');
  }

  const headers = {
    'Accept': 'application/json',
    'X-ELSAPIKey': key.trim(),
  };

  // ---- 超时控制（15 秒）----
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let resp;
  try {
    resp = await fetch(url, { method: 'GET', headers, redirect:'error', signal: controller.signal });
  } catch (e) {
    clearTimeout(timer);
    classifyHttpError(null, e, controller.signal);
  }
  clearTimeout(timer);

  if (!resp.ok) {
    classifyHttpError(resp, null, null);
  }

  let json;
  try {
    json = await resp.json();
  } catch (e) {
    throw new Error('Scopus 返回内容无法解析为 JSON');
  }

  // ---- 收集所有 author 节点，按身份匹配筛选（不取首个）----
  const nodes = collectAuthorNodes(json);
  if (nodes.length === 0) {
    throw new Error('Scopus 返回数据中未找到作者记录');
  }

  const matches = nodes.map(extractFromAuthorNode).filter((f) => {
    if (expectField === 'scopusId') {
      const apiScopus = normalizeScopusId(f.scopusId);
      return apiScopus != null && apiScopus === expectValue;
    }
    // expectField === 'orcid'
    const apiOrcid = normalizeOrcid(f.orcid);
    return apiOrcid != null && apiOrcid === expectValue;
  });

  if(matches.length>1)throw Error('同一标识命中多个档案，请人工复核');
  const matched=matches[0];
  if (!matched) {
    throw new Error('身份不一致：Scopus 返回的作者标识与输入不匹配');
  }

  // ---- h-index 校验（0 合法）----
  if (matched.hIndex == null || typeof matched.hIndex !== 'number') {
    throw new Error('Scopus 返回数据缺少有效的 h-index 字段');
  }

  // ---- 构建返回 ----
  // id 取 scopusId（author_id 路径必然有；orcid 路径匹配节点也应携带）
  const finalScopusId = normalizeScopusId(matched.scopusId);
  if (!finalScopusId) {
    // orcid 匹配成功但未返回 scopusId —— 用 orcid 作 id 回退
    return {
      h: matched.hIndex,
      id: 'orcid:' + matched.orcid,
      url: matched.orcid ? ('https://orcid.org/' + matched.orcid) : null,
    };
  }

  return {
    h: matched.hIndex,
    id: finalScopusId,
    url: SCOPUS_AUTHOR_PAGE + finalScopusId,
  };
}

// ---- 手工核验表解析 ----

/**
 * 解析手工核验 TSV/CSV 表头：id, scopusId, h。
 * 支持逗号或制表符分隔；首行为表头（大小写不敏感、允许空白）。
 * 校验非法值与冲突，返回数组 [{id, scopusId, h}]。
 * h 可为 0（合法），不可为负。
 *
 * @param {string} text  原始文本
 * @returns {Array<{id:string,scopusId:string,h:number}>}
 * @throws {Error} 表头缺失 / 行格式错误 / 非法值 / 重复 id 冲突
 */
export function parseVerification(text) {
  if (typeof text !== 'string') {
    throw new Error('输入必须是字符串');
  }
  if (!text.trim()) {
    throw new Error('输入为空');
  }

  // 统一换行，剥离 BOM
  const clean = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = clean.split('\n').filter((l) => l.trim() !== '');

  if (lines.length < 1) {
    throw new Error('输入为空');
  }

  // 检测分隔符：首行含 \t 用 tab，否则用逗号
  const sep = lines[0].includes('\t') ? '\t' : ',';

  const splitLine = (l) => l.split(sep).map((c) => c.trim());

  const header = splitLine(lines[0]).map((h) => h.toLowerCase());
  const idxId = header.indexOf('id');
  const idxScopus = header.indexOf('scopusid');
  const idxH = header.indexOf('h');

  if (idxId < 0 || idxScopus < 0 || idxH < 0) {
    throw new Error('表头必须包含 id, scopusId, h 三列');
  }

  const result = [];
  const seenIds = new Map(); // id -> {scopusId, h, line}
  const seenScopus = new Map();

  for (let i = 1; i < lines.length; i++) {
    const cells = splitLine(lines[i]);
    if (cells.length < 3) {
      throw new Error('第 ' + (i + 1) + ' 行：列数不足');
    }

    const id = cells[idxId];
    const scopusId = cells[idxScopus];
    const hStr = cells[idxH];

    if (!id) {
      throw new Error('第 ' + (i + 1) + ' 行：id 为空');
    }
    if (!scopusId) {
      throw new Error('第 ' + (i + 1) + ' 行：scopusId 为空');
    }
    if (!/^\d+$/.test(scopusId)) {
      throw new Error('第 ' + (i + 1) + ' 行：scopusId 必须为纯数字');
    }
    if (!/^-?\d+$/.test(hStr)) {
      throw new Error('第 ' + (i + 1) + ' 行：h 必须为整数');
    }
    const h = Number(hStr);
    if (h < 0) {
      throw new Error('第 ' + (i + 1) + ' 行：h 不能为负数');
    }

    const scopusNorm = String(Number(scopusId));

    // id 冲突检测
    if (seenIds.has(id)) {
      const prev = seenIds.get(id);
      if (prev.scopusId !== scopusNorm || prev.h !== h) {
        throw new Error('第 ' + (i + 1) + ' 行：id 重复且数据冲突（与第 ' + prev.line + ' 行）');
      }
      // 完全重复，跳过
      continue;
    }

    // scopusId 冲突检测（同一 scopusId 必须对应同一 id）
    if (seenScopus.has(scopusNorm)) {
      const prevId = seenScopus.get(scopusNorm);
      if (prevId !== id) {
        throw new Error('第 ' + (i + 1) + ' 行：scopusId 重复但 id 不同（与第 ' + seenIds.get(prevId).line + ' 行）');
      }
    }

    seenIds.set(id, { scopusId: scopusNorm, h, line: i + 1 });
    seenScopus.set(scopusNorm, id);

    result.push({ id, scopusId: scopusNorm, h });
  }

  return result;
}
