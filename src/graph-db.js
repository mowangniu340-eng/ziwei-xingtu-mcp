// 紫微星图 Ziwei Xingtu 查询层：graph.json（开源交换格式）-> SQLite + FTS5 查询库。
// 使用 Node 内置 node:sqlite（Node >= 22.5），零第三方依赖。
// 表：meta / nodes / edges + nodes_fts 全文索引。
// 查询 API：getNode / neighbors(depth) / pathBetween / queryByKeyword / chartSubgraph / stats
// 授权隔离：commercial=false 节点（倪师原话，CC-BY-NC-SA）默认不返回；
// 传 { includeNoncommercial: true } 才包含，{ commercialOnly: true } 显式只返回可商用节点。
const fs = require('fs'); const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const SCHEMA = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE nodes (
  id TEXT PRIMARY KEY, label TEXT NOT NULL, type TEXT NOT NULL,
  desc TEXT, source TEXT, license TEXT,
  commercial INTEGER NOT NULL DEFAULT 1, meta TEXT
);
CREATE VIRTUAL TABLE nodes_fts USING fts5(id UNINDEXED, label, desc, tokenize='trigram');
CREATE TABLE edges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL REFERENCES nodes(id),
  target_id TEXT NOT NULL REFERENCES nodes(id),
  relation TEXT NOT NULL, confidence TEXT, source_ref TEXT, license TEXT,
  UNIQUE(source_id, target_id, relation)
);
CREATE INDEX idx_nodes_type ON nodes(type);
CREATE INDEX idx_nodes_label ON nodes(label);
CREATE INDEX idx_edges_source ON edges(source_id);
CREATE INDEX idx_edges_target ON edges(target_id);
CREATE INDEX idx_edges_relation ON edges(relation);
`;

/** 从 graph.json 重建 graph.db（覆盖式）。返回 {nodeCount, edgeCount, dbPath} */
function buildDb(jsonPath, dbPath) {
  if (!jsonPath || !dbPath) throw new Error('buildDb(jsonPath, dbPath) 需要两个路径参数');
  const g = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');
    db.exec(SCHEMA);
    const insNode = db.prepare('INSERT INTO nodes(id,label,type,desc,source,license,commercial,meta) VALUES(?,?,?,?,?,?,?,?)');
    const insFts = db.prepare('INSERT INTO nodes_fts(id,label,desc) VALUES(?,?,?)');
    const insEdge = db.prepare(
      'INSERT OR IGNORE INTO edges(source_id,target_id,relation,confidence,source_ref,license) VALUES(?,?,?,?,?,?)');
    const insMeta = db.prepare('INSERT INTO meta(key,value) VALUES(?,?)');
    db.exec('BEGIN');
    for (const n of g.nodes) { insNode.run(n.id, n.label, n.type, n.desc || '', n.source || '', n.license || '',
        n.commercial === false ? 0 : 1, n.meta ? JSON.stringify(n.meta) : null);
        insFts.run(n.id, n.label, n.desc || ''); }
    for (const e of g.edges) insEdge.run(e.source, e.target, e.relation, e.confidence || '', e.source_ref || '', e.license || '');
    insMeta.run('name', g.meta?.name || 'ziwei-xingtu');
    insMeta.run('version', g.meta?.version || '');
    insMeta.run('schema_version', String(g.graph?.schema_version ?? 1));
    insMeta.run('built_from', path.basename(jsonPath));
    insMeta.run('built_at', new Date().toISOString());
    db.exec('COMMIT');
    const nodeCount = db.prepare('SELECT COUNT(*) c FROM nodes').get().c;
    const edgeCount = db.prepare('SELECT COUNT(*) c FROM edges').get().c;
    insMeta.run('node_count', String(nodeCount));
    insMeta.run('edge_count', String(edgeCount));
    db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE;');
    return { nodeCount, edgeCount, dbPath };
  } finally { db.close(); }
}

/** 从已解析的图谱对象构建 SQLite 库（覆盖式）。 */
function buildDbFromGraph(g, dbPath, builtFrom = 'graph.json') {
  const tmpJson = dbPath + '.src.json';
  fs.writeFileSync(tmpJson, JSON.stringify(g));
  try { const r = buildDb(tmpJson, dbPath); return r; }
  finally { try { fs.unlinkSync(tmpJson); } catch {} }
}

/** 打开图谱数据库；文件不存在返回 null */
function openDb(dbPath) {
  if (!dbPath || dbPath === 'none' || !fs.existsSync(dbPath)) return null;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  return makeApi(db);
}

function rowToNode(r) {
  if (!r) return null;
  const n = { id: r.id, label: r.label, type: r.type, desc: r.desc, source: r.source, license: r.license,
    commercial: r.commercial !== 0 };
  if (r.meta) { try { n.meta = JSON.parse(r.meta); } catch {} }
  return n;
}
function rowToEdge(r) {
  return { source: r.source_id, target: r.target_id, relation: r.relation,
    confidence: r.confidence, source_ref: r.source_ref, license: r.license };
}

function makeApi(db) {
  const qNodeById = db.prepare('SELECT * FROM nodes WHERE id=?');
  const qNodeByLabel = db.prepare('SELECT * FROM nodes WHERE label=?');
  const qNodeLike = db.prepare("SELECT * FROM nodes WHERE label LIKE ? ESCAPE '\\' ORDER BY length(label) LIMIT 1");
  const qOut = db.prepare('SELECT * FROM edges WHERE source_id=?');
  const qIn = db.prepare('SELECT * FROM edges WHERE target_id=?');

  const visible = (node, opts = {}) =>
    node && (opts.includeNoncommercial && !opts.commercialOnly ? true : node.commercial !== false);
  function getNode(nameOrId, opts = {}) {
    if (!nameOrId) return null;
    const n = rowToNode(qNodeById.get(nameOrId) || qNodeByLabel.get(nameOrId) ||
      qNodeLike.get('%' + String(nameOrId).replace(/[%_\\]/g, '\\$&') + '%'));
    return visible(n, opts) ? n : null;
  }
  const qNbr = db.prepare(
    `SELECT '->' dir, e.relation, e.confidence, n.* FROM edges e JOIN nodes n ON n.id=e.target_id WHERE e.source_id=?
     UNION ALL
     SELECT '<-' dir, e.relation, e.confidence, n.* FROM edges e JOIN nodes n ON n.id=e.source_id WHERE e.target_id=?`);
  function directNeighbors(id) {
    return qNbr.all(id, id).map(r => ({ dir: r.dir, relation: r.relation, confidence: r.confidence, node: rowToNode(r) }));
  }
  /** BFS 邻居子图：depth=1 为直接邻居 */
  function neighbors(nameOrId, depth = 1, limit = 2000, opts = {}) {
    const start = getNode(nameOrId, opts);
    if (!start) return { found: false, note: `图谱中无「${nameOrId}」，依据不足，不编造。`, nodes: [], edges: [] };
    const seen = new Map([[start.id, start]]); let frontier = [start.id];
    const prio = { major_star:0, palace:0, sihua:0, pattern:1, minor_star:1, theme:1,
      star_palace:2, sihua_palace:2, ancient_text:3, duanyu:3, heming:3, class_note:4, quote:5 };
    for (let d = 0; d < depth && frontier.length && seen.size < limit; d++) {
      const next = [];
      for (const id of frontier) {
        const conns = directNeighbors(id).sort((a,b)=>(prio[a.node.type]??3)-(prio[b.node.type]??3));
        for (const c of conns) {
          if (!visible(c.node, opts)) continue;
          if (seen.size >= limit) break;
          if (!seen.has(c.node.id)) { seen.set(c.node.id, c.node); next.push(c.node.id); }
        }
      }
      frontier = next;
    }
    const ids = [...seen.keys()];
    let edges;
    if (depth === 1) { // 直接边即可，避免大 IN 查询
      edges = db.prepare('SELECT * FROM edges WHERE source_id=? OR target_id=?').all(start.id, start.id)
        .filter(e => seen.has(e.source_id) && seen.has(e.target_id)).map(rowToEdge);
    } else {
      const ph = ids.map(() => '?').join(',');
      edges = db.prepare(`SELECT * FROM edges WHERE source_id IN (${ph}) AND target_id IN (${ph})`)
        .all(...ids, ...ids).map(rowToEdge);
    }
    const conns = directNeighbors(start.id).filter(c => visible(c.node, opts));
    return { found: true, node: start, depth, nodes: [...seen.values()], edges,
      connections_total: conns.length,
      connections: conns.slice(0, 200).map(c => ({ dir: c.dir, relation: c.relation,
        confidence: c.confidence, label: c.node.label, type: c.node.type, desc: c.node.desc })) };
  }
  function pathBetween(a, b, opts = {}) {
    const A = getNode(a, opts), B = getNode(b, opts);
    if (!A || !B) return { found: false, note: '起点或终点不在图谱中' };
    const prev = new Map([[A.id, null]]); const q = [A.id];
    while (q.length) {
      const cur = q.shift(); if (cur === B.id) break;
      for (const c of directNeighbors(cur))
        if (visible(c.node, opts) && !prev.has(c.node.id)) { prev.set(c.node.id, { from: cur, relation: c.relation }); q.push(c.node.id); }
    }
    if (!prev.has(B.id)) return { found: false, note: '无连接路径' };
    const arr = []; let cur = B.id;
    while (cur) { const n = rowToNode(qNodeById.get(cur)); const p = prev.get(cur);
      arr.unshift({ label: n.label, via: p ? p.relation : null }); cur = p ? p.from : null; }
    return { found: true, hops: arr.length - 1, path: arr };
  }
  /** 关键词检索：label/desc 模糊匹配 */
  function queryByKeyword(keyword, limit = 50, opts = {}) {
    const k = String(keyword).trim();
    const commercialOnly = (opts.commercialOnly || !opts.includeNoncommercial) ? ' AND n.commercial=1' : '';
    if (k.length >= 3) { // FTS5 trigram 全文检索（中文子串）
      try {
        const rows = db.prepare(
          `SELECT n.* FROM nodes_fts f JOIN nodes n ON n.id=f.id
           WHERE nodes_fts MATCH ?${commercialOnly} ORDER BY bm25(nodes_fts) LIMIT ?`)
          .all('"' + k.replace(/"/g, '""') + '"', limit);
        if (rows.length) return rows.map(rowToNode);
      } catch { /* FTS 不可用时回退 LIKE */ }
    }
    const kw = '%' + k.replace(/[%_\\]/g, '\\$&') + '%';
    const rows = db.prepare(
      `SELECT * FROM nodes n WHERE (label LIKE ? ESCAPE '\\' OR desc LIKE ? ESCAPE '\\')${commercialOnly.replace('n.','')}
       ORDER BY (label LIKE ? ESCAPE '\\') DESC, length(label) LIMIT ?`)
      .all(kw, kw, kw, limit);
    return rows.map(rowToNode);
  }
  function allLabels() { return db.prepare(
      "SELECT label FROM nodes WHERE type IN ('major_star','minor_star','palace','sihua','pattern','theme','star_palace','sihua_palace')")
      .all().map(r => r.label); }
  /** 命盘实例子图：命中星曜/宫位/四化/格局 + 落宫断语 + 相关断语。出生信息不落库。 */
  function chartSubgraph(chart = {}) {
    const labels = new Set(chart.entities || []);
    const placementLabels = new Set(chart.placements || []);
    (chart.palaces || []).forEach(p => {
      labels.add(p.name);
      [...(p.majorStars || []), ...(p.minorStars || [])].forEach(s => labels.add(typeof s === 'string' ? s : s.name));
      (p.adjectiveStars || []).forEach(n => labels.add(n));
      (p.majorStars || []).forEach(s => placementLabels.add(`${typeof s === 'string' ? s : s.name}在${p.name}`));
    });
    (chart.sihua || []).forEach(s => { if (s.mutagen) labels.add(s.mutagen); if (s.star) labels.add(s.star);
      if (s.mutagen && s.palace) placementLabels.add(`${s.mutagen}入${s.palace}`); });
    (chart.patterns || []).forEach(p => labels.add(typeof p === 'string' ? p : p.name));
    if (chart.fiveElementsClass) labels.add(chart.fiveElementsClass);
    const wanted = [...labels, ...placementLabels];
    const ph = wanted.map(() => '?').join(',');
    const nodes = db.prepare(`SELECT * FROM nodes WHERE label IN (${ph})`).all(...wanted).map(rowToNode);
    const ids = new Set(nodes.map(n => n.id));
    // 相关断语：须命中至少一个非宫位附件（星曜/四化/格局等具体条件），
    // 避免仅因宫位名恒在盘中而全量命中；纯宫位断语须命中 >=2 个宫位附件。
    const attachRows = db.prepare(
      `SELECT e.source_id AS duanyu_id, t.label AS label, t.type AS type
       FROM edges e JOIN nodes d ON d.id=e.source_id JOIN nodes t ON t.id=e.target_id
       WHERE d.type='duanyu' AND e.relation='断语依据'`).all();
    const byDuanyu = new Map();
    for (const r of attachRows) {
      if (!byDuanyu.has(r.duanyu_id)) byDuanyu.set(r.duanyu_id, []);
      byDuanyu.get(r.duanyu_id).push(r);
    }
    const labelSet = new Set(wanted);
    const duanyuIds = [...byDuanyu.entries()].filter(([, atts]) => {
      const hit = atts.filter(a => labelSet.has(a.label));
      const specific = hit.filter(a => a.type !== 'palace').length;
      return specific >= 1 || hit.length >= 2;
    }).map(([id]) => id);
    const duanyu = duanyuIds.length
      ? db.prepare(`SELECT * FROM nodes WHERE id IN (${duanyuIds.map(() => '?').join(',')})`)
          .all(...duanyuIds).map(rowToNode)
      : [];
    duanyu.forEach(n => ids.add(n.id));
    const allIds = [...ids]; const ph3 = allIds.map(() => '?').join(',');
    const edges = db.prepare(`SELECT * FROM edges WHERE source_id IN (${ph3}) AND target_id IN (${ph3})`)
      .all(...allIds, ...allIds).map(rowToEdge);
    const placements = nodes.filter(n => n.type === 'star_palace' || n.type === 'sihua_palace');
    // 古籍/课堂笔记命中：挂载到本盘星曜/宫位/格局的条目（原话默认排除，限量返回+总数）
    const keyPalaces = ['命宫','财帛宫','官禄宫','夫妻宫'];
    const keyStars = new Set((chart.palaces || []).filter(p => keyPalaces.includes(p.name))
      .flatMap(p => (p.majorStars || []).map(s => typeof s === 'string' ? s : s.name)));
    (chart.sihua || []).forEach(s => { if (s.star) keyStars.add(s.star); });
    // 仅传 entities 时：实体中的主星也作为古籍/笔记命中的核心
    if (!chart.palaces) for (const l of labels) keyStars.add(l);
    const coreIds = nodes.filter(n =>
      (n.type === 'major_star' && keyStars.has(n.label)) || n.type === 'pattern').map(n => n.id);
    const extra = (type, lim) => {
      if (!coreIds.length) return { total: 0, items: [] };
      const phx = coreIds.map(() => '?').join(',');
      const total = db.prepare(
        `SELECT COUNT(DISTINCT e.source_id) c FROM edges e JOIN nodes d ON d.id=e.source_id
         WHERE d.type=? AND e.target_id IN (${phx})`).get(type, ...coreIds).c;
      const items = db.prepare(
        `SELECT DISTINCT d.* FROM edges e JOIN nodes d ON d.id=e.source_id
         WHERE d.type=? AND e.target_id IN (${phx}) LIMIT ?`).all(type, ...coreIds, lim).map(rowToNode);
      return { total, items: items.map(n => ({ label: n.label, text: n.desc, source: n.source, license: n.license })) };
    };
    const ancient = extra('ancient_text', 30), classNotes = extra('class_note', 30);
    return { nodes: [...nodes, ...duanyu], edges, ancient, class_notes: classNotes,
      placements: placements.map(n => ({ label: n.label, text: n.desc, source: n.source, license: n.license })),
      duanyu: duanyu.map(n => ({ text: n.desc, source: n.source, license: n.license })) };
  }
  function stats() {
    const meta = Object.fromEntries(db.prepare('SELECT key,value FROM meta').all().map(r => [r.key, r.value]));
    return { nodeCount: db.prepare('SELECT COUNT(*) c FROM nodes').get().c,
      edgeCount: db.prepare('SELECT COUNT(*) c FROM edges').get().c,
      byType: Object.fromEntries(db.prepare('SELECT type,COUNT(*) c FROM nodes GROUP BY type').all().map(r => [r.type, r.c])),
      noncommercialCount: db.prepare('SELECT COUNT(*) c FROM nodes WHERE commercial=0').get().c,
      meta };
  }
  return { getNode, neighbors, pathBetween, queryByKeyword, chartSubgraph, stats, allLabels,
    close: () => db.close(), _db: db };
}

module.exports = { buildDb, buildDbFromGraph, openDb };
