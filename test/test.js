// 冒烟测试：启动 MCP server，走 initialize -> tools/list -> 工具调用，断言图谱规模。
const { spawn } = require('child_process');
const path = require('path');
const assert = require('assert');

const serverPath = path.join(__dirname, '..', 'src', 'server.js');
const child = spawn(process.execPath, [serverPath], {
  stdio: ['pipe', 'pipe', 'inherit'],
  env: { ...process.env },
});

let buf = '';
const pending = new Map();
let nextId = 1;
child.stdout.on('data', (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  }
});

function call(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout: ${method}`)), 120000);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}
const toolText = (msg) => JSON.parse(msg.result.content[0].text);

(async () => {
  try {
    const init = await call('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    assert.strictEqual(init.result.serverInfo.name, 'ziwei-xingtu-mcp');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    console.log('ok initialize');

    const list = await call('tools/list');
    const names = list.result.tools.map((t) => t.name);
    for (const n of ['graph_stats', 'search_graph', 'get_node', 'explain_node', 'neighbors', 'path_between', 'chart_subgraph']) {
      assert.ok(names.includes(n), `missing tool ${n}`);
    }
    console.log('ok tools/list:', names.join(', '));

    const stats = toolText(await call('tools/call', { name: 'graph_stats', arguments: {} }));
    assert.strictEqual(stats.nodeCount, 28758, `nodeCount=${stats.nodeCount}`);
    assert.strictEqual(stats.edgeCount, 35242, `edgeCount=${stats.edgeCount}`);
    assert.strictEqual(stats.noncommercialCount, 1848);
    console.log(`ok graph_stats: ${stats.nodeCount} nodes / ${stats.edgeCount} edges`);

    const search = toolText(await call('tools/call', { name: 'search_graph', arguments: { keyword: '机月同梁', limit: 10 } }));
    assert.ok(search.count > 0, 'search 机月同梁 应有结果');
    assert.ok(search.items.every((n) => n.commercial !== false), '默认不应返回非商业隔离节点');
    console.log(`ok search_graph 机月同梁: ${search.count} 条`);

    const explain = toolText(await call('tools/call', { name: 'explain_node', arguments: { name: '天机' } }));
    assert.ok(explain.found && explain.node.label === '天机');
    assert.ok(explain.connections_total > 0);
    console.log(`ok explain_node 天机: ${explain.connections_total} 条关联`);

    const pathRes = toolText(await call('tools/call', { name: 'path_between', arguments: { from: '命宫', to: '财帛宫' } }));
    assert.ok(pathRes.found && pathRes.hops >= 1);
    console.log('ok path_between 命宫->财帛宫:', pathRes.path.map((p) => p.label).join(' -> '));

    const sub = toolText(await call('tools/call', {
      name: 'chart_subgraph',
      arguments: { entities: ['天机', '太阴', '命宫', '化禄', '机月同梁'], placements: ['天机在命宫', '化禄入命宫'] },
    }));
    assert.ok(sub.nodes.length > 0 && sub.ancient.total >= 0);
    console.log(`ok chart_subgraph: ${sub.nodes.length} 节点, 古籍命中 ${sub.ancient.total}, 笔记命中 ${sub.class_notes.total}`);

    console.log('\n全部测试通过');
  } catch (e) {
    console.error('测试失败:', e.message);
    process.exitCode = 1;
  } finally {
    child.kill();
  }
})();
