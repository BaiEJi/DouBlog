# blog 模块（博客 / 知识库）

> 模块文档，**2026-10-21 更新**，来源：`backend/app/blog/**`、`backend/tests/blog/`、`frontend/src/blog/**`（api.md 第 3/4/5/7/8 节为接口契约正本，本文与其交叉验证、不重复抄示例）。
> 骨架契约（`run_db` / `api_response` / `require_basic` / 模块三契约）见 `docs/fastapi-migration.md` 与 `backend.md` 第 2 节。

---

## MCP 接入

在配置中心为本模块启用工具并签发令牌，再连接 `/mcp/blog`。Agent 可先调用 `get_agent_handbook` 读取 Markdown 指南，再用 `list_workspaces`、`get_workspace_tree` 取知识库及文章版本。用 `read_knowledge_batch` 一次读取最多 50 篇文章，长正文可通过 `read_knowledge` 续读。原有 `read_articles` 调用仍使用批量读取的同一开关。文章和知识库可以保存或删除，`reorder_articles` 排列顶级或任意父文章下的同级文章。资料检索、日记、书签与资产工具继续可用。[MCP 工具清单](../../api.md#mcp-模块目录)

## 1. 功能概述

单用户博客/知识库，系统的第一个能力包（stone 视觉基准模块）。核心能力：

| 能力 | 说明 |
|---|---|
| 知识库（Workspace）隔离 | 文章按库分组：库间树/列表互不可见；`name` 库内唯一；不支持跨库移动/父子；删除保护（非空库、最后一个库不可删） |
| 3 层树形结构 | 虚拟根 id=0；顶级顺序存 `blog_workspaces.children_order`，子级顺序存父文章 `children_order`；拖拽排序（dnd-kit） |
| 双链 | `[[name]]` / `[[标题]]` / `[[名\|显示文字]]`；**渲染在前端**（`md.js` wiki_link + `applyWikiLinks`），**反链在后端**（同库 PostLink 投影查询） |
| 图片 | 粘贴/拖拽/按钮上传（uuid 文件名落盘 `data/images/`）+ 目录围栏下载；上传白名单不含 svg、下载白名单含 svg |
| 导出 | 全库 Markdown zip 备份（`GET /api/export/markdown`）+ 单篇 .md 纯前端导出（详情页） |
| 最近浏览 | `last_viewed_at` 倒序跨库横条（首页）；仅真实浏览计入，预取不计 |
| SWR 预取 | 链接 hover/focus → `prefetchPost(?no_view=1)`；详情页命中缓存即渲染、后台重拉覆盖；保存/删除后 `invalidatePost` |
| 其他 | 浏览计数实时写库、操作审计（AuditLog）、keyword 全文搜索（标题/摘要/英文名/正文，跨库）、gzip（全局中间件 ≥1KB） |

模块包契约：`app/blog/__init__.py` 导出 `router`（挂 posts/images/workspaces/export + 子域 assets/diary/bookmarks 七个子 router）+ `ensure_migrations(engine)`（链式调用知识库/资产库/日记/书签四组迁移）；无 `start_background`（本模块无后台线程）。

---

## 2. 数据模型（`app/blog/models.py`）

业务表均在共享库，表名规则 `模块名_表名`（存量旧表由 `db.py` 启动 RENAME 幂等改名，见 backend.md 3.3）。

### 2.1 `blog_workspaces`（知识库）

| 列 | 类型 | 说明 |
|---|---|---|
| `id` | Integer PK | 自增 |
| `name` | String(100) NOT NULL, **unique** | 库名，DB 级全局唯一 |
| `description` | String(500) | 描述 |
| `children_order` | Text | **该库顶级文章顺序** JSON 数组（子级顺序在 Post 上） |
| `revision` | Integer, default 1 | 根排序的乐观版本 |
| `created_at` / `updated_at` | DateTime(timezone=True) | `server_default=now()`，updated_at 带 `onupdate` |

`to_dict(post_count=None)`：post_count 由路由层聚合查询传入。

### 2.2 `blog_posts`（文章）

| 列 | 类型/约束 | 说明 |
|---|---|---|
| `id` | Integer PK | 自增；**id=0 保留给虚拟根**（建库时 `db.py` 播种） |
| `title` | String(200) NOT NULL | 标题 |
| `name` | String(100) NOT NULL, **index** | 英文名/URL 路径段；应用层校验 + 干净存量库的部分唯一索引 |
| `slug` | String(500), index | 完整路径（`/a/b/c`），持久化列，改名/移动时级联维护 |
| `content` / `summary` | Text | Markdown 正文 / 摘要 |
| `revision` / `links_hash` | Integer / String(64) | 编辑/子级排序版本；反链正文投影哈希 |
| `workspace_id` | FK→blog_workspaces.id, index | 所属知识库（迁移补列） |
| `parent_id` | FK→blog_posts.id ON DELETE SET NULL, index | 父文章；顶级 = 0（虚拟根） |
| `level` | Integer, default 0 | 0~2（`MAX_LEVEL = 2`，共 3 层） |
| `children_order` | Text | 本节点子文章顺序 JSON，如 `[3,1,5]` |
| `author` | String(50), default 'admin' | 固定单用户 |
| `status` | String(20), index, default 'published' | `published` / `archived` |
| `is_top` | Boolean, default False | 置顶（列表排序优先） |
| `view_count` | Integer, default 0 | 浏览计数（实时 UPDATE） |
| `last_viewed_at` | DateTime | 最近浏览时间（**仅真实浏览**刷新；迁移补列） |
| `tags` / `meta_data` | Text | JSON |
| `created_at` / `updated_at` | DateTime | 同上 |

序列化：`to_dict(include_content=True)` 全量，**列表传 `False` 剔除正文**；`to_tree_dict()` 恒不含 `content`、附空 `children` 数组与 `children_order`（解析后的数组）。

### 2.3 `blog_audit_logs`（操作日志）

`action`（create/update/delete）、`resource_type`（**post / workspace**，image 为历史预留）、`resource_id`、`detail`(JSON)、`ip_address`、`created_at`。只增不删，无清理策略。

### 2.4 树与 slug 设计

- **虚拟根**：id=0 的 Post 行，所有查询 `Post.id != ROOT_ID`（`services/tree_order.ROOT_ID`）；树接口组树时 `parent_id in (0, None)` 视为顶级。
- **层级上限**：`MAX_LEVEL = 2`（level 0/1/2 共 3 层）；创建时父文章**单次查询**复用于层级/归属校验与 children_order 追加（父 level+1 超限 → 400），移动时校验新父与整个子树组合后的最大深度，超出3层 → 400。
- **slug**：根到本节点 `name` 路径。创建时由父文章已存 slug 直推（空 slug 存量行回退 `build_full_slug` 逐级回溯兜底）；列表/详情用 `_fetch_ancestors`+`_slug_from_rows` **按需祖先链**（≤3 层 IN 小查询，页内全为顶级时零额外查询）；`build_slug_map`（全表一次查询 + 内存回溯缓存）保留为批量工具，热路径不再使用。
- **级联**：改名或移动后 `update_slug_for_subtree`——单次查询同库文章 → 收集受影响子树 → 内存算新 slug/level → 逐行写回（改名/移动会改整棵子树路径前缀，受影响行必然全变）。`/path/<slug>` 按 slug 列查询，不级联则失效。
- **排序归属**：顶级顺序写 `workspaces.children_order`（`PUT /reorder` 带 `parent_id=0` + `workspace_id`）；子级写父文章 `children_order`。读取旧 `children_order` 时过滤悬挂ID、补齐未列出的实际兄弟；新排序写入必须提交完整、无重复的当前兄弟ID集。
- **name 校验**：`validate_slug` = 英文字母开头 + 仅字母/数字/连字符 + 总长 3-100（`^[a-zA-Z][a-zA-Z0-9-]*$` + len 检查；前端 `NAME_RE = /^[a-zA-Z][a-zA-Z0-9-]{2,99}$/` 与之等价）。

### 2.5 幂等迁移（`services/migrations.py::ensure_migrations`）

由骨架 `init_db` 在存量表 RENAME 之后、create_all 之后调用：① `blog_posts` 缺 `workspace_id` → ALTER 补列 + 建索引 `ix_blog_posts_workspace_id`（sqlite/pg 同语法）；② 缺 `last_viewed_at` → 补列；③ 无任何知识库 → 建"默认知识库"，**并把虚拟根(id=0)的 children_order 拷贝为初始顶级顺序**；④ `workspace_id IS NULL` 的存量文章全部回填默认库；⑤ 补Post/Workspace的revision及links_hash；⑥ 检查旧英文名重复后决定是否建库内部分唯一索引，并补齐缺失的PostLink投影。

另有 `blog_post_links`（来源ID+目标文本的反链投影）和 `blog_mutations`（排序请求指纹/成功结果收据），由create_all建表。

启动时用知识库和文章独立的 `system_key` 唯一索引定位「Agent手册」及《语法完全指南》。缺失时创建，首次遇到已有同名库和指南时登记为系统对象，保留已有文章正文。返回对象用 `protected` 标识删除保护，后端拒绝直接删除系统库、系统文章及包含系统文章的递归删除。

---

## 3. API 契约（`routes/*.py`）

**鉴权**：posts / workspaces / export 三个 router 级挂 `Depends(require_basic)`，images 的 upload 路由级挂；**图片 GET 两入口免认证**（历史沿用，uuid 文件名为主要防线）。`require_basic` 为统一认证依赖：**会话 Cookie 优先**（`/api/auth/login` 签发 HttpOnly `doublog_session`，HMAC 签名 30 天），其次 `Authorization: Basic`（curl/API 工具/测试）。失败统一 401 信封。响应统一 `api_response` 信封 `{success, code, message, data}`。

### 3.1 文章 `routes/posts.py`（prefix `/api/posts`）

| 方法/路径 | 参数 | 响应要点 | 错误 |
|---|---|---|---|
| `GET /api/posts` | query: `page`(1)/`page_size`(20, 上限 `settings.max_page_size`=100)/`workspace_id`/`parent_id`/`status`/`keyword`（LIKE 匹配 title/summary/name/**content**；不带 workspace_id 跨库） | `items`（**无 content**，含 `slug`、`children_count`、实时 `view_count`）+ `total/page/page_size/total_pages`；排序 `is_top DESC, id ASC` | — |
| `GET /api/posts/tree` | query: `workspace_id`（缺省 = id 最小库） | 该库整树（**无 content**；节点含 `revision`、`children_order`、`children` 递归；响应头 `X-Tree-Revision` 为根版本）；顶级按库 children_order、子级按父 children_order 排序；库空返回 `[]` | 404 知识库不存在 |
| `GET /api/posts/id/{id}` | query: `no_view=1`（不计浏览、不进最近浏览；前端预取专用） | 详情（含 `content`）+ `parent`（顶级无此键）+ `children`（按 children_order 排序，`{id,title,name,slug,level}`）+ `slug`/`view_count` | 404 文章不存在 |
| `GET /api/posts/slug/{name}` | path: name（**按 name 匹配，无库过滤**） | 同详情（计浏览；不支持 no_view） | 404 |
| `GET /api/posts/path/{slug}` | path: 完整路径（兼容旧版；先按 slug 列查，miss 后逐级按 name+parent 解析） | 同详情（计浏览） | 404 |
| `POST /api/posts` | body: `title`✅、`name`✅（或从 `slug` 末段解析）、`content`/`summary`/`workspace_id`（缺省默认库）/`parent_id`（缺省/0=顶级）/`status`/`is_top`/`tags`；坏/非 dict body 按空处理 | 201 + `{id,title,name,slug,workspace_id,level,created_at}`；创建即算 slug 并追加到父（或库）children_order | 400 标题不能为空 / 知识库不存在 / 英文名不能为空 / 英文名格式无效 / 该英文名已被使用（库内）/ 父文章已达最大层级限制（最多3层）/ 父文章不属于该知识库 |
| `PUT /api/posts/id/{id}`、`PUT /api/posts/slug/{name}` | body 部分更新：`title/content/summary/status/is_top/tags/name/parent_id`；可选 `revision`（过期409，共用 `_update_post`） | 200 + `{id,title,name,slug,level,parent_id,revision,updated_at}`；改 name 级联子孙 slug；改 parent_id 从旧父（或库）order 移除、追加新父、级联子树 slug | 404；400 格式无效 / 已被使用 / 不能将自己设为父文章 / 父文章不存在 / 父文章已达最大层级限制 / 不能跨知识库移动文章 / 不能选择自己的子孙文章作为父文章 |
| `DELETE /api/posts/id/{id}?recursive=1`、`DELETE /api/posts/slug/{name}?recursive=1` | recursive 缺省 = 子文章提升为顶级（parent_id=0、level=0、追加库 order）；`=1` 递归删子孙 | 200 删除成功；同时从父（或库）children_order 移除 | 403 系统文章（含递归子树）；404 |
| `PUT /api/posts/reorder` | body: `parent_id`（0=库顶级）、`workspace_id`（顶级缺省 id 最小库，子级传入时必须与父文章所属库一致）、`children_order`（完整且不重复的兄弟id数组）、可选 `revision/mutation_id` | 200 + `{revision,children_order}`，同请求可幂等重放 | 400 归属库不匹配；404 知识库不存在 / 父节点不存在；409 兄弟集或版本冲突 |
| `GET /api/posts/audit-logs` | query: `page`/`page_size` | `items`（action/resource_type/resource_id/detail/ip_address/created_at）倒序分页 | — |
| `GET /api/posts/recent?limit=` | limit 默认 10、上限 50 | `last_viewed_at` 倒序、跨库、仅 published、**无 content**，附 `workspace_name` | — |
| `GET /api/posts/id/{id}/backlinks` | — | 同库PostLink投影 `[[...]]` 指向该文章的列表（不扫描全库正文） `{items:[{id,title,name,summary}], total}`；寻址 = `[[name]]`/`[[标题]]`/`[[x\|alias]]`，先 name 后 title 精确匹配（与前端渲染规则一致） | 404 |

### 3.2 知识库 `routes/workspaces.py`（prefix `/api/workspaces`）

| 方法/路径 | 说明 |
|---|---|
| `GET /api/workspaces` | id 升序 + 每库 `post_count`（排除虚拟根） |
| `POST /api/workspaces` | `{name}` 必填（strip 后非空）、全局唯一；`description` 可选；201 + 库对象（post_count=0）；写审计 |
| `PUT /api/workspaces/{id}` | 改名（唯一性/非空校验）/描述；可带 `revision`，过期返回 409；成功递增版本并写审计 |
| `DELETE /api/workspaces/{id}` | 系统库 → 403；有文章、思维导图或仅剩最后一个库 → 400；200 删除成功 |

### 3.3 图片 `routes/images.py`（prefix `/api/images`）

| 方法/路径 | 鉴权 | 说明 |
|---|---|---|
| `POST /api/images/upload` | ✅ | multipart 字段 `file`；**上传白名单 `.png .jpg .jpeg .gif .webp .bmp .avif`（不含 svg——动态内容回显 XSS 风险；也不含 .ico）**；≤10MB（seek 流式实测，不信任 Content-Length）；空文件 400；uuid hex 主名落盘 `settings.images_dir`；返回 `{url: '/api/images/<file>'}` 可直接写 Markdown。400：缺少文件字段 file / 不支持的图片类型 / 超大小限制 / 空文件 |
| `GET /api/images/{filepath}`、`GET /api/images/?path=&type=` | ❌ 免认证 | `_serve_image` 公共逻辑：`type` 决定基准（缺省=`data/images/`；`relative`=项目根；`absolute`=项目根围栏内的绝对路径）→ `_resolve_within_fence`（realpath 归一化，必须 `real == fence or startswith(fence + sep)`，越界 → 404）→ **下载白名单 `.png .jpg .jpeg .gif .webp .svg .ico .bmp .avif`（含 svg：允许取回历史上传/手工放置的 svg 文件）** → FileResponse + `Cache-Control: public, max-age=3600`；失败统一 404「文件不存在」 |

**下载/上传白名单差异要点**：下载宽（历史文件兼容，含 svg/ico），上传严（svg 禁入——上传的文件经 `<img>` 直接回显）；两集合独立维护，改其一别动另一个。

### 3.4 导出 `routes/export.py`（prefix `/api/export`）

`GET /api/export/markdown`（✅ 鉴权）→ `application/zip` 附件 `doublog-export-YYYYMMDD-HHMMSS.zip`。结构：每库一目录（`_safe_name` 清洗非法字符、截 80 字符）→ 无子文章 = `<name>.md`，有子文章 = 目录 + `index.md` + 子文章递归；`images/` 打包全部上传图片。要点：

- **排除虚拟根 id=0**：存量库根被归入默认知识库，不排除会"自己是自己的子节点"无限递归（另有 **depth 32 兜底**，超限 warning 跳过）
- 排序：父节点的 children_order（顶级用库的）；order 里没有的按 id 追加在后
- **图片 URL 三形式重写**为相对 zip 根 `images/`（按深度补 `../` 前缀）：① `/api/images/x.png`；② 绝对后端 URL `http://host/api/images/x.png`；③ 裸文件名 `demo.png`（仅当 images 目录确有该文件才重写）
- YAML frontmatter（title/name/created_at/updated_at/summary/is_top）；`[[双链]]` 源码原样（Obsidian 可识别）；同路径重名追加 `-2/-3`

---

## 4. 后端实现要点

- **执行模型**：端点一律 `async def` + `return await run_db(_impl)`——同步 SQLAlchemy 逻辑提交共享 SDK 线程池，任务结束（含异常）在工作线程内 rollback/remove（骨架契约，非本模块特有）。JSON body 由 `_json_body` 读取（坏/缺 body 回退空 dict，走原错误文案）；query 整数由 `_query_int` 解析（缺省/非法回退默认值）。
- **services/ 四文件**：
  - `tree_order.py`：`ROOT_ID=0` + children_order 数组的 get/set/append/remove（纯 JSON 读写，不查库）
  - `view_count.py`：`increment_view`（`UPDATE view_count+1, last_viewed_at=now` **立即 commit**，无缓存层，返回新计数）、`get_view_count`（`increment_view` 内部用）、`get_all_view_counts`（批量 IN 查询，保留 API，压测工具使用）；列表/树/详情读取方直接用行上 `view_count`（同一事务快照内与回查等值），不再单独回查
  - `audit.py`：`log_action`（不单独 commit，跟随主操作事务）；`request_ip` 在事件循环线程读 `request.client.host` 后显式传入 DB 线程（工作线程无请求代理）
  - `migrations.py`：见 2.5（列级幂等钩子）
- **模块日志**：`mod_logger('blog')`（记录级 sys_name=doublog.blog 覆盖，AGENTS 全局要求）——目前仅导出 depth 兜底 warning 一处使用
- **列表/树不含正文**：`to_dict(include_content=False)` / `to_tree_dict()`，且列表/树/recent 查询 `defer(Post.content)`——**DB 段就不搬正文**（响应体积与查询负载双省），路由层不再补 content，勿回退。
- **N+1 防护**：列表/详情 slug 用 `_fetch_ancestors`+`_slug_from_rows` 按需祖先链（≤3 层 IN 小查询）；树接口同库一次查询内存组树 + slug 缓存；详情子文章 slug 按 `本文 slug + '/' + name` 不变式直推；移动校验 `is_descendant` 一次查询建 `parent_of` 映射内存回溯。
- **删除语义**：非 recursive 时子文章提升为该库顶级（追加库 order）；recursive 递归删全部子孙；均写审计。
- **gzip**：全局 `GZipMiddleware(minimum_size=1024)`（main.py），blog 大响应（长列表/详情）自动压缩，测试断言列表 gzip、`/health` 不压。

---

## 5. 前端（`frontend/src/blog/`）

全部请求走 `blog/api.js`（引 `shared/client.js` 的 `apiFetch`，会话 Cookie 认证，401 统一跳 `/login`）。5 页 + 2 hooks：

### 5.1 HomePage（`/blog`，pages/HomePage.jsx）

- **数据**：`useWorkspaceNavigation` 共享知识库列表，首页挂载时加载 `fetchRecentPosts(8)`。文章通过 `fetchPosts({page,page_size:24,workspace_id,keyword})` 分页，服务端 total 驱动页码。左侧切库更新 `?ws=`，未匹配时回退第一个库。
- **知识库导航**：首页、新建、详情与编辑页的左侧栏目显示库名、文章数和当前库。长库名单行省略，完整名称可悬停查看。「新建知识库」打开名称表单，提交成功后自动切到新库，「新建文章」将当前库带入编辑器。发布或删除文章后刷新侧栏计数。
- **搜索**：300ms 防抖通过 `fetchPosts` 的keyword参数搜索（**服务端全文、跨库**，命中显示所属库徽章）；`Ctrl/Cmd+K` 聚焦。非搜索态显示最近浏览横条（hover 预取）。
- 卡片 hover/focus `prefetchPost`；骨架屏 stagger、空态引导新建。
- 公共侧栏提供知识库、资产库、日记和书签入口。旧 `/admin` 地址重定向到 `/blog`。数据库与日志设置从 `/config` 操作。

### 5.2 PostDetail（`/post/:id`，pages/PostDetail.jsx，最重页面）

- **三栏**：左侧文章目录、中间正文、右侧正文目录。文章目录靠近模块侧栏，采用紧凑行距，用连接线表示层级，高亮当前文章。标题筛选保留祖先路径，筛选时暂停拖拽，清空后恢复原展开状态。支持全部展开/折叠、右键建子文章/同级文章/删除，拖拽排序携带版本与幂等 ID，失败时重拉。左右栏宽和文章目录的展开状态记在 localStorage。已知所属库时正文和目录并行加载。目录按库共享 60 秒内存缓存，写入后刷新相应缓存。
- **SWR**：挂载先 `takeCachedPost` 命中即渲染，后台重拉覆盖并 `setCachedPost`；同路由切文章只重建内容区（`key={post.id}`），外壳不动、`articleRef.scrollTo(0)` 复位。
- **渲染**：首页提前请求当前库的目录。详情页将 `PostMarkdown` 与 Markdown、KaTeX、语法高亮依赖独立加载，左侧目录可先显示。正文缓存最多 16 个解析结果，从 h1-h6 提取页内目录，使用同库文章树解析双链。`MermaidRunner` 检测到图表时延迟 100ms 渲染。HTML 引用保持稳定，避免无关更新重建图表。
- **lightbox**（自研）：事件委托捕获 `.prose-content img` 点击；`+/-/=` 缩放、滚轮缩放、Esc 关闭。
- **反链区**：文末 `fetchBacklinks`，hover 预取；**子文章卡**列表（含 children 时）。
- **单篇导出**（纯前端）：frontmatter + 图片 URL 绝对化（`/api/images/x` → `API_BASE + path`）→ Blob 下载 `<name>.md`。
- 删除走确认弹窗 → `DELETE ?recursive=1` → 失效缓存、重拉树、当前文被删则回首页。

### 5.3 CreatePost / EditPost（`/create`、`/post/:id/edit`）

- **表单**：标题/slug（`NAME_RE` 前端校验）/所属知识库下拉（`?ws=` 预选，切库清空父文章）/父文章（同库树扁平化下拉，`└ ` 缩进）/状态/摘要；EditPost 的 slug/父文章/状态为只读展示（编辑入口不改 name 与挂载）。
- **编辑器**（两页同构）：共享CodeMirror6及textarea兼容桥；工具栏 9 个语法按钮（insertAtCursor 包选区）+ 图片/表格/mermaid/代码块模板；分栏 `h-[70vh]` 双栏内部滚动；实时预览（同渲染管线 + 双链解析 + mermaid）。
- **提交流程**：Create `POST /api/posts` → 跳 `/post/:id`；Edit `PUT /api/posts/id/:id`（title/content/summary/revision）→ `invalidatePost` → 跳回详情。
- EditPost 先拉详情再按库拉树；loading/loadError 两个独立整页分支。

### 5.4 editor hooks（共用）

- `useEditorShortcuts`：`Ctrl/Cmd+S` 保存、`Ctrl/Cmd+B` 加粗、`Ctrl/Cmd+I` 斜体、`Ctrl/Cmd+K` 链接、正文内 `Tab` 两格缩进；B/I/K 仅在正文区/页面空白处生效。
- `useEditorEnhancements`：图片**粘贴/拖拽/按钮**三通道上传（`uploadImage` → 光标处插 `![alt](url)`，uploading 计数显示"图片上传中…"）；**预览同步滚动**（编辑区滚 → 预览按比例跟随；用户滚预览暂停 400ms）；块模板 `BLOCK_TEMPLATES`（表格/mermaid/代码块）。EditPost 传 `active: !loading`（编辑器在 loading 放行后才渲染，挂监听需双信号）。

---

## 6. 测试（知识库原核心57例；子域和新增专项另列，均自包含临时SQLite）

| 文件 | 数量 | 覆盖点 |
|---|---|---|
| `test_posts.py` | 31 | 创建（201/401/缺 name/非法格式/库内重名/3 层上限）；列表与树**不含 content**（含 5000 字正文条目断言）+ 树嵌套 slug；分页 total/total_pages；keyword 命中正文 + 跨库/带库过滤；详情（id 含正文/slug/children 排序 slug/path 按路径与 404）；浏览计数实时自增（1→2→3，列表读到同值）+ `no_view=1` 不计；改名/移动 **slug 级联**（子孙路径更新、level 更新）；自父/子孙父 400；内容更新；删除（默认提升子级为顶级/recursive 级联 404）；图片围栏（正常 200/白名单外 404/绝对越界+URL 编码穿越+相对穿越三类 404）；gzip（大列表 Content-Encoding=gzip/`/health` 不压）；拖拽 reorder 生效 |
| `test_workspaces.py` | 15 | 默认库自动创建（名/计数）+ 树缺省库；CRUD/重命名/重名 400/空名 400；删空库 200/非空 400（含篇数文案）/末库 400/未认证 401；库间隔离（树/列表/post_count 三视角）；同名文章跨库可建、同库拒；跨库父子 400/跨库移动 400；顶级排序写库（reorder parent_id=0；当前写接口的完整兄弟集约束另由优化专项覆盖） |
| `test_kb_features.py` | 11 | 上传（1px PNG 成功且 URL 可取回/svg 400/未认证 401/空文件 400）；recent（浏览顺序倒序 + no_view 不进列表/limit）；backlinks（name 与 title 双寻址 + alias/同库隔离跨库不互链/404）；导出 zip（结构 index.md+子文件+独立文章+images/、frontmatter、`../images/` 深度重写、双链原样、图片字节一致）；导出未认证 401 |

---

## 7. 已知边界

1. **AuditLog 只增不删**，无清理策略，长期膨胀。
2. `/api/posts/slug/{name}` 与 `/path/{slug}` **无库过滤**：跨库同名文章时命中 id 最小的那条（前端一律 `/id` 寻址，API直用需注意）。
3. `keyword` 搜索走 `content LIKE`，数据量大时为O(N)扫描；分页解决响应与渲染规模，不等于全文索引。
4. 上传只校验扩展名与大小，不嗅探文件内容是否真为图片；下载白名单含历史svg，上传不接受svg。
5. 图片GET免认证，公开URL可被知道文件名者获取。
6. Markdown导出depth32兜底：旧数据成环时跳过该子树并写WARNING。
7. 旧库若已有同库英文名重复，会报告并暂缓建唯一索引，不自动合并用户数据；应用校验和库写锁仍生效。

## 公共 UI 外壳（2026-10-13）

前端由 `shared/ModuleShell.jsx` 提供统一侧栏（默认 220px，可拖动/键盘调整 180–420px，可折叠为 56px 图标窄轨；见 docs/modules/frontend.md）、多级菜单与内容画布；导航状态经 `useModuleNavigation` 注册。前端仅适配桌面浏览器，无移动端布局。页面内部的业务工具栏、表格、编辑器与弹层仍由模块管理。布局与性能契约见 `frontend.md` 的页面布局约定。

文章编辑器为固定高度双栏（仅桌面布局）；Markdown 预览使用 useDeferredValue，正文输入与预览重计算分离。文章内「首页」与取消新建指向 /blog。

多级菜单为**分区作用域**：带路由（to）的顶层 tab（知识库/资产库/日记/书签）其 children 仅在该分区激活时展示并参与 activeKey 匹配——三个 tab 的同名子项（统计/回收站）不会互相误亮，未激活分区的子项不可点（进入分区走父项导航）。

---

## 资产库子域（`app/blog/assets/`，2026-10-17 自独立模块迁入）

资产库（Prompt 与 Skill）原为独立模块 `app/assets/` + `src/assets/`，现并入 blog 能力包：
**后端** `app/blog/assets/` 子包（路由前缀 `/api/assets` 不变，router 由 blog `__init__` 挂载，
`ensure_migrations` 由 blog 链式调用）；**前端** `src/blog/assets/`（知识库模块侧栏第四项「资产库」，
children 为 Prompt/Skill 两项——「浏览」按资产类型拆分、列表按 kind 隔离；回收站与统计视图及能力已移除，
删除为直接彻底删除〔带确认〕）；
sys_name 并入 `doublog.blog`；表名保留 `assets_` 前缀（免数据迁移）；
门户独立卡片已移除，入口在知识库模块内；门户现共 15 张卡片。

### 功能概述

- **双类型资产**：`kind=prompt`/`skill` 统一 CRUD；标题无唯一约束（复制/导入可重名，撞名复制自动加「（副本）」）
- **组织维度**：分类（emoji + hex 颜色 + 适用类型，删除前校验关联）；标签（≤20 个/条目，禁引号与反斜杠——JSON 列 LIKE 匹配的转义边界）；收藏；归档
- **变量体系**：正文 `{{name}}` 声明变量，**服务端保存时提取去重**（别信任前端）；详情抽屉「变量填充台」+ 填充值 localStorage 记忆（`doublog_assets_fill_<id>`）
- **版本管理**：title/summary/content 变更即快照（元数据变更不产生版本；当前版本在链）；共享Worker/jsdiff与虚拟行对比（完整结果可复制；超计算预算明确提示，可取消）；恢复 = 产生新版本
- **使用统计**：copy/fill/export 计数、30 天趋势、TOP5、最近使用
- **回收站**：软删 → 恢复/彻底删除（级联版本与日志）；回收站内禁编辑/使用/恢复版本
- **批量操作**：favorite/unfavorite/archive/unarchive/trash/restore/hard_delete/move（≤500 条）
- **导入导出**：JSON 附件（可选含版本）/单条 md·json；create/upsert（按「kind+标题」匹配）；dry_run 预检；单次 ≤500 条
- **Skill 包**（`skills.py`）：`POST /skills/import` 单文件（宽松）/zip（严格：恰好一个 SKILL.md + frontmatter 校验）；描述自动提取先输出；文件存 `assets_files`（文本 ≤512KB 带内容），原包存 `items.archive`；zip-slip/体积防护；详情「文件」tab 可展开树 + 宽幅查看弹窗（Esc 捕获阶段隔离）

### 数据模型（`app/blog/assets/models.py`，五表 `assets_` 前缀）

| 表 | 关键列 | 说明 |
|---|---|---|
| `assets_categories` | name(unique) / icon / color / kind / sort_order | 分类 |
| `assets_items` | kind / title / summary / content / category_id / tags(JSON) / variables(JSON) / favorite / status / usage_count / version / archive / archive_name | 条目；status: active/archived/trash |
| `assets_versions` | item_id(级联) / version / title / summary / content / note | 版本快照 |
| `assets_usage_logs` | item_id(级联) / action / created_at | 使用日志 |
| `assets_files` | item_id(级联) / path / size / is_text / content | Skill 包文件 |

要点：`variables` 由服务端 create/update/restore/import 时重算；状态机 active⇄archived→trash；
JSON 列过滤走 `cast(String).like('%"tag"%')`；`ensure_migrations` 为存量库幂等补 archive 两列。

### API 契约

前缀 `/api/assets`（认证/信封/排序键/搜索转义与错误码详见 `api.md` 第 21 节）：
分类 CRUD、资产 CRUD+restore/duplicate/use/bulk、版本列表/详情/恢复、`/tags` `/stats` 聚合、
`/export` `/import` 传输、`/skills/import` 上传。

### 前端（`frontend/src/blog/assets/`）

- `AssetsPage.jsx`：知识库模块侧栏「资产库」项（children：Prompt/Skill 两项，「浏览」按 kind 拆为
  Prompt/Skill 两视图，经 `useModuleNavigation` 仅注册 activeKey/onSelect，不覆盖模块静态菜单）
  + 页内左过滤栏（全部/★收藏 + 分类树 + 标签 chips）+ 卡片网格 + 分页；Ctrl+K 聚焦搜索；
  「上传 Skill」仅 Skill 视图展示，新建资产按当前视图预填 kind；回收站/统计视图已移除，
  删除（卡片/详情/批量）均为直接彻底删除（window.confirm 确认）
- `ItemDetail.jsx` 右滑抽屉（预览/变量填充/版本 diff 三 tab）、`ItemEditor.jsx`（实时变量检测、Ctrl+S）、
  `CategoryManager.jsx` / `ImportPanel.jsx`、`kit.jsx`（copyText/Toast/KIND_META等兼容小件）；版本对比使用共享DiffViewer

### 测试（`tests/blog/assets/test_assets.py`，36 例）

认证 / 分类 CRUD·唯一性·删除保护 / 创建校验 / 列表过滤 / 排序分页 / 版本策略 / 软删恢复 /
复制 / use 三动作 / 批量 / 版本恢复 / 标签聚合 / 统计 / 导出 / 导入（upsert·dry_run·往返）/ Skill 包。

### 边界与已知限制

- 标题不唯一：upsert 按「kind+标题」取第一条（有意设计）
- 标签含引号/反斜杠 400 兜底（前端不硬拦截）
- 使用趋势 UTC 日期分桶；导入的历史版本重排为连续链；单条导出 md frontmatter 为 JSON 格式
- Skill 包二进制文件仅元数据入库（本体在 archive 原包）

---

## 日记子域（`app/blog/diary/`，2026-10-17 自独立模块迁入）

日记（Memos × Day One 超集）原为独立模块 `app/diary/` + `src/diary/`，现并入 blog 能力包：
**后端** `app/blog/diary/` 子包（路由前缀 `/api/diary` 不变，router 由 blog `__init__` 挂载，
`ensure_migrations` 由 blog 链式调用）；**前端** `src/blog/diary/`（知识库模块侧栏「日记」项，
五视图为其 children，日记本为**页内左列内侧栏**（timeline 视图，同 confcenter namespace 模式））；sys_name 并入 `doublog.blog`；
表名保留 `diary_` 前缀（免数据迁移）；门户独立卡片已移除，入口在知识库模块内；公开分享页
`/diary/s/:token` 免登录行为不变。

### 功能概述

单用户私人日记，"随记（note）+ 每日总结（summary）"两种条目共存：

| 能力 | 说明 |
|---|---|
| 随记分本 | 随记必须归属一个日记本（DiaryJournal，预置 日常🏡/工作💼/感悟🌱，可自建/改名/排序）；每日总结不属于任何本（journal_id=NULL） |
| 每日总结 upsert | `POST /api/diary/summary` 每天一篇：当天已有未删除总结则整包更新，否则新建（返回 `created` 标志）；时间线里总结排在当天随记之前 |
| 置顶 / 归档 | `PUT ?action=pin/unpin/archive/unarchive`；置顶条目排时间线最前；归档从时间线移入归档视图（archive 同时取消置顶） |
| 回收站软删 | DELETE = 软删除（deleted_at 置位、取消置顶）；`?hard=1` 彻底删除（仅回收站内允许，且先清分享字段）；`?action=restore` 恢复 |
| 分享 token | 单篇免登录只读链接（token_urlsafe(24) + 有效期 1h~1 年）；过期/撤销/进回收站一律 404，不泄露存在性 |
| 快速录入 | `POST /api/diary/quick` 一句话打卡（外部脚本/快捷指令），服务端取当天日期，journal_id 必填 |
| 热力图 / 日历 | 年度每天篇数+心情色阶（含归档）；月历每天篇数+当天最好心情（不含归档） |
| 那年今日 | 往年同月同日条目（至多 20 条）；不足 3 条时从最近 300 条旧记忆中按日期确定性挑 1 条 |
| 趋势 / 年度回顾 | 近 N 月（1-36）每月篇数/字数/心情均值（缺月补零）；年度篇数/字数/心情分布/最长连续/最活跃月 |
| 统计 | 总篇数/总字数/当前连续/最长连续/本月篇数/本数（口径均排除回收站与归档） |
| 导出 | 全量 Markdown zip（按 `本子/日期-ID.md` 组织，frontmatter 含日期/心情/标签/天气/位置） |
| 模板 / 引导问题 | 内置 5 个模板（晨间/晚间/周回顾/感恩/自由书写）；21 条引导问题按日期确定性轮换（无状态） |
| 天气 / 位置 | 前端 Open-Meteo 天气采集，根据浏览器定位或用户选定的城市获取，后端只存白名单字段（数字保留 5 位小数、字符串 ≤80 字符） |

### 数据模型（`app/blog/diary/models.py`）

`diary_journals`：id / name(String50 UNIQUE，重名 409) / emoji / sort（预置 日常0/工作1/感悟2）/ created_at。
`diary_diaries`（随记与总结同表）：content(Text ≤20 万) / **entry_date(String10 index，日记日期 `YYYY-MM-DD` 字符串，同一天可多篇)** /
mood(great~bad) / tags(遗留列，API 不写入不检索，仅导出读旧数据) / word_count(**保存时服务端计算**) /
journal_id(FK，随记必填、总结恒 NULL) / kind(note/summary，每天一篇由 upsert 保证) / pinned / archived_at / deleted_at(软删) /
weather / location(JSON 白名单) / share_token(UNIQUE) / share_expires(naive UTC) / revision / created_at / updated_at。
另有 `diary_mutations` 幂等收据和 `diary_write_locks` 稳定写锚点，后者在全部日记本删空后仍有效。

**日期一律 `YYYY-MM-DD` 字符串**：SQLite 与 PG 对 DATE/DATETIME 返回与时区处理不一致，字符串形式让两后端
JSON 输出与比较语义完全一致（字典序即时间序，月/年过滤 `LIKE 'YYYY-MM%'` 前缀匹配）。

### API 契约（`app/blog/diary/routes.py`，正本见 api.md 第 9 节）

统一信封；错误抛 lizysdk ParamError(400)/NotFoundError(404)/ConflictError(409)；鉴权=路由器级
`Depends(require_basic)`，仅公开分享在独立 public_router：

- **条目**：GET entries（`?view=timeline|archive|trash|pinned`、`?date=`/`?start=&end=`、`?search=` 仅正文 LIKE、
  `?mood=`、`?journal_id=`、limit默认50/最大500及offset；默认带完整正文，`include_content=0`仅返回600字投影供列表；编辑前GET entries/{id}取全文。返回total/limit/offset/has_more。排序=置顶→日期倒序→
  当天总结在随记前→id 倒序）；POST entries（entry_date/content 必填，kind=note 时 journal_id 必填；
  **传 kind=summary 得 400**——总结只能走 summary upsert）；PUT `?action=pin|unpin|archive|unarchive|restore`
  或 body 部分更新（kind 不可改）；DELETE 软删 / `?hard=1` 彻底删除（必须先软删，硬删前清分享字段）；
  POST quick（一句话打卡，entry_date 取服务端当天）；POST summary（每天一篇 upsert，返回 created 与当天随记列表）
- **日记本**：GET journals（带 entry_count 未删除计数含归档）；POST（重名 409）；PUT；DELETE（仍有条目，包括回收站，409；与条目写入共用稳定写锚点）
- **日历/热力图/回忆**：GET dates?year=&month=（排除归档与回收站，mood 取当天最好）；GET heatmap?year=
  （**含归档**、排除回收站，返回 max 供色阶归一）；GET onthisday（往年今日 ≤20 条 + 不足 3 条补 1 条确定性随机）
- **统计/趋势/年度**：GET stats（排除归档+回收站，streak 口径同）；GET trends?months=1-36（缺月补零）；
  GET yearend?year=（含归档；无 top_tags——标签已废弃）
- **分享**：POST entries/{id}/share（expires_hours 1-8760 缺省 72；重复创建=轮换 token）；DELETE .../share（撤销）；
  GET share/{token}（**免登录**；找不到/回收站/过期同一 404 文案）
- **导出/模板/引导**：GET export（全量 Markdown zip 直下，不走信封；含归档不含回收站）；GET templates（5 模板）；
  GET prompt?date=（21 条按日期确定性轮换）

### 后端要点

- **字数后端计算**（`_count_words`）：CJK 逐字 + 西文按词；create/update/quick/summary 保存时重算，不信任前端
- **ensure_migrations**（由 blog 链式调用）：幂等四件事——缺列补列（journal_id/kind/pinned/archived_at/deleted_at/
  weather/location/share_token/share_expires/revision）；确保预置三本存在；存量无本随记归入「日常」；缺索引补建
- 路由内不 try/except，直接 raise lizysdk 错误由全局处理器转信封；DB 操作包 `run_db`
- `_json_body` 坏 JSON 一律 `{}`；`_clean_meta` weather/location 白名单清洗（数值 round5、字符串 ≤80）
- 与文章体系零耦合：不经过 posts/workspaces，任何 diary 接口都不写 blog 文章表

### 前端（`frontend/src/blog/diary/`，路由 `/diary`）

- `DiaryPage.jsx`：知识库模块侧栏「日记」项（children：时间线/日历/热力图/统计/回收站，经
  `useModuleNavigation` 仅注册 activeKey/onSelect 不覆盖 blog 静态菜单）+ **页内左列「日记本」内侧栏**
  （卡片式 sticky，全部随记/各本含计数 + 行内新建 + 导出全部；仅 timeline 视图显示）+ 主区。
  时间线 = 搜索/心情过滤行 → 那年今日横幅 → 快捷录入盒 →
  按日期分组（粘性日期头 + 总结卡在前、随记卡缩进挂线在后）；回收站 = 恢复/彻底删除
- `components/`：QuickCapture（Memos 式录入盒：本子必选/心情/天气/模板/引导问题/Ctrl+Enter）、
  EntryCard、SummaryCard、Editor（CodeMirror右滑抽屉，1.2s停输入串行自动保存，失败保留输入，完成需等待成功，可恢复/下载本地草稿）、CalendarView（月历跳时间线）、
  HeatmapView（GitHub 式热力图）、StatsView（指标卡+纯 SVG 柱状/折线+年度回顾）、ShareDialog、kit.jsx
- `PublicShare.jsx`（`/diary/s/:token`）：免登录只读页，裸 fetch 直连不走 apiFetch
- `api.js` 全走 apiFetch；例外 `diaryPublicShare`（裸 fetch）与 `diaryExportZip`（blob 下载）
- `api-entry.js` 和 `WeatherButton.jsx`：点天气按钮开始获取，浏览器定位不可用时可以选择城市。城市名称用于 Open-Meteo 搜索，坐标用于天气查询。

### 测试（`backend/tests/blog/diary/test_diary.py`，27 例）

预置本 / 随记必选本 / 总结 upsert 与排序 / CRUD 校验 / 置顶归档回收站 / 快速录入 / 过滤搜索 /
日历热力图那年今日 / 统计趋势年度（断言无 top_tags）/ 分享生命周期（过期与坏 token 同文案）/
本子管理 409 / 元数据白名单 / 导出 zip / 模板引导 / 鉴权 401。

### 已知边界

1. 单次最多500条，时间线/回收站有继续加载；search仍只搜正文（无 ?tag=）。
2. trash 视图忽略 journal_id/mood 过滤；hard=1 必须先软删（硬删连带撤销分享）
3. quick 的 entry_date 取服务端本地日期（与浏览器时区可能差一天）
4. PUT 部分更新无 kind 联动校验（可给总结设本/随记清本，接口层未拦，前端不会这么发）
5. 导出不含回收站；总结与无本条目落 `默认/` 目录；分享过期比较用 naive UTC
6. word_count 按 Markdown 源文本计；日历排除归档、热力图含归档（口径刻意不同）

## 书签子域（`app/blog/bookmarks/`，2026-10-17 自独立模块迁入）

书签与稍后阅读原为独立模块 `app/bookmarks/` + `src/bookmarks/`，现并入 blog 能力包：
**后端** `app/blog/bookmarks/` 子包（路由前缀 `/api/bookmarks` 不变，router 由 blog `__init__` 挂载；
新表由 create_all 建，存量表由 blog 转发 ensure_migrations 补联合索引）；**前端** `src/blog/bookmarks/`（知识库模块侧栏
「书签 · 稍后阅读」项，五子视图为其 children）；sys_name 并入 `doublog.blog`（fetcher 的
`mod_logger('blog')`）；表名保留 `bookmarks_` 前缀；门户独立卡片已移除。

### 模块契约（`app/blog/bookmarks/__init__.py`）

导出 `router`（~23 端点）和 `ensure_migrations(engine)`；无 start_background（死链检测是手动触发的批量任务）；
无跨模块依赖；网络抓取（元信息/快照/死链）在 `fetcher.py` 纯函数不落库；导入导出（Netscape HTML + JSON）
在 `transfer.py`。

### 数据模型（4 表 `bookmarks_` 前缀）

- `bookmarks_categories`：交互创建/移动分类树≤3层；浏览器文件导入允许≤32层，sort_order 浮点中点插入；删除时子孙与条目上提一级
- `bookmarks_items`：`normalized_url` 查重统一口径（host 小写/去默认端口与 fragment/剥 utm_*；裸域名补 https）；
  status ∈ unread/reading/read/archived（read_at 随状态机）；starred 独立维度；link_status ∈ unknown/ok/dead/error
  （死链检测）；snapshot_md/words/at（离线快照大字段，**列表查询必须 defer**）；软删 deleted_at → 回收站。
  `ix_bmitem_deleted_created_id(deleted_at,created_at,id)` 配合软删过滤与默认创建时间/ID倒序；保留既有单列等索引
- `bookmarks_tags` + `bookmarks_item_tags`：标签 M2M（同 practice 模式，name 唯一色板轮询）

### API 要点（正本见 api.md 第 22 节）

分类树（含累计计数）/条目 CRUD/标签 CRUD/多维筛选（q、status、category_id 含子孙、tag_ids、starred、
link_status、trash、6 排序、分页）；状态机 →read 记 read_at、离开清空；batch 七动作；
**URL 查重**（创建/改链/还原按 normalized_url 校验，回收站旧档不阻塞）；**元信息抓取** GET /meta?url=
（不落库表单填充）；**离线快照** POST /items/{id}/snapshot（启发式正文抽取→Markdown，词数 <20 视为失败 502）；
**死链检测** POST /check（显式 ids ≤50 或全库最久未检前 50；HEAD 优先受限回退 GET；并发走 get_pool('bookmarks', 8)）；
**阅读队列** GET /items/queue/next；**导入导出**（Netscape HTML 属性往返 + JSON 全量备份含快照）。

### 前端（`frontend/src/blog/bookmarks/`，路由 `/bookmarks`）

`BookmarksPage` 壳 → `BookmarksView` 五子视图（收藏夹/稍后阅读/统计/工具/回收站）注册到 blog 模块侧栏
（children 即五视图；**待读徽标经 useModuleNavigation 的 badges 合并到「稍后阅读」子项**）；详情与收录/编辑为
覆盖层（state 切换，同 practice 先例）；通用kit/charts直接复用 `src/shared/ui/`；颜色调整仍使用Todo兼容工具；快照正文经 shared/md.js 渲染。

### 测试（`backend/tests/blog/bookmarks/test_bookmarks.py`，50 例）

URL 规范化/正文抽取单元参数化；网络端点 meta/snapshot/check 全 monkeypatch 不连外网；
Netscape/JSON 导入导出往返含快照/分类/标签/已读状态还原。


## 2026-10-21 全站优化契约

### 知识库

- 首页直接消费 `GET /api/posts?page=&page_size=&workspace_id=&keyword=`，每页24条，翻页以服务端 total 为准，不再依赖一次下载2000条。跨库搜索仍不受当前库限制。页码最小为1；同时间戳列表有ID次序。
- 文章分页计数使用移除ORDER BY的COUNT(id)，不把Markdown正文与排序带进COUNT子查询；列表顺序、正文关键词过滤与分页总数保持一致。
- 文章列表也不载入未消费的children_order与links_hash，revision及完整列表DTO保留；祖先路径与子级计数不变，根/子/孙独立筛选测试页分别仍为3/4/5条文章SQL，不触发这两列的惰性回查。大体积有效顺序JSON与64字符哈希的回归见tests/blog/test_post_list_projection.py。
- Post/Workspace 增加 `revision`；文章 PUT 可携带 revision，SQL比较并交换失败返回409。存量调用省略revision仍兼容，但无法表达旧编辑版本。树 `GET /api/posts/tree` 在 `X-Tree-Revision` 响应头返回根排序版本；树节点含文章revision。
- `PUT /api/posts/reorder` 支持 `revision,mutation_id`，必须提交该父节点下完整、不重复的当前兄弟ID；返回 `{revision,children_order}`。相同mutation_id及相同负载返回原成功结果，负载变化或过期版本409。前端一笔排序确认后再开放下一笔，失败回读服务器树。
- 改父节点会先检查整个子树深度（最多3层）和环，之后同事务更新slug/level。删除父节点并提升子节点时也修复所有后代路径和层级。
- `blog_post_links` 保存来源与wiki目标文本，content哈希跳过无内容变更的重建；启动仅补未索引旧文章。反链查询不读取全库正文。解析顺序与前端一致：同库英文名优先、其次标题；重复标题以最小ID稳定解析。空白/别名显示文本不影响目标。
- 库内英文名部分唯一索引只在旧数据无冲突时创建；发现旧重复会报告，不自动合并或删除用户数据。应用层检查和库写锁仍有效。
- 文章编辑/新建接共享CodeMirror6编辑器，保留工具栏、选区、快捷键、粘贴/拖入图片和双栏滚动同步。文章预取缓存按账号及database_identity分区。

### 资产库

- 列表SQL排除content/archive，分类join + 当前页版本/文件聚合计数；查询次数不随当前页条目数线性增长。统计也不读取大正文/压缩包。
- `GET /api/assets/items/{id}/versions?page=1&page_size=20` 返回 `{items,total,page,page_size}`；每项仍为 `{id,item_id,version,title,note,created_at}`，不含正文、摘要或文件。不带page保留原数组契约。page最小为1，page_size默认20、限制1–100，按version/id倒序。详细版本仍由原 `GET /api/assets/versions/{id}` 读取。分页总数以独立COUNT scalar subquery附在资产ID存在性查询上，再读取版本页；非空、零版本及越界空页均两条SQL。不带page也为两条SQL且不额外COUNT，不存在仍404且只执行存在性查询。完整历史DTO及文件策略不变；test_history_projection.py覆盖这些查询数和字段语义。
- 版本对比使用共享Worker/jsdiff与虚拟行，无旧400行截断；600行完整结果/末行/复制补丁已验，4000+4000完全不同的行触及计算预算时明确提示且支持取消。正文编辑复用CodeMirror。
- JSON备份逐50条读取、写入4MiB阈值的SpooledTemporaryFile，随后64KiB分块输出；网络发送阶段不持有DB Session，断开时关闭临时文件。完整备份仍包含正文、历史（请求开启时）、文件和原archive。

### 日记

- `GET /api/diary/entries` 默认50、最大500，offset分页，返回 `items,total,limit,offset,has_more`；`include_content=0` 只投影前600字符并标记 `is_excerpt`，编辑前通过新增 `GET /api/diary/entries/{id}` 取全量正文。时间线/回收站均支持继续加载，不再500条截断。
- Diary新增revision；创建、更新、总结upsert支持mutation_id持久幂等收据，更新支持SQL CAS。重放同请求返回原结果；同ID不同负载409。前端保存串行、在途编辑排队，结果不确定仅重放原ID，409保留本地输入。
- 自动保存/完成/快捷键共用保存协调器。保存失败不关闭编辑器；账号+DB+资源隔离的localStorage草稿由用户显式恢复，可下载或丢弃。配额失败单独提示且提供下载，不能阻断服务器保存。草稿包含尚未确认请求，恢复后先确认原请求再继续最新输入；过期草稿不直接覆盖服务器内容。
- 删除日记本检查包含回收站在内的全部引用，冲突409；创建、更新、快捷录入、总结upsert及删本共用diary_write_locks稳定锚点，在检查引用前获取写锁，避免SQLite孤儿/PG外键失败，也保护无mutation_id客户端的首次总结并发（所有日记本删空后仍有效）。前端新建条目的日期来自浏览器本地日期，旧quick接口仍取服务端当天；服务端保存YYYY-MM-DD业务日期。

### 书签

- 新库模型声明联合索引 `ix_bmitem_deleted_created_id(deleted_at,created_at,id)`；存量表由 blog 链式调用书签迁移，在 `engine.begin()` 中执行 SQLAlchemy `CreateIndex(if_not_exists=True)`，不改正文、DTO、过滤、分页或既有索引。`test_bookmark_index.py` 覆盖旧表重复迁移、重启、SQLite并发初始化、排序并列、软删过滤及完整DTO/大正文一致性；真实 PostgreSQL 跨模块专项验证列顺序与重复迁移，不据此宣称 PostgreSQL 吞吐收益。
- 上传每次64KiB读取，文件16MiB，最多10000条/2000分类/32层，单快照20万字符、总快照8MiB；超限在写事务前明确拒绝。
- `POST /api/bookmarks/import?dry_run=true` 返回 `{imported,skipped,invalid,...}` 预检，无条目/分类/标签写入；不带参数保留原实际导入。JSON形状、分类引用/环、快照及文本类型在写前校验，非法请求不部分落库。
- metadata/snapshot/check走SDK有限池；请求/重定向/流读取共享每条20秒预算，最多5次重定向，超大响应明确失败，不悄悄截断文章。批量检测仍50条，前端180秒请求预算覆盖8并发的最坏等待。
- 正文适配器为BeautifulSoup语义article/main选择+markdownify1.2.3（MIT），保留CJK/英文、嵌套列表、表格、代码围栏、实体及相对链接；拒绝脚本/事件属性/危险URL。旧正则适配器保留 `adapter='legacy'` 供对照。网络抓取与转换解耦，固定合成语料不访问外网。

### 验证材料

新增专项位于 `tests/blog/test_blog_optimization.py`、`tests/blog/bookmarks/test_bookmark_optimization.py`；覆盖子树/CAS、排序重放、反链投影、505篇日记、资产查询上界/大字段排除、导入预算与固定HTML语料。全模块最终测试和统一A/B结果以 `docs/optimization-execution.md` 的冻结版本报告为准，初步测试不替代最终全量回归。
