# 日常使用 — 与 Interview_prep 的结合

怎么装、怎么跑命令见 [README](../README.md) 快速开始与 `learnloop help`；本文讲学习节奏——五线原子库怎么推进、历史进度怎么导入、碎片时间怎么用、复习为什么集中出现。

## 每日循环

`status` 看今天该做什么 → `plan` 出今日计划 → `study <slug>` 陪学（卡住用 `/hint` 要提示，对话内 `/check` 检验）→ `review` 到期复检；done 原子随时 `settle` 沉淀成教材，`history <slug>` 回看单个原子的证据链。

- **原子库即学习线**：`atoms/` 覆盖五线——ml（D2L 主路径）/ agent / eval / llm-arch（线 tag 为 arch）/ quant，外加 leetcode（lc 题 + 前置概念）。生成脚本是策展层：`scripts/gen-atoms.ts`（标题/deps/check prompt 逐条审定，幂等重跑）。
- **节奏规则**编码在 `plan` 命令：每天最多 2 线、延续活跃线（同线连续推进）、补线优先级
  ml > agent > eval > arch（ml 铺够之前 arch 只小步跟进）；plan 末尾输出可粘贴进
  `Interview_prep/docs/progress.md` 四线记录表的一行。
- **历史进度**：`imports.yaml`（日期全部可考据）→ `import-done` 写成 done 证据，
  遗忘曲线从真实完成日起算。
- **掌握状态**在 `~/.learnloop/learnloop.sqlite`（rewindable 证据链）；
  done 后 settle 自动把原子沉淀成 `content/` 下的复习章节。
- **`status` 只列要你管的事**：默认是「需要我做什么」（今日计划的线、到期复习、未判定项）加健康概览
  （有异常才展开：连续未通过、learning 停滞）；`status --all` 追加全部原子清单。
- **`/hint` 是中性求助**：只给方向和引导问题，不记任何证据——卡住时先要提示，想好了再 `/check`。

## 碎片化学习（几分钟也能推进）

- **`learnloop next --minutes 5`**：碎片时间里能做哪几道。只挑几分钟能答完的检验（口头或几句话的 quiz / feynman），
  到期复习排最前（最逾期的先），其次是学过但还没通过的。code-problem 要在电脑前，不进碎片。
- **`learnloop check <slug> --voice <音频文件>`**：用一段语音作答。先把语音转成文字（DeepSeek 的语音识别，
  需要 `DEEPSEEK_API_KEY`；支持 16 位 PCM WAV 或 Ogg Opus，最长 120 秒），再走和打字一样的检验与落库。
- **`learnloop daemon`**：常驻的助手，在聊天通道里做题、问答、丢链接。终端通道下直接打字：

  | 你发的 | 它做的 |
  |---|---|
  | `来一题` / `复习` | 按碎片时间出一道题；直接回文字就是作答，判完把结果和反馈发回来 |
  | `:audio <文件>` | 发一段语音作答（终端通道的模拟写法；飞书里直接发语音条） |
  | 一个链接 | 读页面、拆成 3–8 个候选原子，写进 `atoms/.candidates/`（只是候选，没有入库） |
  | `计划` / `状态` | 今日计划 / 进度概览 |
  | `停` | 放弃当前这道题 |
  | 其它 | 普通问答（有 `DEEPSEEK_API_KEY` 时带联网搜索） |

  `/quit` 退出。daemon 是常驻进程，睡着的题、到期提醒都存在库里，关掉再开接着来。

### 它什么时候主动找你

到期复习由 daemon 的调度器负责：算出下一个到期时刻，睡到那时再推一道题。**默认是 observe 模式——只记录「本会推送什么」，不真推。**

```bash
learnloop rhythm                 # 看设置、影子决策和主动触达记录
learnloop rhythm --mode auto     # 确认影子决策合理后，才让它真推
learnloop rhythm --quiet 23-8    # 免打扰时段（可跨午夜）
learnloop rhythm --cap 3         # 每天最多主动找你几次
```

学生自己发来的消息永远照办，不受这些限制。主动找人的规则：有一道题还在等回答就不追加；免打扰时段不推；
每天有上限；上一道没人理会，至少隔一小时再找；连续两次没理会，退避 24 小时。一道题 30 分钟没答就算「没理会」。

### 需要的环境变量

都在 `.env.omlx` / `.env` / `.env.local` 里，按需配置：

| 变量 | 开启什么 |
|---|---|
| `LEARNLOOP_BASE_URL` / `_API_KEY` / `_MODEL` | 模型（判分、问答、拆链接），原有配置 |
| `DEEPSEEK_API_KEY`（可选 `DEEPSEEK_BASE_URL`） | 语音作答、带联网搜索的问答；不配就不开，回答里会提示 |
| `LEARNLOOP_FEISHU_APP_ID` / `_APP_SECRET`（`_CHAT_ID` 可选） | 飞书通道（见下） |

Node 的 fetch 不走系统代理：丢 GitHub 这类链接抓取超时的话，设 `NODE_USE_ENV_PROXY=1` 再启动 daemon。

### 飞书通道

手机上跟机器人对话就是碎片学习的主路径。验证到哪一步（2026-11-24）：**凭证有效、长连接能建立**已用真实应用试过；
**真实收发消息、下载语音**还没有——那需要先在开发者后台加权限和事件。配置步骤：

1. 在飞书开放平台建一个「企业自建应用」，拿到 App ID 与 App Secret。
2. 应用能力里开启**机器人**。开通三项权限（应用身份 / tenant）：
   `im:message.p2p_msg:readonly`（接收单聊消息事件）、`im:message:send_as_bot`（发消息、回复）、
   `im:message:readonly`（下载消息里的语音）。
3. 事件订阅选**长连接**方式（不需要公网回调地址），添加事件「接收消息 `im.message.receive_v1`」。
4. 发布应用（版本管理里创建版本并发布，可用范围包含你自己）。
5. 在 `.env` 里配好 `LEARNLOOP_FEISHU_APP_ID` 与 `LEARNLOOP_FEISHU_APP_SECRET`，然后：

```bash
learnloop daemon --channel feishu
```

启动后它会先验一次凭证、报一声是否连上。**主动触达发到哪**不用手配：你在单聊里给机器人发第一条消息（比如「状态」），
daemon 就记住那个会话，`learnloop rhythm` 的「发到」一栏能看到。想指定别的会话，再配 `LEARNLOOP_FEISHU_CHAT_ID`。

能用的方式与终端通道相同（出题、语音作答、丢链接、计划、状态）。群里的**话题**也响应，但机器人得先有接收群消息的权限
（被 @ 才收到用 `im:message.group_at_msg:readonly`；收到全部群消息的 `im:message.group_msg` 是敏感权限）；群里的顶层消息不处理。
飞书语音条的编码格式是否被语音识别接受还没有实测；不行的话它会回复「没听清」，打字即可。

## 预期行为

quant/arch/agent 旧章的到期复习会在 review 里集中出现——历史导入按真实完成日计遗忘曲线，同日收官的章会同日到期，属预期。

检验遇到判分故障（LLM 不可用、输出解析不了、没作答）不会记成 fail：输出「判分故障」及原因，证据链与连续通过计数都不动；`status` / `plan` 的「未判定」会提醒重检。

模型思考太长、没给出正文时（长陪学会话里偶发）：自动加倍输出额度重试一次；仍然没有就明确提示——陪学里是「导师这次没答上来，
再发一次」，检验里按判分故障处理，问答里是「暂时不可用」。它不会把模型的思考过程当成回答回给你。
