# 里程碑

learnloop 的阶段交付记录，append-only：完成的阶段打 ✅，进行中的打 🚧，新阶段往下追加。

- **M1 ✅** core + durable + CLI 只读命令（status/next）+ 17 个真实原子（10 algorithm + 7 concept，挂接 interview-prep 真实题解代码）
- **M2 ✅** study/check 对话命令 + code-problem/quiz 检验闭环
- **M3 ✅** 遗忘曲线调度 + feynman judge + 产出沉淀
- **M4 ✅** eval 回归体系（judge accuracy 0.90 / κ 0.78）+ derivation check 类型；可选 Web 壳未做
- **M5 ✅** 真实接入四线学习内容：77 原子（含 Interview_prep 五线 notebook 级 59 个）、
  import-done 历史导入（17 项可考据）、plan 节奏感知调度、verify 兄弟仓相对路径
- **M6 ✅** 判定与状态可信：judge 三态（判分故障 `unavailable` 不落证据、记入 `UnjudgedDoc`，status/plan 提示重检）、
  study 注入 fail 反馈与 `/hint`、长对话渐进摘要、纯读命令走只读快照（原库零写入）、
  status/plan「需要我做什么 → 健康概览」与 `history <slug>`、原子补 12fa / dsh 素材、文档一致性 vitest；基座升到 pi-durable 1.6.0
- **M7 🚧** 多模态与语音（第一阶段）：碎片计划 `next --minutes`、语音作答 `check --voice`（DeepSeek 语音识别）、
  链接摄取（daemon 通道里丢链接 → 候选原子）；DeepSeek 的合成 / 识别 / 联网问答已用真实 key 实测，飞书语音条下载后直接识别已实测；
  语音回复的发送链路已打通但没接进 daemon、拍照批改未做
- **M8 🚧** 主动调度与 superagent 式协调（第一阶段）：`learnloop daemon`——Router（确定性门禁 + 模型评估）、发件箱、
  碎片检验与调度器两个 durable task、先 observe 后 auto 的主动触达门禁、话题绑定；终端通道已端到端验证，
  飞书通道的文字收发、收语音并转写、答题判分已用真实应用走通；薄弱点信号、语音回复、hermes 接管未做
- **M8 🚧** 主动调度（第二阶段，独立评审后的修复）：主动推送不抢学生自己要的题；题目没送到记成「没送到」而不是「没理会」，
  送不出去的题按退避重试、到上限撤回并解绑；observe 按 auto 的规则在影子记录上推演；每日上限按本地日期；
  语音转不出文字不了结题目；入站串行、发件箱并发投递不丢消息；飞书发送人白名单、token 失效自动换新、语音下载失败直接回复学生
- **M8 🚧** 主动调度（接真库前的完整性核查，临时库上实测后修）：daemon 与终端命令共用一个库时，终端里记的证据不再被
  daemon 的旧缓存盖掉（文档用完即丢）；daemon 不再因 id 撞号而整个报废（发 id 前对齐库里的进度）；同一个库只起一个 daemon（锁文件）；
  会话报废时写明原因、干净退出
- **M8 🚧** 陪学与交互（第三阶段，用户在飞书里用了一天之后的反馈）：学与练分开——「想弄懂」进陪学（先回应学生的作答、
  再讲清知识点，之后接着追问），「想被考」才出题；判分反馈辩证（先肯定、再指差、给提示，判定标准不放松）；
  判分结果与讲解是带按钮的卡片（看讲解 / 再来一题），飞书卡片回调走长连接
- **M7 / M8 🚧** 双向语音接入、飞书卡片 2.0 与全链路评测（第四阶段）：语音回复正式接进 daemon（`speech.ts` 分段清理 +
  `outbox.ts` `speakText` + `feishu.ts` 异步 `ffmpeg` Opus 转码与上传，尚待确认飞书 `im:resource` 上传权限完成端到端实测）；
  飞书交互升级至卡片 JSON 2.0（CardKit 流式打字机、原生代码块、按钮点击即时 Toast、思考中 `Typing` 表情、单聊引用回复与群
  `@机器人` 自动收敛进话题）；导师/判分/沉淀/摄取提示词英文规范化；`eval/` 升级为全链路评测（30 样本 judge 含 `--prod`
  无参考答案基线 + 26 样本 router + 6 场景 agent 行为护栏）
