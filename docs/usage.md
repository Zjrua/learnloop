# 日常学习工作流与内容策展指南

安装与快速开始见 [README](../README.md)，全部命令参数与环境变量见 [cli-reference.md](./cli-reference.md)。本文聚焦日常学习节奏：如何推进五线原子库、利用碎片时间多模态作答、把外部文章或文档策展入库，以及常见预期行为与排障。

---

## 1. 每日深度学习闭环

日常在电脑前按这条路径推进：

```text
status（看要管的事）→ plan（定今日两线）→ study <slug>（陪学 + /hint + /check）→ review（到期复检）→ settle（沉淀讲义）
```

随时可以用 `learnloop history <slug>` 回看单个原子的完整证据链与 SM-2 复习排期。

- **原子库即学习线**：`atoms/` 覆盖五条学习线——`ml`（D2L 主路径）、`agent`、`eval`、`llm-arch`（原子线 tag 为 `arch`）、`quant`，外加 `leetcode`（`lc*` 算法题与基础概念原子）。
- **四线节奏规则**：编码在 `learnloop plan` 中，纯本地确定性计算：
  - **每天最多 2 条线**，优先延续昨日或今日已有新证据的活跃线（同线连续推进，学完当前段再换）；
  - 无近期活跃线或不足 2 条时，按 **`ml > agent > eval > arch`** 顺序补足（`ml` 铺够之前 `arch` 只小步跟进）；
  - 当天未排入的线不补课、不追赶，`plan` 末尾会生成一行可直接粘贴进 `Interview_prep/docs/progress.md` 四线记录表的表格行（未排入的线记 `—`）；
  - 若 `InterestDoc` 中存在未消解的盲区信号或高权重标签，`plan` 与 `next --minutes` 会优先把对应原子排在前面。
- **`status` 只列要人管的事**：默认分为「需要我做什么」（今日计划线、到期复习、判分故障留下的未判定项）与「健康概览」（总计数，仅在出现连续 2 次未通过或 `learning` 停滞超过 14 天时展开告警，并附高频薄弱标签与盲区）；`learnloop status --all` 追加全部原子拓扑清单。
- **`study <slug>` 中的 `/hint` 与 `/check`**：
  - `/hint` 是中性求助：导师只给方向或一个引导问题，不透露完整答案，**不记任何掌握证据**；卡住时先要提示，想清楚后再检验；
  - `/check` 直接在当前会话末尾进入该原子的检验；掌握状态存在 `~/.learnloop/learnloop.sqlite`（rewindable 证据链），晋升为 `done` 后自动沉淀为 `content/` 下的精简复习讲义，也可随时运行 `learnloop settle [slug]` 手动重生成。
- **历史进度导入**：把可考据完成日期的历史记录写入 `imports.yaml`（每项含 `slug`、`at` 与可选 `note`），运行 `learnloop import-done` 批量写成 `done` 证据。遗忘曲线从真实完成日 `at` 起算；已有证据的原子会自动跳过，重复执行幂等安全。

---

## 2. 碎片时间与多模态作答

没有整块时间坐在电脑前时，用碎片检验维持记忆与推进：

- **挑几分钟能答完的题**：运行 `learnloop next --minutes 5`（或任意正数分钟），只筛口头或几句话可答的 `quiz` / `feynman` 原子（按每题约 3 分钟估算条数，排除需写代码的 `code-problem` 与需演算的 `derivation`）。顺序固定为：到期复习（逾期最久优先）→ 学过但未通过的 `learning` → 短耗时 `ready` 新原子。
- **非交互多模态交卷（`learnloop check`）**：三者互斥，一次选一种输入方式：
  - `learnloop check <slug> --voice <音频>`：用 16 位 PCM WAV 或 Ogg Opus 语音条作答（≤ 120 秒、≤ 8 MiB），经 DeepSeek ASR 转写后判分（需 `DEEPSEEK_API_KEY`）；
  - `learnloop check <slug> --image <图片>`：拍下手写推导或草稿照片，经 DeepSeek OCR（或配置的 `LEARNLOOP_VISION_MODEL` 视觉回退）提取正文与 LaTeX 后判分；
  - `learnloop check <slug> --answer-file <文件>`：把在编辑器或 Obsidian 中写好的 Markdown / 文本作答直接送给 Judge，省去终端多行粘贴。
- **常驻守护进程与飞书机器人**：运行 `learnloop daemon`（本地终端 `--channel cli` 或手机飞书 `--channel feishu`）即可在聊天中随时发「来一题」「讲解」「计划」「状态」、发语音条、拍手写推导图或丢文章链接/PDF，并由调度器按节奏门禁在到期时主动提醒。完整配置、学练分离交互模型与 `observe → auto` 门禁见 [daemon-and-feishu.md](./daemon-and-feishu.md)。
- **图形界面与笔记视图**：
  - 本地莫兰迪三栏 Web 工作台（依赖图筛选、历史时间轴回放、代码题保存即验 SSE）与 Windows / macOS 桌面端见 [views.md](./views.md)；
  - Obsidian 单向只读投影（`learnloop export --vault <dir>`）见 [obsidian.md](./obsidian.md)。

