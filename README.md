![ThinkLine 产品封面](docs/images/cover.jpg)

# ThinkLine

**让复杂的 AI 对话，成为清晰可回溯的思维脉络。**

Turn lengthy AI conversations into structured, navigable semantic timelines.

`Public Beta` · `Chrome 116+` · `BYOK`

当 AI 不断降低信息生产成本，我们如何降低人的信息消费成本？

ThinkLine 是面向 ChatGPT 网页对话的可视化 Chrome 扩展。它将连续对话组织为可浏览、可回溯的语义时间轴，帮助用户找回关键观点、理解思路变化，以及回顾为什么采纳或舍弃某个方案。

## 产品展示 · Preview

![ChatGPT 对话与 ThinkLine 侧栏](docs/images/workspace.png)

*保留原有聊天环境，在侧栏浏览整理后的思考节点。*

[观看真实操作录屏（MP4，约 48 秒）](docs/images/demo.mp4)

## 核心功能 · Features

- **语义时间轴**：按连续任务和关键转折组织对话，而非逐轮机械总结。
- **主题归类**：以颜色区分主题，支持主题筛选。
- **思考取舍**：记录保留、舍弃的观点和相应的思考依据；展开卡片查看更多细节。
- **采集范围**：从当前位置向下读取，点击「停止采集」即可整理已读部分。
- **原文搜索**：在侧栏搜索当前会话和分支已采集的文字，采集结束后可点击结果定位。
- **原文回溯**：生成过程中即可点击已有卡片的标题、观点或思考依据跳转至来源消息；存在可核对摘录时高亮文字。
- **增量更新**：在适用情况下复用历史分析结果，减少重复处理。
- **本地恢复**：按会话及分支保存通过校验的时间轴，回到相应会话可恢复；支持清空。
- **内容导出**：导出完整 Markdown 或 JPG；超长时间轴的 JPG 可分页并打包下载。
- **BYOK**：自行配置兼容 Chat Completions 接口的 API 地址、Model ID 和 API Key。

<img src="docs/images/card-detail.png" width="440" alt="展开卡片：保留、舍弃、思考依据与原文来源">

*卡片展示示例。首图为产品视觉封面，功能以实际安装版本为准。*

## 安装与使用 · Getting Started

### 1. 安装

1. 从 [Releases](https://github.com/zheng2026026/ThinkLine/releases) 下载 `ThinkLine.zip`，或下载本仓库源码 ZIP。
2. 解压后打开 Chrome 的 `chrome://extensions/`，开启开发者模式。
3. 点击「加载已解压的扩展程序」，选择直接包含 `manifest.json` 的文件夹。
4. 打开 ChatGPT 网页，点击 Chrome 工具栏中的 Think Line 图标以打开侧栏。

### 2. 配置模型

在侧栏「API」填写服务商提供的 Base URL、Model ID、API Key，按需授予对应域名访问权限，测试连接并保存。服务商的模型可用性、地区限制与费用以其实际政策为准。连接测试通过不保证长对话分析一定成功。

### 3. 开始整理

在 ChatGPT 中定位到希望开始分析的位置，点击「从当前位置更新思路」。采集完成后自动生成时间轴。若提示可能遗漏，可点击补全；若整理未完成，可点击重新整理。点击卡片内容可回溯原文，使用导出按钮保存 Markdown 或 JPG。

更多细节参见 [安装说明](INSTALL.txt)。

## 设计理念 · Design Philosophy

**Less, but Better.** 不替代思考，也不增加额外的信息负担。ThinkLine 不主动监听每一轮对话，而是让用户在需要时主动整理，尽量保留原有的 AI 使用习惯。

## 隐私与权限 · Privacy

- 插件在用户主动操作时采集所选范围内可读取的 ChatGPT 网页消息，并发送分析所需内容到用户配置的模型服务。
- API 配置与已校验的时间轴使用 Chrome 扩展本地或会话存储；API Key 不应提交到 GitHub 或分享给他人。
- `activeTab` 与 `scripting` 用于读取当前授权标签页；`sidePanel` 用于展示侧栏；`storage` 用于保存设置和分析记录。模型域名访问采用可选主机权限，按配置请求。
- 「清空」删除当前会话及分支的时间轴与相应本地记录，不会撤回已经发送给模型服务商的数据。请遵循所选服务商的隐私政策，不发送敏感信息。

## 当前状态 · Status

当前为公开测试阶段。动态加载的长对话可能读取不完整；模型可能出现语义归类偏差、遗漏或结构化输出失败；技术分段之间可能遗漏细节。当前 UI 以简体中文为主。

当前版本使用本地模拟数据验证了折叠卡片中的保留与舍弃标记。早期版本的回归记录见 [TEST-RESULTS.md](TEST-RESULTS.md)。

欢迎在 [Issues](https://github.com/zheng2026026/ThinkLine/issues) 提交问题和建议，请勿附上 API Key、个人聊天或其他敏感内容。

## 致谢 · Acknowledgements

感谢 ChatMap 和 GPT-Conversation-Toolkit 的相关开源实现与启发。上游来源、改编范围与 MIT 版权声明见 [DOM-UPSTREAM-NOTICES.md](DOM-UPSTREAM-NOTICES.md)。项目自身的许可证尚未指定，不应将上游 MIT 声明理解为整个项目已采用 MIT 许可证。
