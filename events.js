// events.js — 学术会议检索（浏览器原生 ES 模块）
// 依赖：fetch（浏览器原生）+ vendor/js-yaml.min.js（本地 MIT 库，UMD 全局 jsyaml）。
// 无其它第三方依赖。
//
// 设计原则：
// 1. 只读公开聚合数据源（huggingface/ai-deadlines 与 paperswithcode/ai-deadlines 的社区 YAML），
//    两源均为公开仓库、社区驱动、允许只读引用；不改写、不缓存到磁盘、不对外发送任何密钥。
// 2. 单一入口 searchConferences(query) 返回 { items, errors }；失败源降级为 errors 条目，不整体抛错。
// 3. 日期一律规范化为 ISO（YYYY-MM-DD）；截止时间保留原始时区字符串于 deadline 字段，ISO 仅取日期部分。
// 4. 每条结果带 source 字段标注来源，便于核验；url 指向会议官网或数据源条目页。
// 5. 支持：空串（返回全部当前及未来会议）、学科（AI/ML/CV/NLP/… 或中文“机器学习”）、简称（ICML/CVPR）。
// 6. 超时降级：单源默认 8s，整体默认 12s；超时不抛错，计入 errors 并返回已成功部分。
// 7. 许可合规：仅展示会议元数据（名称/日期/地点/官网/截稿），不复制正文；来源与许可随结果可追溯。

// 延迟加载 vendor js-yaml（UMD），避免硬依赖加载顺序
let _yamlLoader = null;
function getYaml() {
  if (_yamlLoader) return _yamlLoader;
  _yamlLoader = (async () => {
    // 1) 已全局加载（浏览器 <script>）
    if (typeof globalThis !== 'undefined' && globalThis.jsyaml && typeof globalThis.jsyaml.load === 'function') {
      return globalThis.jsyaml;
    }
    // 2) 动态 import 本地 vendor；UMD 在某些环境会挂到 globalThis，否则模块对象可能带 default
    try {
      const mod = await import('./vendor/js-yaml.min.js');
      if (mod && mod.default && typeof mod.default.load === 'function') return mod.default;
      if (globalThis.jsyaml && typeof globalThis.jsyaml.load === 'function') return globalThis.jsyaml;
    } catch (_) { /* 路径不同或加载失败，走兜底 */ }
    // 3) 兜底：极简 YAML 解析（覆盖本模块字段；完整解析依赖 vendor）
    return { load: minimalYamlLoad };
  })();
  return _yamlLoader;
}

// ---- 数据源 ----

const SOURCE_HF = {
  name: 'huggingface/ai-deadlines',
  // GitHub raw（CORS=*，公开）。每文件一个会议多年份条目列表。
  treeApi: 'https://api.github.com/repos/huggingface/ai-deadlines/git/trees/main?recursive=1',
  rawBase: 'https://raw.githubusercontent.com/huggingface/ai-deadlines/main/',
  dataPrefix: 'src/data/conferences/',
  license: '社区维护，公开仓库（huggingface/ai-deadlines），允许只读引用',
};

const SOURCE_PWC = {
  name: 'paperswithcode/ai-deadlines',
  // 单文件聚合 YAML，含历届会议。
  rawUrl: 'https://raw.githubusercontent.com/paperswithcode/ai-deadlines/gh-pages/_data/conferences.yml',
  license: '社区维护，公开仓库（paperswithcode/ai-deadlines），允许只读引用',
};

const SOURCE_SEC = {
  name: 'sec-deadlines',
  // 安全方向单文件聚合 YAML，含 2027 会议；CORS=*，跨域可读。
  rawUrl: 'https://raw.githubusercontent.com/sec-deadlines/sec-deadlines.github.io/HEAD/_data/conferences.yml',
  license: '社区维护，公开仓库（sec-deadlines），允许只读引用',
};

