// 紫微星图图谱查询服务（独立 Worker）
// 图谱代码与数据均在本仓（ziwei-xingtu-mcp）：完整图谱 data/graph.json.gz.base64，
// 部署时 scripts/build-visible-graph.mjs 生成资产 graph.json.gz（列式瘦身，
// 仅 commercial 可见节点，quote/原话节点不打包）。冷启动解压建内存索引，查询全走内存，
// 不读 D1——观星阁 D1 只留账号/用户数据，不再受免费日读额度影响。
// 接口：POST /query {text, params} -> {results:[...]}（观星阁 SQL 垫片转发）
//       GET /health -> 图谱规模
// SQL 语义：实现观星阁现有查询模式（graph-reasoning/phase9/graph.js），
// 未知 SQL 返回 400 并带签名，便于发现遗漏模式。

let G = null; // {meta, nodes, byId, byLabel, byType, out, into}
let loading = null;

async function load(env) {
  if (G) return G;
  if (!loading) loading = (async () => {
    const res = await env.ASSETS.fetch('https://graph.internal/graph.json.gz');
    if (!res.ok) throw new Error('graph asset ' + res.status);
    const stream = res.body.pipeThrough(new DecompressionStream('gzip'));
    const data = await new Response(stream).json();
    const n = data.n, nodes = new Array(n.id.length);
    const byId = new Map(), byLabel = new Map(), byType = new Map();
    for (let i = 0; i < n.id.length; i++) {
      const node = { id: n.id[i], label: n.label[i], type: n.type[i],
        desc: n.desc[i], source: n.source[i], license: n.license[i], commercial: 1 };
      nodes[i] = node; byId.set(node.id, node);
      if (!byLabel.has(node.label)) byLabel.set(node.label, []);
      byLabel.get(node.label).push(node);
      if (!byType.has(node.type)) byType.set(node.type, []);
      byType.get(node.type).push(node);
    }
    const e = data.e, out = new Map(), into = new Map();
    for (let i = 0; i < e.source.length; i++) {
      const edge = { source: e.source[i], target: e.target[i],
        relation: e.relation[i], confidence: e.confidence[i] };
      if (!out.has(edge.source)) out.set(edge.source, []);
      out.get(edge.source).push(edge);
      if (!into.has(edge.target)) into.set(edge.target, []);
      into.get(edge.target).push(edge);
    }
    G = { meta: data.meta, nodes, byId, byLabel, byType, out, into };
    return G;
  })().catch(err => { loading = null; throw err; });
  return loading;
}

const norm = (t) => ' ' + String(t || '').replace(/\s+/g, ' ').trim()
  .replace(/\bgraph_nodes_fts\b/g, 'nodes_fts')
  .replace(/\bgraph_nodes\b/g, 'nodes')
  .replace(/\bgraph_edges\b/g, 'edges')
  .replace(/\bsource_id\b/g, 'source')
  .replace(/\btarget_id\b/g, 'target') + ' ';

// LIKE %kw%（含 ESCAPE 转义）-> 子串
function likeNeedle(pat) {
  return String(pat).replace(/^%|%$/g, '').replace(/\\(.)/g, '$1');
}
const byLen = (a, b) => a.label.length - b.label.length;
const slim = (n) => ({ id: n.id, label: n.label, type: n.type, desc: n.desc, source: n.source, license: n.license });
const full = (n) => ({ ...slim(n), commercial: 1 });

// FTS 等价：label/desc 子串命中，label 命中优先、短 label 优先（近似 bm25 排序）
function fts(g, rawKw, limit, offset) {
  const kw = String(rawKw).replace(/^"|"$/g, '').replace(/""/g, '"');
  if (!kw) return [];
  const hits = [];
  for (const n of g.nodes) {
    const inLabel = n.label.includes(kw);
    if (inLabel || (n.desc && n.desc.includes(kw)))
      hits.push({ n, score: (inLabel ? 0 : 1) });
  }
  hits.sort((a, b) => a.score - b.score || byLen(a.n, b.n));
  return hits.slice(offset, offset + limit).map(h => full(h.n));
}

