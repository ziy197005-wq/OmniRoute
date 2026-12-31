# OmniRoute 进度与续接记录

新对话先核对本页、`git status -sb` 和 `git log -6 --oneline`。本页是跨对话的工作记录。实际代码以仓库为准，发现不一致时先查差异并更正记录。历史信息保留在下方，当前区每次覆盖更新。

## 当前进度

- **最近更新**　2026-12-31，01 已验收，02–07 实现及专项验证已完成，04、06、07 联调结果已回填。08 进行中，接手 dev 5269961，工作区干净，已核对交接和私有远端，main/test 均为 cc309ff，无分叉。首轮 b62982e 后端 293 通过、4 实机跳过，Edge 30 通过。按历版惯例同步托盘类名后在 test 重跑全部检查并打包。
- **稳定基线**　v0.16.0，`cc309ff40ce50c1bef90486ca6822814284f4fce`。该版已发布到私有仓库三个分支。交接文档在 `dev` 继续维护，文档提交不改变应用版本。
- **当前工作**　`dev` 包含 01 的 `ab7f958` 和 02–07 的统一功能提交 `c69de1a`。已归档源代码、测试、六份并行交接记录，分支位置以 Git 实际记录为准。
- **验收**　04 交接记录中后端全量 293 通过、4 项实机跳过。06、07 分别完成了预演、多图、健康状态与统计联调。各会话测试发生在开发的不同时点，不能相加或替代 08 同一候选上的回归。
- **下一步**　由 [08](PROMPTS.md#p08) 核对备份与交接，处理全量回归、版本文档、Windows 打包与自检。验收前保持稳定版不变。
- **已知阻塞**　离线开发无已知阻塞。没有获准使用的云端付费测试额度，真实云端验证单列。
- **工作位置**　`D:\Codex_workplace\OmniRoute`，开发分支 `dev`。详细工作约定见 [开发交接](HANDOFF.md)。

## 模块看板

状态可用「待开始、进行中、受阻、待验收、已验收、延期」。本项实现并通过目标测试、提交代码且写明交接证据后，才能标记模块已验收。08 的发布验收独立判断。

- 开工时将本项改为「进行中」，在当前区写下接手时的分支、提交和正在做的第一步。每完成一个可验证的小步骤或遇到阻塞就更新检查点。
- 中断时保留本项编号、文件、最后一条测试命令和下一动作。若没有机会记录，用 00 根据工作区和 Git 历史恢复。
- 实现完成但未验证时标「待验收」。测试失败时写明失败用例与复现命令，保留当前编号。改做独立模块时保留原阻塞项并写明返回条件。
- 验收后更新本行及下方公共约定，把当前区的「下一步」改成下一个依赖已满足的编号，附对应提示词链接。只有用户明确调整范围时才把未交付项转为「延期」。

| 对话 | 责任模块 | 依赖或交接输入 | 状态 | 功能提交 | 验收证据或下一动作 |
| --- | --- | --- | --- | --- | --- |
| [01](PROMPTS.md#p01) | 协议公共层 | v0.16.0 | 已验收 | `ab7f958` | 后端重点 51、全量 95 通过，4 实机跳过。构建与 Edge 16 项通过 |
| [02](PROMPTS.md#p02) | Claude 原生 API | 01 的调用与用量约定 | 已验收 | `c69de1a` | 后端专项 42 通过，原生与兼容入口联合复验通过 |
| [03](PROMPTS.md#p03) | Gemini 原生 API | 01 的适配约定 | 已验收 | `c69de1a` | 后端专项 74 通过，已有连接下的表单复验通过 |
| [04](PROMPTS.md#p04) | 多图片理解 | 01–03 的协议能力 | 已验收 | `c69de1a` | 附件与多图 Edge 两轮各 4 通过，详见 [04](parallel/04.md) |
| [05](PROMPTS.md#p05) | 定时健康检查 | 01 的能力与错误分类 | 已验收 | `c69de1a` | 后端专项 14 通过，共享测试服务已验证自动检查 |
| [06](PROMPTS.md#p06) | 路由模拟与解释 | 04 多图与 05 健康状态 | 已验收 | `c69de1a` | 后端 35、Edge 3 通过，实际端点和策略页已接入 |
| [07](PROMPTS.md#p07) | 模型对比面板 | 01、05 的版本与日志口径 | 已验收 | `c69de1a` | 后端 20、Edge 2 通过，已接入状态接口和调用与费用页 |
| [08](PROMPTS.md#p08) | 集成验收与发布 | 01–07 的已验收提交或用户调整后的范围 | 进行中 | — | 核验实际范围、测试、构建与分支 |

## 待交接的公共约定

这些决定由对应模块在实现时填写。后续对话直接引用已落地的符号、测试和提交号，避免从聊天记录猜测。

| 责任对话 | 必填结果 | 当前记录 |
| --- | --- | --- |
| 01 | 协议字段、老数据默认值、适配入口、能力声明、错误和用量结构、备份兼容 | [协议与适配器](ARCHITECTURE.md#协议与适配器)。`Connection.protocol` 独立于 provider、kind。旧 CLI → cli，旧本机 Ollama 对话/视觉 → ollama，其他 → openai。按 `protocols.Adapter` 在 `adapters.ADAPTERS` 注册，`state.protocols` 公示能力，`providers.discover/request/call` 统一入口。04 扩展为有序多图、同步增量和完整最终值。用量 prompt_tokens、completion_tokens，未知为 null。失败 Failure.code 和日志 errorCode，取消继续抛出。协议变更重测并换 revision。routes.1 新引用核对协议，旧引用手动映射同能力连接。 |
| 02、03 | 各自的模型发现、文本、视觉、流式、用量、限制及官方文档核对日期 | 见 [Claude](parallel/02.md) 与 [Gemini](parallel/03.md)。协议 ID 为 anthropic、gemini，兼容预设默认 openai。原生接口使用模拟上游验证。 |
| 04 | 数量与总大小、顺序、授权及重试索引、各协议支持情况 | [多图授权](parallel/04.md) 最多 6 张，单图 5.5 MB，合计 7 MB。按附件索引顺序派发，改派清除本项授权，重试只补失败任务需要的原图。 |
| 05 | 检查模式、默认值、周期、超时、预算策略、健康状态有效期 | [定时检查](parallel/05.md) 默认关闭，周期 5、15、30 或 60 分钟，超时 12 秒，结果有效一个周期。遵守预算，仅查列表。healthChecks 独立于手动复测和调用账本。 |
| 06 | 模拟输入输出、共享判断函数、不可预测部分、无副作用证据 | [离线预演](parallel/06.md) 通过 POST /api/route-preview 只读模拟草稿。LLM 决定的部分保留未知，列表状态不改变选模。 |
| 07 | 指标窗口、样本筛选、费用和缺失值定义、展示与选模区别 | [模型对比](parallel/07.md) 复用状态中的连接和日志，按修订号分组，窗口 100、300、1000 条，自动列表检查不进入日志。 |
| 08 | 发布版本、稳定提交、验收清单、构建位置、分支与远端状态 | 待定 |

## 上一次稳定验收

以下是 **v0.16.0 发布时** 的记录，不能作为下一版的验收结果。

| 项目 | 已验证情况 |
| --- | --- |
| 后端 | 68 项通过，4 项依赖实机的可选测试跳过。FastAPI TestClient 依赖有弃用提示 |
| 前端 | TypeScript 与 Vite 构建通过。Edge 16 项通过，包含补件、改派、拖放、图片粘贴、项目授权、预算、队列和显存显示 |
| Windows | `dist\OmniRoute.exe` 生成并通过隐藏自检，未签名。不是完整人工桌面验收 |
| 本机服务 | 发布时 8765 首页返回 200，无效附件指纹被拒绝。新对话需重新核对运行状态 |
| 远端 | 发布时 `main`、`test`、`dev` 同为 `cc309ff`。文档和后续开发可使 `dev` 领先 |
| 未验证 | 付费云端、完整跨服务商实机矩阵、完整项目级构建、代码签名。详见 [延期清单](HANDOFF.md#backlog) |

## 结束或中断时如何回填

先更新顶部和看板。实现过公共约定的模块同步填表。再复制以下记录追加到「交接日志」。若没有代码提交，说明未提交文件及剩余操作，不要填假短号或把未运行的测试写成通过。

```text
日期 / 对话编号 / 本次状态：
接手时的分支与提交：
本次功能提交、所在分支、是否已推送：
完成内容与涉及路径：
接口、配置、兼容性变化：
实际运行的命令、通过/失败/跳过数量：
未验证事项、失败复现与阻塞原因：
未提交文件及归属（没有则写无）：
下一对话编号、第一条操作、验收条件：
```

## 交接日志

### 2026-12-26 · 建立交接基线

按 `cc309ff` 源码、提交记录与 v0.16.0 验收结果建立分工，新增交接说明、进度表和独立提示词。未开始 v0.17.0 的功能开发。下一项为 01。

### 2026-12-27 · 01 协议公共层与兼容性 · 已验收

- 12 月 26 日接手时 dev 和 origin/dev 均为 `d024f94`，父提交为 `cc309ff`，工作区干净。27 日从中断的未提交代码继续。功能提交 `ab7f958`，在 dev 本地提交，未推送。只读 `git ls-remote --heads origin dev` 核对远端为 `d024f94`。未改 main、test 和应用版本。
- 后端改动位于 `backend/app/{protocols,adapters,store,providers,main,ollama,backups}.py`。前端改动位于 `frontend/src/{core,Control,Backups,Chat}.tsx`。更新 `docs/ARCHITECTURE.md`、浏览器模拟服务及下列测试。协议进入五分钟单次测试摘要，协议变化换版本，沿用连接 ID 并清除待执行计划。旧版本样本不参与新版本表现与冷却，预算仍含历史。未接入两家原生协议。
- 02、03 复用 `protocols.Adapter`、`adapters.ADAPTERS`、`providers.discover/request/call`，参考 `test_runtime.py::test_registered_adapter_roundtrip` 和 `mock_http`。05 使用 `adapters.catalog()`、`Failure.code` 和日志 `errorCode`，自动检查不得借用「测试」预算豁免或混入「执行」样本。版本与测试摘要见 `test_service.py::test_protocol_gate_and_history`，导入见 `test_stage14.py::test_protocol_mapping_and_legacy_import`。
- **离线后端**　未启用三个 OMNI_TEST 实机开关。每轮将 OMNI_HOME 指向全新临时目录，使用 `.venv\Scripts\python.exe -X utf8 -m pytest -q <文件> --basetemp "$env:OMNI_HOME/cases" --tb=short -rs`。重点 `backend/tests/` 下 test_service.py、test_runtime.py、test_stage14.py 合计 51 通过。全量文件用 `(git ls-files 'backend/tests/test_*.py')`，95 通过、0 失败、4 跳过（test_live_dispatch 1、test_live_mixed 2、test_live_ollama 1）。FastAPI TestClient 有一条 httpx 弃用提示。Ruff `check backend desktop.py serve.py --select E9,F --exclude '*route_preview*' --exclude '*model_comparison*'`、`git diff --check` 与暂存差异检查通过。
- **前端**　`npm.cmd --prefix frontend run build` 通过。18767 临时库、模拟服务和模拟本机清单。执行 `npm.cmd --prefix frontend test -- flow.spec.ts performance.spec.ts project.spec.ts stage14.spec.ts stage15.spec.ts stage16.spec.ts usage.spec.ts workflows.spec.ts --trace retain-on-failure`，最终 Edge 16 通过、0 失败、0 跳过。未纳入并行开发中的独立测试。
- **失败与复验**　沙箱内 pytest 临时目录 WinError 5、Vite realpath EPERM，改在沙箱外隔离运行后通过。早期 flow 精确标签定位超时，改按下拉框角色与名称定位，flow 和 stage14 合计 4 项通过。中断前 workflows「空响应暂停后续派发」出现一次网络错误，单独 `workflows.spec.ts --grep 空响应` 通过，网络原因未复现。恢复后首次全量 15 通过、1 失败，同一用例恢复时出现双份回答。flow 暂缓 /api/state 刷新稳定复现 2 份，Chat 载入最终轮次时同步清除草稿后重建，全量通过。
- **未验与归属**　没有调用付费云端、真实 Ollama 或已登录 CLI，未打桌面包。01 无遗留未提交文件。06、07 独立部分并行中，route_preview、RoutePreview、model_comparison、ModelComparison 源码、测试和 `docs/parallel/` 均由对应会话负责，尚待联调。
- **下一项**　[02](PROMPTS.md#p02) 先核对前置提交和适配约定，查阅并记录官方文档。验收须覆盖原生发现、文本、单图、流式、规划、用量、错误、取消和协议切换，同时保留 Claude 兼容入口和 Claude Code CLI。

### 2026-12-27 · 并行指派 02、03、05

- 核对 01 功能提交 `ab7f958` 和交接提交 `6064cab` 已在本地 dev。上方 01 验收数字沿用其测试记录。本次核对没有重跑全量测试。
- 06、07 会话已结束。各有五个未提交文件，分别见 `docs/parallel/06.md`、`docs/parallel/07.md`。独立后端及组件验证通过，尚未接入产品。统一集成时保留这两组文件，按模块核对并提交。
- 用户指定 02、03、05 并行，同一工作区只使用各自的专项测试、临时输出和交接文件。02、03 分别在 `adapters.py` 注册表首尾增加协议。03 负责 `Control.tsx` 的 Connect 表单，05 负责复测区域。合并验收时检查两项注册、表单切换、健康检查以及旧兼容路径均保留。
- 02、03、05 如需浏览器测试分别使用本机端口 18802、18803、18805。各会话在 `docs/parallel/` 记录结果，由集成时统一回填主表并核对提交，避免并发操作 Git 暂存区。

### 2026-12-28 · 核对 02、03、05 并指派 04、06、07

- 02、03、05 的独立交付与专项记录均已核实。三处联合失败均指向旧测试写死三个协议。主会话将目录断言改为五项，保留原非法组合并新增两个原生协议不支持图片生成的用例。共享浏览器测试服务使用应用生命周期，定时列表命中断言改为必测。
- 在隔离 OMNI_HOME 下运行 pytest，选取 test_service、test_runtime、test_stage14、test_anthropic_native、test_gemini_native、test_health_checks、test_route_preview、test_model_comparison，223 通过，1 条 TestClient 依赖弃用提示。改动的两个共享 Python 测试文件通过 Ruff E9,F 检查。
- `npm.cmd --prefix frontend run build` 通过。Edge 首轮 6 通过、2 失败，已有连接时策略页不显示新用户快捷入口。两家原生表单用例均改从「模型与 Agent」进入。复跑 `npm.cmd --prefix frontend test -- flow.spec.ts anthropic-native.spec.ts gemini-native.spec.ts health-checks.spec.ts --reporter=line`，8 通过。未使用真实云端、CLI 或用户数据。
- 04 新会话负责多图开发。06、07 原会话分别负责预演、模型对比联调，测试端口依次为 18804、18806、18807。共享 main.py 的附件处理、预演入口、state() 分别归 04、06、07。Control.tsx 的策略区归 06，费用区归 07。并行期间均不操作暂存区。

### 2026-12-31 · 统一备份并交接 08

- 核对 04、06、07 会话均结束，六份并行交接与代码均在。02–07 共用部分文件，一并提交到 dev 的 `c69de1a`，共 45 个文件。此前分工中的“未提交”描述保留为各自交接时的记录。
- 备份前核对暂存范围，`git diff --cached --check` 与 Ruff E9,F 通过。本次未重新跑完整后端和 Edge。专项验收沿用各会话证据，08 须复验同一候选，不能按上述专项结果直接发布。
- 备份时 main、test 均为 `cc309ff`，应用版本仍为 0.16.0。真实云端、已登录 CLI、真实多图能力矩阵和签名不在离线验收结果内。