- **M9 🚧** 运行可信与结构收口（工程落地完成，随 M7/M8 观察窗口一并收官）：拆出 `outbox.ts` / `tutoring.ts` 与时钟纪律扫描门禁；
  全仓统一 `localDate()` 本地日期、跨天连续 2 次通过规则与代码题 30s 超时；落地 `packages/durable/src/bridge.ts` 单写者代理
  （`127.0.0.1` + 随机 Bearer token，CLI 写命令与脚本经代理转发进 daemon 唯一会话，`settle` 改只读快照，移除 `shared-db.ts`
  对 `pi-durable` 私有字段的反射依赖）；`scripts/record-check.mts` 补齐默认 `observe` → `--mode auto` 与 `unavailable` 三态；
  `learnloop rhythm` 新增推送响应率、到期复习按时率与 `learning → done` 平均天数统计；修复 `plan.ts` `arch` 线被过滤、`daemon --mode`
  锁前改库、飞书 `sentCards` 无界缓存与 `auto` 模式污染影子日志四项审计缺陷
- **M10 🚧** 话题并发、陪学持久化与 `InterestDoc` 盲区闭环（工程落地完成，随 M7/M8/M9 真实飞书观察窗口一并收官）：
  `daemon.ts` 按 `threadKey` 拆出 `threadChains` 分片并发与同步去重，URL/文档摄取改为 `runAsyncIngest` + `inFlightJobs` 异步回执（不阻塞其他话题与卡片按钮）；
  `TutorDoc`（保持 v1 兼容）新增 `active` 持久化多轮陪学 `history`（上限 24）与渐进摘要，daemon 重启后懒恢复并校 TTL；
  新增 `InterestDoc`（`ALL_DOCS` 增至 7 份，单写者代理与 `openSnapshot` 同步支持），检验失败/陪学追问自动记入盲区信号、通过自动消解，接入 `planDay` / `planFragment` / `status` / `next` / `rhythm` 排序与视图
- **M11 🚧** 深度多模态摄取、候选策展与手写推导 OCR 批改（工程落地完成，随 M7/M8/M9 真实飞书观察窗口一并收官）：
  `voice.ts` 新增 DeepSeek `/v1/files` 文档解析（`parseDocumentFile`，本地 `.md`/`.txt` 零网络直读）与 `/v1/tools/ocr` + 可选视觉回退（`ocrImage` + 标注清理）；
  `ingest.ts` 注入既有原子图谱目录并支持 Kahn DAG 环/悬空依赖校验，新增 `ingestDocument`；飞书通道支持下载 `file` / `image` 消息并在出错时明确回复；
  新增 `learnloop ingest`、`learnloop candidates list|show|check|promote`（含 `ROWS` 生成保护与 `--to-rows`）与 `learnloop check --image` / `--answer-file`（OCR 失败或空文本落三态 `unavailable`，飞书拍照答推导题不误关在途题目）
- **可选视图层 🚧** 本地莫兰迪 Web 工作台、跨平台桌面封装与 Obsidian 只读投影收编（工程落地完成，单测与端到端验证通过）：
  `packages/durable/src/snapshot.ts` 新增 `replayMasteryAsOfDate` / `masteryAsOf` / `rootEntryIds` 历史回放；
  新增零依赖本地 Web 工作台 `learnloop web`（`127.0.0.1`、只读快照看板、SVG 依赖图 + 历史时间轴滑块、非 `done` 防剧透、保存即验 `fs.watch` + SSE、显式 `record=true` 经单写者写库、Host/Origin/Content-Type CSRF 防护）与跨平台 Windows/macOS Electron 桌面封装 `apps/desktop/`；
  收编 Obsidian 只读投影引擎 `packages/agent/src/obsidian.ts` 与 `learnloop export --vault`（`scripts/export-obsidian.ts` 退化为薄包装，保留用户手写块、`done` 讲义门禁、`.base` + JSON Canvas 1.0、`--dry-run` / `--prune`）