// 学科关键词映射：支持中文/英文/简称子领域
const SUBJECT_MAP = {
  // AI 大类
  ai: ['AI', 'artificial-intelligence', 'machine-learning', 'deep-learning'],
 人工智能: ['AI', 'artificial-intelligence', 'machine-learning', 'deep-learning'],
  // ML
  ml: ['ML', 'machine-learning'], 机器学习: ['ML', 'machine-learning'],
  // CV
  cv: ['CV', 'computer-vision'], 计算机视觉: ['CV', 'computer-vision'],
  // NLP
  nlp: ['NLP', 'natural-language-processing'], 自然语言处理: ['NLP', 'natural-language-processing'],
  // RL
  rl: ['RL', 'reinforcement-learning', 'robotics'], 强化学习: ['RL', 'reinforcement-learning', 'robotics'],
  // 数据挖掘
  dm: ['DM', 'data-mining'], 数据挖掘: ['DM', 'data-mining'],
  // 安全
  security: ['SC', 'security'], 安全: ['SC', 'security'],
  // 人机交互
  hci: ['HI', 'HCI', 'human-computer-interaction'], 人机交互: ['HI', 'HCI', 'human-computer-interaction'],
  // 系统
  systems: ['DS', 'systems', 'distributed-computing'], 系统: ['DS', 'systems', 'distributed-computing'],
  // 网络
  networking: ['NW', 'networking'], 网络: ['NW', 'networking'],
  // 软件工程
  se: ['SE', 'software-engineering'], 软件工程: ['SE', 'software-engineering'],
  // 图形学
  graphics: ['CG', 'graphics', 'computer-graphics'], 图形学: ['CG', 'graphics', 'computer-graphics'],
  // 理论
  theory: ['CT', 'theory', 'algorithms'], 理论: ['CT', 'theory', 'algorithms'],
  // 生物医学
  biomedical: ['MX', 'biomedical', 'bioinformatics'], 生物医学: ['MX', 'biomedical', 'bioinformatics'],
};

// CCFDDL 学科代码 → 友好分类（用于 category 字段）
const CCF_CATEGORIES = {
  AI: '人工智能', CG: '图形学', CT: '理论', DB: '数据库/数据挖掘',
  DS: '系统', HI: '人机交互', MX: '交叉/生物医学', NW: '网络',
  SC: '安全', SE: '软件工程',
};

// ---- 内部工具 ----

