#!/usr/bin/env node
// 紫微星图 Ziwei Xingtu — 紫微斗数知识图谱 MCP 数据服务（stdio JSON-RPC，零依赖，Node >= 22.5）
// 图谱即数据接口：28,758 节点 / 35,242 边，SQLite + FTS5 全文检索。
// 任何 MCP 客户端（Claude / Cursor / 自研 Agent）接入后即可把图谱当推理知识依据查询。
const readline = require('readline');
const { loadGraph } = require('./data-loader');

const SERVER_INFO = { name: 'ziwei-xingtu-mcp', version: '1.0.0' };
const PROTOCOL_VERSION = '2024-11-05';

let graph = null;
function getGraph() {
  if (!graph) graph = loadGraph();
  return graph;
}

const bool = (desc) => ({ type: 'boolean', description: desc });
const FILTER_PROPS = {
  include_noncommercial: bool('是否包含非商业隔离节点（倪师原话，CC-BY-NC-SA）。默认 false，不返回。'),
  commercial_only: bool('只返回可商用节点（默认即如此；与 include_noncommercial 同时传时以此为准）。'),
};
const opts = (a = {}) => ({
  includeNoncommercial: !!a.include_noncommercial,
  commercialOnly: !!a.commercial_only,
});

const TOOLS = [
  {
    name: 'graph_stats',
    description: '图谱规模与构成：节点/边总数、按类型分布、非商业隔离节点数、数据版本与来源。接入后先调它确认数据就绪。',
    inputSchema: { type: 'object', properties: {} },
    run: () => getGraph().stats(),
  },
  {
    name: 'search_graph',
    description: '关键词全文检索图谱（FTS5，中文子串匹配）：搜星曜、宫位、格局、断语、古籍段落、课堂笔记等。返回节点含出处与授权，结论引用时请标注来源。',
    inputSchema: {
      type: 'object',
      properties: {
        keyword: { type: 'string', description: '检索关键词，如「天机化禄」「三方四正」「机月同梁」' },
        limit: { type: 'integer', description: '返回条数上限，默认 20，最大 100', default: 20 },
        ...FILTER_PROPS,
      },
      required: ['keyword'],
    },
    run: (a) => {
      const limit = Math.min(Math.max(a.limit || 20, 1), 100);
      const items = getGraph().queryByKeyword(a.keyword, limit, opts(a));
      return { keyword: a.keyword, count: items.length, items };
    },
  },
  {
    name: 'get_node',
    description: '按名称或 id 取单个节点详情（释义、出处、授权）。如 get_node("天机")、get_node("major_star:天机")。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '节点名称或 id' },
        ...FILTER_PROPS,
      },
      required: ['name'],
    },
    run: (a) => {
      const node = getGraph().getNode(a.name, opts(a));
      return node ? { found: true, node }
        : { found: false, note: `图谱中无「${a.name}」（或属非商业隔离节点），依据不足，不编造。` };
    },
  },
  {
    name: 'explain_node',
    description: '解释一个概念：节点释义 + 直接关联（关系边、邻居节点），用于回答「X 是什么意思」并给出图谱依据。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '概念名称，如「化忌」「命宫」「杀破狼」' },
        limit: { type: 'integer', description: '关联条数上限，默认 30，最大 200', default: 30 },
        ...FILTER_PROPS,
      },
      required: ['name'],
    },
    run: (a) => {
      const r = getGraph().neighbors(a.name, 1, 2000, opts(a));
      if (!r.found) return r;
      const limit = Math.min(Math.max(a.limit || 30, 1), 200);
      return {
        found: true, node: r.node,
        connections_total: r.connections_total,
        connections: r.connections.slice(0, limit),
      };
    },
  },
  {
    name: 'neighbors',
    description: '取节点的邻居子图（BFS，depth 1-3）：节点、边与连接总数。用于沿关系边展开推理依据，如某星三方四正会照哪些宫。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '起点节点名称或 id' },
        depth: { type: 'integer', description: '展开深度 1-3，默认 1', default: 1 },
        limit: { type: 'integer', description: '节点数上限，默认 200，最大 2000', default: 200 },
        ...FILTER_PROPS,
      },
      required: ['name'],
    },
    run: (a) => {
      const depth = Math.min(Math.max(a.depth || 1, 1), 3);
      const limit = Math.min(Math.max(a.limit || 200, 1), 2000);
      const r = getGraph().neighbors(a.name, depth, limit, opts(a));
      if (!r.found) return r;
      return {
        found: true, node: r.node, depth,
        node_count: r.nodes.length, edge_count: r.edges.length,
        connections_total: r.connections_total,
        nodes: r.nodes, edges: r.edges,
      };
    },
  },
  {
    name: 'path_between',
    description: '查两个概念在图谱中的关系路径（最短路径，含每跳关系名）。如 path_between("命宫","财帛宫")。',
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: '起点概念' },
        to: { type: 'string', description: '终点概念' },
        ...FILTER_PROPS,
      },
      required: ['from', 'to'],
    },
    run: (a) => getGraph().pathBetween(a.from, a.to, opts(a)),
  },
  {
    name: 'chart_subgraph',
    description: '按命盘实体返回推理依据子图：命中星曜/宫位/四化/格局节点、落宫断语、相关断语、古籍段落与课堂笔记（限量+总数）。排盘后把命盘结构传入，拿依据再做解读；出生信息不落库。',
    inputSchema: {
      type: 'object',
      properties: {
        palaces: {
          type: 'array', description: '十二宫数组：[{name:"命宫", majorStars:[{name:"天机"}| "天机"], minorStars:[...], adjectiveStars:[...]}]',
          items: { type: 'object' },
        },
        sihua: {
          type: 'array', description: '生年四化：[{mutagen:"化禄", star:"天机", palace:"命宫"}]',
          items: { type: 'object' },
        },
        patterns: {
          type: 'array', description: '命中格局：["机月同梁"] 或 [{name:"机月同梁"}]',
          items: {},
        },
        entities: {
          type: 'array', items: { type: 'string' },
          description: '简化传法：实体名列表，如 ["天机","太阴","命宫","化禄","机月同梁"]',
        },
        placements: {
          type: 'array', items: { type: 'string' },
          description: '落宫标签列表，如 ["天机在命宫","化禄入命宫"]',
        },
        five_elements_class: { type: 'string', description: '五行局，如「水二局」' },
      },
    },
    run: (a) => getGraph().chartSubgraph({
      palaces: a.palaces, sihua: a.sihua, patterns: a.patterns,
      entities: a.entities, placements: a.placements,
      fiveElementsClass: a.five_elements_class,
    }),
  },
];

