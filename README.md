# 紫微星图 Ziwei Xingtu — 紫微斗数知识图谱 MCP 数据服务

把「紫微星图」紫微斗数知识图谱做成**独立的数据接口**：一个零依赖的 MCP server，任何 MCP 客户端（Claude、Cursor、自研 Agent）接入后，都能把图谱当作推理知识依据查询——查星曜宫位、沿关系边展开、按命盘实体取断语与古籍/课堂笔记原文，每条结果带出处与授权。

- **规模**：28,758 节点 / 35,242 边
- **存储**：SQLite + FTS5 全文检索（中文子串匹配），Node 内置 `node:sqlite`，**零第三方依赖**，需 Node ≥ 22.5
- **数据分发**：图谱以文本形式随仓库分发（`data/graph.json.gz.base64`，约 3.2 MB），首次启动自动解码、解压并构建索引到本地缓存（`~/.cache/ziwei-xingtu-mcp/`），后续启动直接复用

## 快速接入

### 方式一：npx（发布到 npm 后）

```json
{
  "mcpServers": {
    "ziwei-xingtu": {
      "command": "npx",
      "args": ["-y", "ziwei-xingtu-mcp"]
    }
  }
}
```

### 方式二：本地路径（克隆本仓库）

```bash
git clone <本仓库地址> ziwei-xingtu-mcp
cd ziwei-xingtu-mcp && npm test   # 验证数据与工具
```

```json
{
  "mcpServers": {
    "ziwei-xingtu": {
      "command": "node",
      "args": ["/absolute/path/to/ziwei-xingtu-mcp/src/server.js"]
    }
  }
}
```

## 工具清单

| 工具 | 用途 | 示例 |
|---|---|---|
| `graph_stats` | 图谱规模、类型分布、数据版本 | 接入后先调它确认数据就绪 |
| `search_graph` | 关键词全文检索（FTS5） | `{"keyword":"机月同梁"}` |
| `get_node` | 按名称/id 取节点详情 | `{"name":"天机"}` |
| `explain_node` | 概念释义 + 直接关联 | `{"name":"化忌"}` |
| `neighbors` | 邻居子图 BFS（depth 1-3） | `{"name":"命宫","depth":1}` |
| `path_between` | 两概念关系路径 | `{"from":"命宫","to":"财帛宫"}` |
| `chart_subgraph` | 按命盘实体返回依据子图：落宫断语、相关断语、古籍、课堂笔记 | 见下 |

`chart_subgraph` 两种传法：

```jsonc
// 简化：实体名列表
{"entities":["天机","太阴","命宫","化禄","机月同梁"],
 "placements":["天机在命宫","化禄入命宫"]}

// 完整：排盘结果结构（出生信息不落库，只传命盘结构）
{"palaces":[{"name":"命宫","majorStars":[{"name":"天机"},{"name":"太阴"}]}],
 "sihua":[{"mutagen":"化禄","star":"天机","palace":"命宫"}],
 "patterns":["机月同梁"], "five_elements_class":"水二局"}
```

### 授权过滤

非商业隔离节点（倪师原话 1,848 条，CC-BY-NC-SA）**默认不返回**。确需包含时传 `include_noncommercial: true`；`commercial_only: true` 显式只返回可商用节点。商用场景请保持默认。

## 数据构成与授权分层

| 内容 | 数量 | 授权 |
|---|---|---|
| 课堂笔记（倪海厦《天纪》，带集/块/时间标记） | 26,337 | CC-BY-4.0，须署名 |
| 倪师原话短引文（隔离，默认不返回） | 1,848 | CC-BY-NC-SA-4.0，非商业 |
| 星曜×宫位落宫要点、四化入宫、断语、格局等种子知识 | 约 400 | MIT（本项目整理） |
| 格局知识库（上游） | 90 个格局节点（其中 28 条可执行判定在配套 Agent 项目） | MIT |
| 古籍原文节选（《骨髓赋》《紫微斗数全集》《紫微斗数全书》） | 75 段 | 公有领域 |
| 合盘知识、干支常量、名人命盘等 | 约 50 | MIT |

上游来源：[Renhuai123/ziwei-doushu](https://github.com/Renhuai123/ziwei-doushu)。每条节点/边都带 `source` 与 `license`，引用结论时请标注出处；课堂笔记须署名，倪师原话仅限非商业使用。

已知限制：上游星曜详细论断库开源版为空占位，落宫断语为种子整理；古籍为节选非全本；课堂笔记 41.7% 已关键词挂载到星曜/宫位/格局，其余靠全文检索。

## 配置（环境变量）

| 变量 | 说明 |
|---|---|
| `ZIWEI_GRAPH_DB` | 指向已构建好的 `graph.db`（SQLite），跳过解码构建 |
| `ZIWEI_GRAPH_JSON` | 指向外部 `graph.json`（开源交换格式），构建缓存库后使用 |
| `ZIWEI_GRAPH_CACHE_DIR` | 缓存目录，默认 `~/.cache/ziwei-xingtu-mcp` |

## 更新数据

图谱源数据在配套项目「观星阁 Guanxing」中维护（种子图谱 + 上游摄入管线）。更新后重新打包：

```bash
gzip -9 -c graph.json | base64 -w 76 > data/graph.json.gz.base64
npm test   # 断言节点/边数，更新后同步修改 test/test.js 中的期望值
```

缓存库以数据文件哈希命名，数据更新后首次启动会自动重建索引，旧缓存可手动删除。

## Cloudflare 图谱 Worker

图谱查询 Worker（`ziwei-xingtu-graph`）代码与数据均在本仓：`cloudflare/src/index.js` + `data/graph.json.gz.base64`，部署时生成可见版资产（剔除引用层，26,910 节点 / 33,516 边）。观星阁应用经 service binding 调用 `POST /query`、`POST /batch`、`GET /health`，应用仓不保存图谱数据与 Worker 代码。

部署：push 到 main 自动部署 staging（`ziwei-xingtu-graph-staging`）验证；生产切换在 Actions 手动 workflow_dispatch 选择 production。需仓库 Secrets：`CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`。回滚：重新部署上一版本 Worker，或在 Cloudflare 回滚到上一部署版本；service binding 名称不变，应用侧无需改动。

## 定位说明

本服务只做**图谱数据接口**，不含排盘与解读：排盘（确定性算法）与 AI 解读在配套的「观星阁 Guanxing」紫微斗数 Agent 项目中。典型组合：Agent 排盘 → 调 `chart_subgraph` 取依据 → 大模型综合推理并标注出处。图谱中查不到依据时应明说依据不足，不要编造。

## 免责声明

传统文化学习与娱乐参考，不构成医疗、投资、婚嫁等重大决策依据。

## License

代码 MIT（见 [LICENSE](LICENSE)）；图谱数据按上表分层授权。