---

## 3. 知识原子维护、摄取与候选策展

仓内知识原子分两类来源，维护路径不同：

| 原子类型 | 覆盖范围 | 正确改法 |
|---|---|---|
| **生成原子** | 四线/五线原子（`ml-*` / `agent-*` / `eval-*` / `arch-*` / `quant-*`） | 编辑 `scripts/gen-atoms.ts` 中的 `ROWS` 策展表，再运行 `node --experimental-strip-types scripts/gen-atoms.ts` 幂等覆盖。**不要直接改这些 YAML**，下次重跑脚本会静默覆盖手工修改。 |
| **手写原子** | 算法题与基础前置概念（`lc*` 及无前缀原子） | 直接编辑 `atoms/<slug>.yaml`。 |

### 外部内容摄取与候选策展闭环

看到好文章、论文、PPT 或本地笔记时，统一先落入候选隔离区 `atoms/.candidates/`（正式原子加载器忽略该目录），校验通过后再提升入库：

```bash
# 1. 摄取网页链接或本地文档（.md/.txt 零网络直读；PDF/PPT/Word 走 DeepSeek /v1/files）
#    （在 daemon / 飞书里直接发链接或文件也会后台异步写入同一目录）
learnloop ingest https://example.com/article
learnloop ingest ./notes/attention.pdf

# 2. 查看候选批次列表与单个批次里的原子详情
learnloop candidates list
learnloop candidates show <候选文件名>

# 3. 校验 schema、与现有图谱合并后的前置依赖完整性以及全图无环（DAG）
learnloop candidates check <候选文件名>

# 4. 预览并提升入库
learnloop candidates promote <候选文件名> --dry-run
learnloop candidates promote <候选文件名>                 # 整批写入 atoms/<slug>.yaml
learnloop candidates promote <候选文件名> --atom <slug>   # 只提升单个原子
```

若候选原子的 slug 命中 `scripts/gen-atoms.ts` 的 `ROWS` 保护清单，`promote` 默认拒绝直接覆盖 YAML；加上 `--to-rows` 会输出可直接粘贴进 `ROWS` 的 TypeScript 片段，粘贴后重跑 `scripts/gen-atoms.ts` 即可。

---

## 4. 常见预期行为与排障

- **为什么答对一次还是 `learning`？**
  首次冲击 `done` 必须**跨天连续 2 次同类型检验通过**（基于本地自然日历 `localDate()`，当天连续复述两次不算跨天，防止同日刷题注水）。
- **已经是 `done` 的原子复习答错了，下游会重新锁住吗？**
  不会。已 `done` 原子复习未通过时保持 `done` 且 `lastPassedAt` 不变，不会重锁已解锁的下游知识点；系统通过 `review` 到期提醒与 `InterestDoc` 盲区信号持续安排复检。
- **遇到「判分故障（`unavailable`）」会打断连胜吗？**
  不会。LLM 不可用、返回解析失败、OCR 识别为空或作答文件为空时，判定落入三态中的 `unavailable`，只记在 `UnjudgedDoc` 里供 `status` / `plan` 提醒重检，**不写证据链、不打断连续通过计数**。
- **长对话或复杂问题下模型偶发没返回正文？**
  `chat()` 绝不把推理草稿（`reasoning_content` / `<think>`）当正文回给学生。若思考占满输出额度导致正文为空，客户端会自动加倍 token 额度重试一次；仍为空时按场景优雅提示（陪学提示重试、检验落 `unavailable`、问答提示暂时不可用），不会破坏会话历史。
- **为什么 `review` 里旧章节的到期复习集中出现？**
  历史进度按 `imports.yaml` 中的真实完成日期计算遗忘曲线；同一天收官的多篇 `quant` / `arch` / `agent` 章节会在同一天到期，属正常现象。
- **Windows 下 Python 代码题（`code-problem`）明明逻辑正确却判 `fail`？**
  Windows 终端默认代码页若为 GBK，测试脚本打印 `✅` 等 Unicode 字符会抛 `UnicodeEncodeError`。在运行前设置环境变量 `PYTHONUTF8=1`（PowerShell：`$env:PYTHONUTF8=1`）即可解决。
- **Node 抓取外部链接（如 GitHub）超时？**
  Node 内置 `fetch` 默认不读系统代理环境变量；设 `NODE_USE_ENV_PROXY=1` 后再运行 `ingest` 或 `daemon`。

---

## 相关手册

- [命令行与环境变量速查手册](./cli-reference.md)
- [常驻守护进程与飞书机器人配置手册](./daemon-and-feishu.md)
- [本地 Web 工作台与跨平台桌面端指南](./views.md)
- [Obsidian 只读投影指南与设计说明](./obsidian.md)