function send(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }
function reply(id, result) { send({ jsonrpc: '2.0', id, result }); }
function replyError(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }); }

function handle(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    // 预热数据（首次构建索引），失败也不阻塞握手，工具调用时再报错
    try { getGraph(); } catch (e) { console.error('[ziwei-xingtu-mcp] data load failed:', e.message); }
    return reply(id, {
      protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: SERVER_INFO,
    });
  }
  if (method === 'notifications/initialized' || method?.startsWith('notifications/')) return;
  if (method === 'ping') return reply(id, {});
  if (method === 'tools/list') {
    return reply(id, {
      tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
    });
  }
  if (method === 'tools/call') {
    const tool = TOOLS.find((t) => t.name === params?.name);
    if (!tool) return replyError(id, -32602, `unknown tool: ${params?.name}`);
    try {
      const result = tool.run(params.arguments || {});
      return reply(id, {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        isError: false,
      });
    } catch (e) {
      return reply(id, {
        content: [{ type: 'text', text: `工具 ${tool.name} 执行失败: ${e.message}` }],
        isError: true,
      });
    }
  }
  if (id !== undefined) replyError(id, -32601, `method not found: ${method}`);
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  try { handle(msg); } catch (e) {
    if (msg.id !== undefined) replyError(msg.id, -32603, e.message);
  }
});
