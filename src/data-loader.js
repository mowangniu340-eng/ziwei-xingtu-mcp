// 数据加载：图谱数据随仓库以文本形式分发（data/graph.json.gz.base64，约 3.2MB），
// 首次启动自动解码 -> 解压 -> 构建 SQLite+FTS 索引到本地缓存目录，后续复用。
// 外部数据覆盖（优先级从高到低）：
//   ZIWEI_GRAPH_DB   指向已构建好的 graph.db（SQLite）
//   ZIWEI_GRAPH_JSON 指向 graph.json（开源交换格式），将构建缓存库
//   ZIWEI_GRAPH_CACHE_DIR 自定义缓存目录（默认 ~/.cache/ziwei-xingtu-mcp）
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { buildDb, buildDbFromGraph, openDb } = require('./graph-db');

const BUNDLED_B64 = path.join(__dirname, '..', 'data', 'graph.json.gz.base64');

function cacheDir() {
  return process.env.ZIWEI_GRAPH_CACHE_DIR ||
    path.join(os.homedir(), '.cache', 'ziwei-xingtu-mcp');
}

function log(...args) { console.error('[ziwei-xingtu-mcp]', ...args); }

/** 确保缓存库存在并打开，返回查询 API。 */
function loadGraph() {
  // 1) 外部已构建数据库
  if (process.env.ZIWEI_GRAPH_DB) {
    const api = openDb(process.env.ZIWEI_GRAPH_DB);
    if (!api) throw new Error(`ZIWEI_GRAPH_DB 指向的文件不存在: ${process.env.ZIWEI_GRAPH_DB}`);
    log('using external db:', process.env.ZIWEI_GRAPH_DB);
    return api;
  }

  const dir = cacheDir();
  fs.mkdirSync(dir, { recursive: true });

  // 2) 外部 graph.json
  if (process.env.ZIWEI_GRAPH_JSON) {
    const src = process.env.ZIWEI_GRAPH_JSON;
    if (!fs.existsSync(src)) throw new Error(`ZIWEI_GRAPH_JSON 指向的文件不存在: ${src}`);
    const stamp = crypto.createHash('sha256')
      .update(src + ':' + fs.statSync(src).size + ':' + fs.statSync(src).mtimeMs)
      .digest('hex').slice(0, 16);
    const dbPath = path.join(dir, `graph-ext-${stamp}.db`);
    if (!fs.existsSync(dbPath)) {
      log('building cache db from external json:', src);
      buildDb(src, dbPath);
    }
    return openDb(dbPath);
  }

  // 3) 随包分发的压缩数据
  if (!fs.existsSync(BUNDLED_B64)) {
    throw new Error('未找到随包图谱数据 data/graph.json.gz.base64，也未设置 ZIWEI_GRAPH_DB / ZIWEI_GRAPH_JSON');
  }
  const b64 = fs.readFileSync(BUNDLED_B64, 'utf8');
  const stamp = crypto.createHash('sha256').update(b64).digest('hex').slice(0, 16);
  const dbPath = path.join(dir, `graph-${stamp}.db`);
  if (!fs.existsSync(dbPath)) {
    log('first run: decoding bundled graph data and building SQLite+FTS index ->', dbPath);
    const json = zlib.gunzipSync(Buffer.from(b64, 'base64')).toString('utf8');
    const graph = JSON.parse(json);
    const tmpPath = dbPath + '.tmp-' + process.pid;
    buildDbFromGraph(graph, tmpPath, 'data/graph.json.gz.base64');
    fs.renameSync(tmpPath, dbPath);
    log(`index ready: ${graph.nodes.length} nodes / ${graph.edges.length} edges`);
  }
  return openDb(dbPath);
}

module.exports = { loadGraph, BUNDLED_B64, cacheDir };