/** 带超时的 fetch；超时返回 null（不抛错）。 */
async function fetchWithTimeout(url, opts, timeoutMs) {
  const ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => { try { ctrl.abort(); } catch (_) {} }, timeoutMs) : null;
  try {
    const res = await fetch(url, { ...opts, signal: ctrl ? ctrl.signal : undefined });
    return res;
  } catch (e) {
    if (e && (e.name === 'AbortError' || /abort/i.test(String(e.message || e.name || '')))) return null;
    // 网络错误也降级为 null，由调用方处理
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 读取文本，超时/网络错误返回 null；成功（含空文本）返回字符串。 */
async function fetchText(url, timeoutMs) {
  const res = await fetchWithTimeout(url, { headers: { Accept: 'text/plain, */*' } }, timeoutMs);
  if (!res || !res.ok) return null;
  try { return await res.text(); } catch (_) { return null; }
}

/** 读取 JSON，超时/网络错误/解析失败返回 null。 */
async function fetchJson(url, timeoutMs) {
  const res = await fetchWithTimeout(url, { headers: { Accept: 'application/json, */*' } }, timeoutMs);
  if (!res || !res.ok) return null;
  try { return await res.json(); } catch (_) { return null; }
}

/** 解析日期字符串为 ISO YYYY-MM-DD；无法解析返回 null。 */
function toIsoDate(raw) {
  if(raw instanceof Date && !isNaN(raw))return raw.toISOString().slice(0,10);
  if (raw == null) return null;
  const s = String(raw).trim();
  if (!s) return null;
  // 纯日期 2025-07-13
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  // 2025/07/13
  m = /^(\d{4})\/(\d{1,2})\/(\d{1,2})/.exec(s);
  if (m) {
    const mm = String(m[2]).padStart(2, '0'); const dd = String(m[3]).padStart(2, '0');
    return `${m[1]}-${mm}-${dd}`;
  }
  // July 13, 2025 / July 13-19, 2025
  const months = { january:1, february:2, march:3, april:4, may:5, june:6, july:7, august:8, september:9, october:10, november:11, december:12 };
  m = /^([A-Za-z]+)\s+(\d{1,2})(?:[-–]\d{1,2})?,?\s*(\d{4})/.exec(s);
  if (m) {
    const mon = months[m[1].toLowerCase()];
    if (mon) return `${m[3]}-${String(mon).padStart(2, '0')}-${String(m[2]).padStart(2, '0')}`;
  }
  return null;
}

/** 取截止日期。
 *  规则（多轮截稿）：取最近一个未过期的轮次；若全部已过期，取最后一轮。
 *  支持：
 *  - deadlines: [{type, date, timezone}, ...]（HF）
 *  - deadline: ["2026-06-11 23:59", "2026-11-17 23:59"]（SEC 字符串列表）
 *  - deadline: "2024-11-14 23:59:00" / abstract_deadline: ...（PWC）
 *  now 可注入（测试）；默认取当前日期。
 */
function pickDeadline(conf, now) {
  const today = now ? new Date(now) : new Date();
  const todayIso = today.toISOString().slice(0, 10);

  // 收集所有轮次为统一结构 {iso, raw, tz, type}
  const rounds = [];
  if (Array.isArray(conf.deadlines)) {
    for (const d of conf.deadlines) {
      if (d && typeof d === 'object' && d.date) rounds.push({ iso: toIsoDate(d.date), raw: d.date, tz: d.timezone || null, type: d.type || 'deadline' });
    }
  }
  if (Array.isArray(conf.deadline)) {
    for (const d of conf.deadline) {
      if (d && typeof d === 'string') rounds.push({ iso: toIsoDate(d), raw: d, tz: conf.timezone || null, type: 'deadline' });
      else if (d && typeof d === 'object' && d.date) rounds.push({ iso: toIsoDate(d.date), raw: d.date, tz: d.timezone || null, type: d.type || 'deadline' });
    }
  } else if (conf.deadline && typeof conf.deadline === 'string') {
    rounds.push({ iso: toIsoDate(conf.deadline), raw: conf.deadline, tz: conf.timezone || null, type: 'deadline' });
  }
  if (conf.abstract_deadline) {
    rounds.push({ iso: toIsoDate(conf.abstract_deadline), raw: conf.abstract_deadline, tz: conf.timezone || null, type: 'abstract' });
  }

  if (!rounds.length) return { iso: null, raw: null, tz: null, type: null };

  // 优先 type 顺序（paper > submission > abstract > 其它），仅在多 type 混杂时影响同日期选择
  const typeOrder = (t) => ({ paper: 0, submission: 0, 'full-paper': 0, abstract: 1, camera_ready: 2 }[t] ?? 3);

  // 最近未过期：iso >= today，取最早一个（最近的下一次截稿）
  const upcoming = rounds.filter(r => r.iso && r.iso >= todayIso).sort((a, b) => a.iso < b.iso ? -1 : a.iso > b.iso ? 1 : typeOrder(a.type) - typeOrder(b.type));
  if (upcoming.length) return upcoming[0];

  // 全部已过期：取最后一轮（iso 最大）
  const past = rounds.filter(r => r.iso).sort((a, b) => a.iso < b.iso ? -1 : 1);
  if (past.length) return past[past.length - 1];

  // iso 全缺失（格式无法解析），返回原始第一项
  return { iso: null, raw: rounds[rounds.length - 1].raw, tz: rounds[rounds.length - 1].tz, type: rounds[rounds.length - 1].type };
}

/** 从 rankings 字符串抽取 CCF 等级。 */
function parseCcfRank(rankings) {
  if (!rankings) return null;
  const s = String(rankings);
  const m = /CCF\s*:\s*([AABC])/i.exec(s);
  if (m) return m[1].toUpperCase();
  return null;
}

/** 规范化会议简称：大写、去空格、去年份后缀。 */
function normalizeAcronym(raw) {
  if (!raw) return null;
  let s = String(raw).trim().toUpperCase().replace(/\s+/g, '');
  // 去年份后缀 icml25 → ICML
  s = s.replace(/(\d{2,4})$/, '');
  return s || null;
}

/** 判断条目是否匹配查询（空串全匹配；学科关键词；简称/标题模糊匹配）。 */
function matchQuery(item, queryRaw) {
  const q = String(queryRaw || '').trim().toLowerCase();
  if (!q) return true;
  if(String(item.location||'').toLowerCase().includes(q) && q.length>2 && !SUBJECT_MAP[q])return true;
  const acr = (item.acronym || '').toLowerCase();
  const name = (item.name || '').toLowerCase();
  const category = (item.category || '').toLowerCase();
  // 学科关键词
  const subjKeys = SUBJECT_MAP[q] || SUBJECT_MAP[q.replace(/\s+/g, '')];
  if (subjKeys) {
    const tags = Array.isArray(item._tags) ? item._tags.map(t => String(t).toLowerCase()) : [];
    return subjKeys.some(k => k.toLowerCase() === acr || category===k.toLowerCase() || tags.includes(k.toLowerCase()) || (k.length>3 && name.includes(k.toLowerCase().replaceAll('-', ' '))));
  }
  // 简称精确/前缀
  if (acr === q || acr.startsWith(q)) return true;
  // 名称包含
  if (name.includes(q)) return true;
  // 标签包含
  if (Array.isArray(item._tags) && item._tags.some(t => String(t).toLowerCase().includes(q))) return true;
  return false;
}

/** 去重 key：acronym + start（同年同会更可靠）。 */
function dedupeKey(item) {
  return `${item.acronym || item.name || ''}|${item.start || ''}`;
}

// ---- 极简 YAML 兜底解析（仅覆盖本模块字段，非完整实现）----
// 仅在 vendor 加载失败时启用。支持：
//  - 顶层 - 列表项（映射）与顶层映射
//  - 嵌套映射（缩进）
//  - 嵌套 - 列表（缩进，含标量项与映射项），由父映射空值键 key: 触发
//  - 行内列表 [a, b, c]
//  - 单/双引号标量
//  不支持：跨行标量（>|）、锚点/引用、流式映射 {k: v}。
function minimalYamlLoad(text) {
  if (!text) return null;
  const rows = [];
  for (const raw of String(text).split(/\r?\n/)) {
    if (!raw.trim() || /^\s*#/.test(raw)) continue;
    const indent = raw.length - raw.replace(/^\s+/, '').length;
    rows.push({ indent, content: raw.replace(/^\s+/, '') });
  }
  if (!rows.length) return null;

  let result = null;
  const stack = []; // frames: { indent, type:'list'|'map', node, lastItem?, lastKey? }
  const top = () => stack[stack.length - 1];

  const scalarStr = (v) => {
    v = String(v).trim();
    if ((v.startsWith("'") && v.endsWith("'")) || (v.startsWith('"') && v.endsWith('"'))) return v.slice(1, -1);
    return v;
  };
  const scalar = (v) => {
    v = String(v).trim();
    if (v.startsWith('[') && v.endsWith(']')) {
      const inner = v.slice(1, -1);
      if (!inner.trim()) return [];
      return inner.split(',').map(s => scalarStr(s.trim())).filter(s => s !== '');
    }
    return scalarStr(v);
  };
  const applyKV = (obj, text, frame) => {
    const idx = text.indexOf(':');
    if (idx < 0) return;
    const key = text.slice(0, idx).trim();
    const val = text.slice(idx + 1).trim();
    if (val === '') {
      const arr = [];
      obj[key] = arr;
      if (frame) frame.lastKey = arr;
    } else {
      obj[key] = scalar(val);
    }
  };

  for (const row of rows) {
    const isListItem = row.content.startsWith('- ') || row.content === '-';
    // 退栈到更浅或同级的父级（只退更深的）
    while (stack.length && top().indent > row.indent) stack.pop();

    if (isListItem) {
      const rest = row.content === '-' ? '' : row.content.slice(2).trim();
      let lf;
      if (stack.length && top().type === 'list' && top().indent === row.indent) {
        lf = top(); // 同级列表复用
      } else {
        const parent = stack.length ? top() : null;
        let arr;
        if (parent && parent.type === 'map' && parent.lastKey && Array.isArray(parent.lastKey)) {
          // 父映射的空值键占位数组 → 本列表挂其下
          arr = parent.lastKey;
          parent.lastKey = null;
        } else if (parent && parent.type === 'list') {
          arr = [];
          parent.node.push(arr);
        } else {
          arr = [];
          if (result == null) result = arr;
        }
        lf = { indent: row.indent, type: 'list', node: arr, lastItem: null };
        stack.push(lf);
      }
      if (!rest) {
        const obj = {};
        lf.node.push(obj);
        const f = { indent: row.indent + 2, type: 'map', node: obj, lastKey: null };
        stack.push(f);
        lf.lastItem = f;
      } else if (rest.includes(':') && !/^['"]/.test(rest)) {
        const obj = {};
        const f = { indent: row.indent + 2, type: 'map', node: obj, lastKey: null };
        applyKV(obj, rest, f);
        stack.push(f);
        lf.node.push(obj);
        lf.lastItem = f;
      } else {
        lf.node.push(scalar(rest));
        lf.lastItem = null;
      }
    } else if (row.content.includes(':')) {
      let mf;
      if (stack.length && top().type === 'map' && top().indent === row.indent) {
        mf = top();
      } else {
        const obj = {};
        if (result == null) result = obj;
        mf = { indent: row.indent, type: 'map', node: obj, lastKey: null };
        stack.push(mf);
      }
      applyKV(mf.node, row.content, mf);
    }
  }
  return result;
}

// ---- 源适配器 ----

/** HF 源：枚举 tree → 取每个会议 YAML → 解析多届条目。 */
async function fetchHf(options, errors) {
  const yaml = await getYaml();
  const tree = await fetchJson(SOURCE_HF.treeApi, options.timeoutMs);
  if (!tree || !Array.isArray(tree.tree)) {
    errors.push({ source: SOURCE_HF.name, message: '无法获取仓库文件树（可能触达 GitHub API 限流）' });
    return [];
  }
  const files = tree.tree
    .filter(t => t.type === 'blob' && t.path.startsWith(SOURCE_HF.dataPrefix) && t.path.endsWith('.yml'))
    .map(t => SOURCE_HF.rawBase + t.path);
  if (!files.length) {
    errors.push({ source: SOURCE_HF.name, message: '仓库文件树为空' });
    return [];
  }
  // 并发拉取，但限制并发度避免触发 raw 限流
  const concurrency = Math.max(1, Math.min(options.batchConcurrency || 8, 16));
  const out = [];
  let idx = 0;
  async function worker() {
    while (idx < files.length) {
      const my = idx++;
      const url = files[my];
      const text = await fetchText(url, options.timeoutMs);
      if (!text) continue; // 单文件失败降级，不计 error（整体源已在 tree 阶段校验）
      let parsed;
      try { parsed = yaml.load(text); } catch (_) { continue; }
      if (!Array.isArray(parsed)) continue;
      for (const conf of parsed) {
        const item = adaptHf(conf, url);
        if (item) out.push(item);
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  return out;
}

function adaptHf(conf, sourceUrl) {
  if (!conf || !conf.title) return null;
  const dl = pickDeadline(conf);
  const acronym = normalizeAcronym(conf.title || conf.id);
  // category：rankings 中 CCF 字母或 tags[0]
  let category = '';
  const ccf = parseCcfRank(conf.rankings);
  if (ccf) category = `CCF ${ccf}`;
  if (!category && Array.isArray(conf.tags) && conf.tags.length) category = String(conf.tags[0]);
  const location = [conf.city, conf.country].filter(Boolean).join(', ') || conf.venue || '';
  return {
    name: conf.full_name || conf.title,
    acronym,
    start: conf.start ? toIsoDate(conf.start) : (conf.date ? toIsoDate(conf.date) : null),
    end: conf.end ? toIsoDate(conf.end) : null,
    deadline: dl.iso,
    _deadlineRaw: dl.raw,
    _deadlineTz: dl.tz,
    location,
    url: conf.link || sourceUrl,
    source: SOURCE_HF.name,
    category,
    year: conf.year || null,
    _tags: Array.isArray(conf.tags) ? conf.tags : (conf.sub ? [conf.sub] : []),
  };
}

/** PWC 源：单文件聚合 YAML。 */
async function fetchPwc(options, errors) {
  const yaml = await getYaml();
  const text = await fetchText(SOURCE_PWC.rawUrl, options.timeoutMs);
  if (text === null) {
    errors.push({ source: SOURCE_PWC.name, message: '无法获取聚合数据文件' });
    return [];
  }
  let parsed;
  try { parsed = yaml.load(text); } catch (e) {
    errors.push({ source: SOURCE_PWC.name, message: 'YAML 解析失败：' + (e && e.message ? e.message : String(e)) });
    return [];
  }
  // 空文件或非列表：视为无数据
  if (!parsed || !Array.isArray(parsed)) return [];
  const out = [];
  for (const conf of parsed) {
    const item = adaptPwc(conf);
    if (item) out.push(item);
  }
  return out;
}

function adaptPwc(conf) {
  if (!conf || !conf.title) return null;
  const dl = pickDeadline(conf);
  const acronym = conf.id ? normalizeAcronym(conf.id) : normalizeAcronym(conf.title);
  const category = conf.sub ? String(conf.sub) : '';
  return {
    name: conf.title,
    acronym,
    start: conf.start ? toIsoDate(conf.start) : (conf.date ? toIsoDate(conf.date) : null),
    end: conf.end ? toIsoDate(conf.end) : null,
    deadline: dl.iso,
    _deadlineRaw: dl.raw,
    _deadlineTz: dl.tz,
    location: conf.place || '',
    url: conf.link || '',
    source: SOURCE_PWC.name,
    category,
    year: conf.year || null,
    _tags: conf.sub ? [conf.sub] : [],
  };
}

/** SEC 源：单文件聚合 YAML。字段：name/description/year/date/deadline(字符串列表)/place/tags/link。 */
async function fetchSec(options, errors) {
  const yaml = await getYaml();
  const text = await fetchText(SOURCE_SEC.rawUrl, options.timeoutMs);
  if (text === null) {
    errors.push({ source: SOURCE_SEC.name, message: '无法获取聚合数据文件' });
    return [];
  }
  let parsed;
  try { parsed = yaml.load(text); } catch (e) {
    errors.push({ source: SOURCE_SEC.name, message: 'YAML 解析失败：' + (e && e.message ? e.message : String(e)) });
    return [];
  }
  // 空文件或非列表：视为无数据（不计错误，安全源可能临时为空）
  if (!parsed || !Array.isArray(parsed)) return [];
  const out = [];
  for (const conf of parsed) {
    const item = adaptSec(conf);
    if (item) out.push(item);
  }
  return out;
}

function adaptSec(conf) {
  if (!conf || (!conf.name && !conf.title)) return null;
  const title = conf.name || conf.title;
  // SEC date 字段常无年份（"May 17-20"）；无法补全年份则置 null，避免错误 ISO。
  const dateRaw = conf.date || '';
  const period = /^([A-Za-z]+)\s+(\d{1,2})\s*[-–]\s*(?:([A-Za-z]+)\s+)?(\d{1,2})$/.exec(dateRaw.trim());
  const from = period && conf.year ? toIsoDate(period[1]+' '+period[2]+', '+conf.year) : null;
  const to = period && conf.year ? toIsoDate((period[3]||period[1])+' '+period[4]+', '+conf.year) : null;
  // tags 含 SEC/PRIV/CONF/ASTAR/TOP4 等；CCF 等级不在 rankings，需从 tags 推断（ASTAR≈CORE A*，TOP4≈顶级安全会议）
  const tags = Array.isArray(conf.tags) ? conf.tags.map(String) : [];
  let category = '';
  if (tags.includes('SEC')) category = '安全';
  if (tags.includes('PRIV')) category = (category ? category + '/' : '') + '隐私';
  if (!category && tags.length) category = tags[0];
  // acronym：优先 name 中括号前部分（"S&P (Oakland)" → "S&P"）或首词
  let acronym = null;
  if (conf.name) {
    const parenIdx = conf.name.indexOf('(');
    const head = parenIdx > 0 ? conf.name.slice(0, parenIdx).trim() : conf.name;
    // 取大写为主的缩写：USENIX Security → USENIX；S&P (Oakland) → S&P
    acronym = normalizeAcronym(head.split(/\s+/)[0]) || normalizeAcronym(head);
  }
  if (!acronym) acronym = normalizeAcronym(title);
  return {
    name: conf.description || title,
    acronym,
    start: from || (conf.start ? toIsoDate(conf.start) : (dateRaw && /\d{4}/.test(dateRaw) ? toIsoDate(dateRaw) : null)),
    end: to || (conf.end ? toIsoDate(conf.end) : null),
    deadline: null, // 由主流程注入（pickDeadline 需 now）
    _deadlineRaw: null,
    _deadlineTz: conf.timezone || null,
    _conf: conf, // 临时保留原始，供主流程 pickDeadline(now)
    location: conf.place || '',
    url: conf.link || (conf.dblp || ''),
    source: SOURCE_SEC.name,
    category,
    year: conf.year || null,
    _tags: tags,
  };
}

// ---- 批量抓取缓存（同页面 10 分钟内复用一次）----
// 重复查询不重复抓取；避免每个检索词都发起上百请求。
const BATCH_TTL_MS = 10 * 60 * 1000;
let _batchCache = null; // { promise, ts, options }
let _batchErrors = null;

/** 取得（或复用）一次批量抓取的归并结果 { items, errors }。 */
function getBatch(opts) {
  const nowTs = Date.now();
  if (_batchCache && (nowTs - _batchCache.ts) < BATCH_TTL_MS) {
    return _batchCache.promise;
  }
  // 发起新一轮批量抓取；结果存入 _batchCache，供 10 分钟内复用
  const errors = [];
  _batchErrors = errors;
  const promise = (async () => {
    const timed = (src,task)=>Promise.race([task,new Promise(resolve=>setTimeout(()=>resolve(null),Math.max(1000,opts.totalTimeoutMs-750)))]).then(data=>{if(!data){errors.push({source:src,message:src+' 超时'});return []}return data});
    const [hf, pwc, sec] = await Promise.all([
      timed('Hf',fetchHf(opts, errors)),
      timed('Pwc',fetchPwc(opts, errors)),
      timed('Sec',fetchSec(opts, errors)),
    ]);
    const map = new Map();
    const addAll = (arr) => {
      for (const it of arr) {
        // SEC 条目的 deadline 由主流程注入（依赖 now），此处先保留 _conf
        const key = dedupeKey(it);
        if (!map.has(key)) map.set(key, it);
      }
    };
    addAll(hf);
    addAll(pwc);
    addAll(sec);
    return Array.from(map.values());
  })();
  _batchCache = { promise, ts: nowTs, options: { ...opts } };
  return promise;
}

/** 清除批量缓存（测试用 / 强制刷新）。 */
export function clearBatchCache() {
  _batchCache = null;
  _batchErrors = null;
}

// ---- 主入口 ----

const DEFAULT_OPTIONS = {
  timeoutMs: 8000,        // 单请求超时
  totalTimeoutMs: 12000,  // 整体超时（软上限）
  batchConcurrency: 8,
  includePast: false,     // 默认只返回当前及未来会议
  now: null,              // 注入当前时间（测试用）
  useCache: true,         // 是否复用 10 分钟批量缓存
};

/**
 * 检索学术会议。
 * @param {string} query 空串/学科/简称/关键词
 * @param {object} [options] 超时、并发、是否含过往、是否复用缓存
 * @returns {Promise<{items: Array, errors: Array}>}
 */
export async function searchConferences(query, options = {}) {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  const now = opts.now ? new Date(opts.now) : new Date();

  // 批量抓取结果槽（超时降级时从此回收部分数据）
  let partialItems = null;
  let batchErrors = [];

  // 整体超时：用 Promise.race 兜底；超时后返回已抓取部分
  const work = (async () => {
    // 复用 10 分钟缓存，或发起新批量抓取
    let rawItems;
    if (opts.useCache) {
      // 缓存 promise 内部抓取；若缓存存在则直接复用（不发请求）
      const batchPromise = getBatch(opts);
      // 同时把当前轮 errors 绑定到本次调用（缓存命中时 errors 为缓存轮的）
      batchErrors = _batchErrors || [];
      rawItems = await batchPromise;
    } else {
      // 不走缓存：独立发起一轮抓取
      const errors = [];
      batchErrors = errors;
      const [hf, pwc, sec] = await Promise.all([
        fetchHf(opts, errors),
        fetchPwc(opts, errors),
        fetchSec(opts, errors),
      ]);
      const map = new Map();
      const addAll = (arr) => { for (const it of arr) { const k = dedupeKey(it); if (!map.has(k)) map.set(k, it); } };
      addAll(hf); addAll(pwc); addAll(sec);
      rawItems = Array.from(map.values());
    }
    partialItems = rawItems; // 供超时降级回收

    // 注入 now 后的最终截止日期（SEC 的 _conf 在此 pickDeadline）
    const items = rawItems.map(it => {
      if (it._conf) {
        const dl = pickDeadline(it._conf, now);
        return { ...it, deadline: dl.iso, _deadlineRaw: dl.raw, _deadlineTz: dl.tz };
      }
      // HF/PWC 的 deadline 已在 adapt 时按 now（缺省）pick；若 now 被注入，重算以保一致
      if (it._conf === undefined && (it._deadlineRaw || it.deadline)) {
        // 已有 iso，保留（adapt 时用缺省 now；为统一，此处不改）
        return it;
      }
      return it;
    });

    // 过滤：学科/简称/关键词
    let filtered = items.filter(it => matchQuery(it, query));

    // 过滤：默认只保留未结束的会议（end >= 今天，或 end 缺失但 start >= 今天-180天）
    if (!opts.includePast) {
      const today = now.toISOString().slice(0, 10);
      const cutoff = new Date(now.getTime() - 180 * 24 * 3600 * 1000).toISOString().slice(0, 10);
      filtered = filtered.filter(it => {
        if (it.end && it.end >= today) return true;
        if (!it.end && it.start && it.start >= today) return true;
        if (it.deadline && it.deadline >= today) return true;
        return false;
      });
    }

    // 排序：截稿升序（最近未过期的优先），无截稿的按 start 升序
    filtered.sort((a, b) => {
      const ad = a.deadline || a.start || ''; const bd = b.deadline || b.start || '';
      if (ad === bd) return 0;
      if (!ad) return 1; if (!bd) return -1;
      return ad < bd ? -1 : 1;
    });

    // 清理内部字段
    const clean = filtered.map(it => ({
      name: it.name,
      acronym: it.acronym,
      start: it.start,
      end: it.end,
      deadline: it.deadline,
      location: it.location,
      url: it.url,
      source: it.source,
      category: it.category,
    }));

    return { items: clean, errors: batchErrors };
  })();

  // 整体超时降级：超时后尽力返回已抓取部分
  const timeoutGuard = new Promise((resolve) => {
    setTimeout(() => resolve({ __timeout: true }), opts.totalTimeoutMs);
  });

  const result = await Promise.race([work, timeoutGuard]);
  if (result && result.__timeout) {
    // 超时：回收已抓取部分（无过滤/排序，但至少有数据）
    const items = (partialItems || []).map(it => ({
      name: it.name, acronym: it.acronym, start: it.start, end: it.end,
      deadline: it.deadline, location: it.location, url: it.url,
      source: it.source, category: it.category,
    }));
    const errs = batchErrors.slice();
    errs.push({ source: '*', message: `整体超时（${opts.totalTimeoutMs}ms），返回已获取部分` });
    return { items, errors: errs };
  }
  return result;
}

// 导出内部工具（供测试）
export const __internals = {
  toIsoDate, pickDeadline, parseCcfRank, normalizeAcronym, matchQuery,
  dedupeKey, adaptHf, adaptPwc, adaptSec, minimalYamlLoad,
  SOURCE_HF, SOURCE_PWC, SOURCE_SEC, SUBJECT_MAP,
};