function execute(g, text, params) {
  const t = norm(text);
  const P = params || [];
  const inCount = (re) => { const m = t.match(re); return m ? (m[1].match(/\?/g) || []).length : 0; };

  // 邻居 UNION（directNeighbors）：params [id, id] LIMIT 160
  if (t.includes("AS dir") && t.includes('UNION ALL')) {
    const id = P[0], rows = [];
    for (const e of g.out.get(id) || []) { const n = g.byId.get(e.target); if (n) rows.push({ dir: '->', relation: e.relation, confidence: e.confidence, ...full(n) }); }
    for (const e of g.into.get(id) || []) { const n = g.byId.get(e.source); if (n) rows.push({ dir: '<-', relation: e.relation, confidence: e.confidence, ...full(n) }); }
    return rows.slice(0, 160);
  }
  // BFS UNION IN：params [chunk..., chunk...] LIMIT 400
  if (t.includes('AS from_id') && t.includes('UNION ALL')) {
    const half = P.length / 2, ids = new Set(P.slice(0, half)), rows = [];
    for (const id of ids) {
      for (const e of g.out.get(id) || []) { const n = g.byId.get(e.target); if (n) rows.push({ from_id: e.source, to_id: e.target, relation: e.relation, label: n.label }); }
      for (const e of g.into.get(id) || []) { const n = g.byId.get(e.source); if (n) rows.push({ from_id: e.target, to_id: e.source, relation: e.relation, label: n.label }); }
    }
    return rows.slice(0, 400);
  }
  // explain 邻居 CASE：params [id,id,id,id,limit]
  if (t.includes('CASE WHEN e.source=?')) {
    const id = P[0], lim = P[4] ?? 30, rows = [];
    for (const e of g.out.get(id) || []) { const n = g.byId.get(e.target); if (n) rows.push({ ...slim(n), relation: e.relation, confidence: e.confidence, direction: 'out' }); }
    for (const e of g.into.get(id) || []) { const n = g.byId.get(e.source); if (n) rows.push({ ...slim(n), relation: e.relation, confidence: e.confidence, direction: 'in' }); }
    return rows.slice(0, lim);
  }
  // FTS MATCH：params [kw, limit, offset?]
  if (t.includes('nodes_fts MATCH ?')) {
    const limit = P[1] ?? 20, offset = P[2] ?? 0;
    return fts(g, P[0], limit, offset).map(slimOrFull(t));
  }
  // duanyu 挂载全量
  if (t.includes("d.type = 'duanyu'") && t.includes("e.relation = '断语依据'")) {
    const rows = [];
    for (const d of g.byType.get('duanyu') || [])
      for (const e of g.out.get(d.id) || [])
        if (e.relation === '断语依据') { const tg = g.byId.get(e.target); if (tg) rows.push({ duanyu_id: d.id, label: tg.label, type: tg.type }); }
    return rows;
  }
  // phase9 attached：d.type=? AND t.label IN (...) length BETWEEN 24 AND 420
  if (t.includes('t.label IN (') && t.includes('length(d.desc) BETWEEN')) {
    const type = P[0], labels = new Set(P.slice(1, -1)), lim = P[P.length - 1];
    const seen = new Set(), rows = [];
    for (const label of labels) for (const tg of g.byLabel.get(label) || [])
      for (const e of g.into.get(tg.id) || []) {
        const d = g.byId.get(e.source);
        if (d && d.type === type && d.desc && d.desc.length >= 24 && d.desc.length <= 420 && !seen.has(d.id)) {
          seen.add(d.id); rows.push({ label: d.label, desc: d.desc, source: d.source, license: d.license });
        }
      }
    rows.sort((a, b) => b.desc.length - a.desc.length);
    return rows.slice(0, lim);
  }
  // mountedOf（graph.js）：t.label IN (...) AND n.type=? LIMIT ?
  if (t.includes('t.label IN (') && t.includes('n.type=?')) {
    const lim = P[P.length - 1], type = P[P.length - 2], labels = new Set(P.slice(0, -2)), rows = [];
    for (const label of labels) for (const tg of g.byLabel.get(label) || [])
      for (const e of g.into.get(tg.id) || []) {
        const n = g.byId.get(e.source);
        if (n && n.type === type) rows.push({ ...slim(n), via: tg.label });
      }
    return rows.slice(0, lim);
  }
  // DISTINCT d.* attached：d.type=? AND e.target IN (...) [LIMIT 30]
  if (t.includes('DISTINCT d.*')) {
    const type = P[0], targets = new Set(P.slice(1)), seen = new Set(), rows = [];
    for (const tgId of targets) for (const e of g.into.get(tgId) || []) {
      const d = g.byId.get(e.source);
      if (d && d.type === type && !seen.has(d.id)) { seen.add(d.id); rows.push(full(d)); }
    }
    const m = t.match(/LIMIT (\d+)/);
    return m ? rows.slice(0, Number(m[1])) : rows;
  }
  // SELECT target FROM edges WHERE source IN (...)
  if (t.includes('SELECT target FROM edges')) {
    const rows = [];
    for (const id of P) for (const e of g.out.get(id) || []) rows.push({ target: e.target });
    return rows;
  }
  // evidence core：n.label IN (...) AND n.type IN ('...') LIMIT 60
  if (t.includes('n.label IN (') && t.includes("n.type IN ('")) {
    const types = new Set([...t.matchAll(/'([a-z_]+)'/g)].map(m => m[1]));
    const rows = [];
    for (const label of P) for (const n of g.byLabel.get(label) || [])
      if (types.has(n.type)) rows.push(slim(n));
    return rows.slice(0, 60);
  }
  // type IN (...) SELECT id,label
  if (t.includes('WHERE type IN (')) {
    const rows = [];
    for (const type of P) for (const n of g.byType.get(type) || []) rows.push({ id: n.id, label: n.label });
    return rows;
  }
  // label IN (...)
  if (t.includes('WHERE label IN (')) {
    const rows = [];
    for (const label of P) for (const n of g.byLabel.get(label) || []) rows.push(full(n));
    return rows;
  }
  // id IN (...)
  if (t.includes('WHERE id IN (')) {
    return P.map(id => g.byId.get(id)).filter(Boolean).map(full);
  }
  // type = 'literal' 固定查询（famous/pattern/class_note 案例）
  const typeLit = t.match(/type = '([a-z_]+)'/);
  if (typeLit && t.includes('FROM nodes')) {
    let rows = [...(g.byType.get(typeLit[1]) || [])];
    const between = t.match(/length\(desc\) BETWEEN (\d+) AND (\d+)/);
    if (between) rows = rows.filter(n => n.desc && n.desc.length >= +between[1] && n.desc.length <= +between[2]);
    const ge = t.match(/length\(desc\) >= (\d+)/);
    if (ge) rows = rows.filter(n => n.desc && n.desc.length >= +ge[1]);
    const likes = [...t.matchAll(/desc LIKE '%([^%']+)%'/g)].map(m => m[1]);
    if (likes.length) rows = rows.filter(n => n.desc && likes.some(k => n.desc.includes(k)));
    if (t.includes('ORDER BY label')) rows.sort((a, b) => a.label.localeCompare(b.label, 'zh'));
    const m = t.match(/LIMIT (\d+)/);
    if (m) rows = rows.slice(0, Number(m[1]));
    return rows.map(slim);
  }
  // searchGraph 首查：label=? OR label LIKE ? params [q, q%, q, limit]
  if (t.includes('n.label=? OR n.label LIKE ?')) {
    const q = P[0], lim = P[3] ?? 20;
    const rows = g.nodes.filter(n => n.label === q || n.label.startsWith(q));
    rows.sort((a, b) => (b.label === q) - (a.label === q) || byLen(a, b));
    return rows.slice(0, lim).map(slim);
  }
  // id = ?
  if (t.includes('WHERE id = ?')) {
    const n = g.byId.get(P[0]);
    return n ? [full(n)] : [];
  }
  // label = ?
  if (t.includes('label = ?') || t.includes('n.label=?')) {
    const rows = [...(g.byLabel.get(P[0]) || [])].sort(byLen);
    return rows.slice(0, 1).map(t.includes('n.label') ? slim : full);
  }
  // label LIKE ?（getNode fuzzy / queryByKeyword / searchGraph 短词）
  if (t.includes('label LIKE ?')) {
    const kw = likeNeedle(P[0]);
    let rows = g.nodes.filter(n => n.label.includes(kw)).sort(byLen);
    if (t.includes('LIMIT ? OFFSET ?')) return rows.slice(P[2] ?? 0, (P[2] ?? 0) + (P[1] ?? 30)).map(full);
    if (t.includes('LIMIT ?')) return rows.slice(0, P[1] ?? 20).map(slim);
    return rows.slice(0, 1).map(full);
  }
  const err = new Error('graph-service 未知 SQL 模式: ' + t.slice(0, 160));
  err.status = 400;
  throw err;
}
function slimOrFull(t) {
  // graph.js FTS 查 COLS（无 commercial），graph-reasoning 查 n.*（含 commercial）
  return t.includes('n.*') ? (n) => n : (n) => slim(n);
}

const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    try {
      const g = await load(env);
      if (url.pathname === '/health')
        return json({ ok: true, service: 'ziwei-xingtu-graph', backend: 'memory', ...g.meta });
      if (url.pathname === '/query' && req.method === 'POST') {
        const { text, params } = await req.json();
        return json({ results: execute(g, text, params) });
      }
      if (url.pathname === '/batch' && req.method === 'POST') {
        const { queries } = await req.json();
        return json({ results: (queries || []).map((q) => {
          try { return execute(g, q.text, q.params); }
          catch (e) { return { __error: String(e.message || e) }; }
        }) });
      }
      return json({ ok: false, error: 'not found' }, 404);
    } catch (e) {
      return json({ ok: false, error: String(e.message || e) }, e.status || 500);
    }
  },
};
