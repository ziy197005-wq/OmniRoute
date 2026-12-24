# OmniRoute

OmniRoute 是本地单用户的多模型对话与调度平台。平台管理计划、执行、上下文和结果。执行模型无法通过平台直接调用其他执行模型。

## 在 Windows 上开始

双击 [启动OmniRoute.cmd](启动OmniRoute.cmd)，访问 [本机工作台](http://127.0.0.1:8765)。首次从源码安装需要 uv 和 Node.js，脚本会创建 Python 3.12 环境并构建界面。已构建的工作区可以直接启动。退出时双击 [停止OmniRoute.cmd](停止OmniRoute.cmd)，服务会等待当前请求结束。

1. 在「路由控制」选择服务商，或在「模型与 Agent」中添加自定义连接。
2. 填写服务地址和密钥。使用「获取可用模型」选择 ID，或直接填写服务商提供的模型 ID。按模型实际能力选择文本、图片理解或图片生成。
3. 核对服务地址，点击「测试连接」。这会发起真实请求，图片生成会实际生成一张测试图片，可能产生费用。成功后 5 分钟内可保存一次，修改配置需要重测。
4. 用「编辑」增减执行名单。移出名单保留连接，并移除相应执行规则。路由、拆分和汇总是单独授权的角色，请分别检查。删除连接会同时移除凭据。
5. 选择路由模式并点击「保存配置」。进入对话后，可上传一份文本、可提取文字的 PDF 或 PNG、JPEG、WebP 文件。

## 路由与执行

| 方式 | 执行行为 |
| --- | --- |
| 多任务 | 优先级最高，始终由 LLM 拆分。默认确认，可修改每项模型，允许同一模型处理多项。结果可直接查看或再调用 LLM 汇总。 |
| 单次指定 | 跳过路由，使用本次选定的执行模型。 |
| LLM 智能路由 | 依据候选模型的名称、类型、单价等信息选择一个执行者，默认自动执行。 |
| 本地规则 | 依据附件、关键词和长度匹配。可自定义规则。默认弹窗确认，可逐阶段改派并记住选择。阶段间由平台传递前序文本产物。 |

本地规则可以识别预定义流程。开放式拆分需要一个可输出 JSON 的文本模型。多任务默认最多同时执行 4 项。规划后与执行前会检查电脑资源，CPU 或内存占用达到 90%，或可用内存低于 2 GiB 时，界面要求选择继续并行或改用串行。串行只改变时间顺序，各子任务仍彼此独立。当前未测量 GPU 显存。

同一会话默认提供前 6 轮历史，最多截取 12,000 字符，可按模型关闭，或在高级设置设为 0。含附件的历史轮次会跳过未获附件授权的模型。本轮并行子任务不互传结果。汇总模型可接收原始子任务文本，图片只报告完成状态。

## 接入范围

文本和视觉使用 OpenAI 兼容的 Chat Completions，图片生成使用 Images Generations，本地模型可使用 Ollama 或 LM Studio 的兼容服务。预置地址供快速填写，服务商可用模型、区域和授权以实际账户为准。部分服务没有模型列表接口，可手动填写 ID。参见 [Gemini 兼容接口](https://ai.google.dev/gemini-api/docs/openai)、[Claude 兼容接口](https://docs.anthropic.com/en/api/openai-sdk) 和 [DeepSeek 接口](https://api-docs.deepseek.com/)。

本地软件适配 [Codex CLI](https://developers.openai.com/codex/noninteractive/) 与 [Claude Code](https://code.claude.com/docs/en/cli-reference)。需已登录并可从 PATH 找到可执行文件。使用隔离临时目录，Codex 使用只读沙箱，Claude Code 关闭工具。当前不支持写入实际项目或交互式授权。CLI 自身的配置和权限仍需在本机管理。

## 数据与验证边界

- 服务仅面向受信任的本机用户，绑定 127.0.0.1，不要转发端口或开放至公网。选择云模型时，相应内容会发送到选中的服务商。本地运行不等于离线推理。
- Windows 密钥由当前用户的 DPAPI 保护。配置、历史、结果和调用统计位于 `.local/omni.sqlite`，会话内容以明文保存在本机。导出的 JSON 也包含对话内容，请妥善保管。原始附件不写入会话库，模型回答可能包含附件信息。
- 单独重试仅适用于最近一轮不带附件的多任务。附带文件需要重新提交。停止本地请求后，上游可能仍会计费。文本 API 可配置重试与备用模型，图片生成和 CLI 不自动重放。
- 「调用与费用」展示最近 1,000 次调用，未报告的用量和未配置的费用显示为未知。按输入输出的百万 Token 单价估算，账单以服务商为准。
- 自动化测试使用临时数据库和本地模拟模型。没有使用个人云端额度或已登录 CLI 进行付费验收。各服务商及不同 CLI 版本需要通过实际连接测试。

## 从源码运行和测试

在仓库根目录使用 PowerShell。开发环境已使用 Python 3.12、Node.js 24 和 Edge 验证。修改前端后重新执行构建。

```powershell
uv venv --python 3.12 .venv
uv pip install -r backend/requirements.txt
npm --prefix frontend ci
npm --prefix frontend run build
.venv\Scripts\python.exe -X utf8 -m pytest -q backend/tests
npm --prefix frontend test
.venv\Scripts\python.exe -X utf8 serve.py
```

日常开发在 `dev` 集成，在 `test` 验收，稳定版本进入 `main`。详见 [产品约定](docs/PRD.md)、[界面设计](docs/DESIGN.md) 和 [系统设计](docs/ARCHITECTURE.md)。
