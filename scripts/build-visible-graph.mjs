// 从本仓完整图谱 data/graph.json.gz.base64 生成 Cloudflare 图谱 Worker 资产：
// 剔除 commercial=false 的倪师原话引用层，列式瘦身 -> cloudflare/public/graph.json.gz（gitignore，不重复存数据）
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const b64 = fs.readFileSync(path.join(root, 'data', 'graph.json.gz.base64'), 'utf8');
const graph = JSON.parse(zlib.gunzipSync(Buffer.from(b64, 'base64')).toString('utf8'));
const nodes = graph.nodes.filter((n) => n.commercial !== false);
const ids = new Set(nodes.map((n) => n.id));
const edges = graph.edges.filter((e) => ids.has(e.source) && ids.has(e.target));
if (nodes.some((n) => n.type === 'quote')) throw new Error('可见图谱不应包含 quote 引用层');
const col = (rows, key) => rows.map((r) => r[key] ?? null);
const asset = {
  meta: { nodes: graph.nodes.length, edges: graph.edges.length, visibleNodes: nodes.length, visibleEdges: edges.length, source: 'ziwei-xingtu-mcp' },
  n: { id: col(nodes,'id'), label: col(nodes,'label'), type: col(nodes,'type'), desc: col(nodes,'desc'), source: col(nodes,'source'), license: col(nodes,'license') },
  e: { source: col(edges,'source'), target: col(edges,'target'), relation: col(edges,'relation'), confidence: col(edges,'confidence') },
};
const out = path.join(root, 'cloudflare', 'public', 'graph.json.gz');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, zlib.gzipSync(JSON.stringify(asset), { level: 9 }));
console.log(`visible graph asset: ${nodes.length} nodes / ${edges.length} edges (full ${graph.nodes.length}/${graph.edges.length})`);
