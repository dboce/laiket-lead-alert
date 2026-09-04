# laiket-lead-alert

抖音来客留资实时监控油猴脚本 —— 在浏览器内自动扫描多账号留资线索，去重后推送多通道通知。

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Version](https://img.shields.io/badge/version-1.1.0-blue)](laiket-lead-alert.user.js)

## 功能特性

- **多账号循环巡检**：自动发现同商户下全部子账号，逐一切换 UI 扫描
- **三通道数据源**：HasClue 权威标记 + conv/clue/list 探针提前发现 + DOM 已留资视图兜底
- **智能去重**：localStorage 本地快速去重 + 可选金山文档二级去重（团队共享）
- **多通道通知**：钉钉 / 飞书 / 企业微信 webhook，统一「机器人提醒」Tab 配置，并行推送
- **跨账号防混报**：DOM 数据指纹 + 跨轮去重集合，杜绝切换后旧数据误记
- **零外部依赖**：纯浏览器端运行，无需 daemon / 计划任务 / 双浏览器

## 安装方法

### 前置要求

1. 浏览器安装 [Tampermonkey](https://www.tampermonkey.net/) 扩展（推荐）或 Greasemonkey
2. 已登录 [抖音来客](https://life.douyin.com) 后台（「客户 → 会话」页面）

### 安装步骤

1. 点击 Tampermonkey 图标 → 「添加新脚本」
2. 删除编辑器中的默认内容，将 `laiket-lead-alert.user.js` 全部内容粘贴进去
3. 按 `Ctrl+S` 保存
4. 打开来客「客户 → 会话」页面（URL 含 `groupid=`），右下角出现控制面板即安装成功

## 使用方法

### 首次配置

1. 进入来客会话页面后，点击右下角面板的 **「机器人提醒」** 标签页
2. 按需填入 **钉钉 / 飞书 / 企业微信** 任意一个或多个机器人的 Webhook 地址（至少开启一个）
3. 点击各通道旁的 **「测试」** 按钮验证连通性
4. （可选）在 **「金山文档」** 标签页填入 WPS Bearer Token 和文件 ID，启用团队级二级去重
5. 点击 **「🔄 扫描账号」** 按钮，脚本会自动发现当前商户下所有子账号

### 日常使用

| 操作 | 说明 |
|------|------|
| 开始监控 | 勾选要监控的账号，脚本每 2 分钟自动巡检一轮 |
| 手动检测 | 点击「立即检测」按钮触发单次扫描 |
| 全选/取消 | 监控账号区顶部有全选/半选/取消全选控件 |
| 查看日志 | 面板底部实时显示扫描日志和结果 |

### 配置项说明

| 配置项 | 说明 | 必填 |
|--------|------|------|
| 钉钉 Webhook | 钉钉机器人的 Webhook 地址 | 是（如需钉钉通知） |
| 钉钉 Secret | 加签密钥（机器人安全设置 → 加签） | 推荐 |
| 飞书 Webhook | 飞书自定义机器人的 Webhook 地址 | 否 |
| 企微 Webhook | 企业微信群机器人的 Webhook 地址 | 否 |
| 轮询间隔 | 自动巡检间隔（分钟），默认 2 分钟 | 否 |
| 金山文档 Token | WPS 在线表格 API Bearer Token | 否 |
| 金山文档文件 ID | 用于存储去重记录的表格文件 | 否 |

## 工作原理

```
┌─────────────────────────────────────────────┐
│              浏览器（已登录来客）              │
│                                             │
│  ┌──────────┐   ┌──────────┐   ┌─────────┐ │
│  │ history/  │   │ conv/    │   │  DOM    │ │
│  │ list API  │   │ clue/list│   │ 已留资   │ │
│  │ (HasClue) │   │ (探针)   │   │ 视图    │ │
│  └────┬─────┘   └────┬─────┘   └────┬────┘ │
│       └──────────┬─┴───────────────┘        │
│                  ▼                          │
│           ┌──────────┐                      │
│           │  合并去重  │ ← localStorage      │
│           └─────┬────┘                      │
│                 ▼                            │
│          ┌──────────────┐                    │
│          │ 多通道并行推送  │                    │
│          │ 钉钉 ─ GM_xmlhttpRequest          │
│          │ 飞书 ─ fetch(card)                │
│          │ 企微 ─ fetch(markdown)            │
│          └──────────────┘                    │
└─────────────────────────────────────────────┘
```

### 多账号切换机制

来客后台的 `history/list` / `conv/clue/list` 接口按**界面当前激活账号**返回数据（非请求体 BizInfo 隔离），因此脚本采用 **真实 UI 切换**策略：

1. 定位字节 `byted-popover` 下拉组件
2. 模拟点击目标账号选项
3. 等待 DOM 数据指纹变化（确认数据刷新）
4. 读取新账号的会话数据

### 已留资筛选机制（v1.1.0 新增）

- 兼容新旧 UI：新 UI 的筛选触发器为 `div[data-log-name="筛选浮层入口"]`，面板通过 React fiber 的 `__reactProps$.onClick` 直接调用打开（绕过 isTrusted 检查）；旧 UI 回退到 `span.byted-dropdown-trigger` 常规点击
- 筛选生效后读取已渲染的顶部行（虚拟列表顶部即最新），去重后推送，扫描结束自动重置
- 类名轮换容错：`filterWrap-*` / `trigger-*` / `leadsTag-*` / `adTag-*` / `nativeTag-*` 均采用 `[class*=...]` 模糊匹配

## 目录结构

```
laiket-lead-alert.user.js   # 主脚本（油猴用户脚本）
README.md                    # 本文件
LICENSE                      # MIT License
```

## 技术栈

- **语言**：JavaScript (ES6+)
- **运行环境**：Tampermonkey / Greasemonkey
- **依赖**：无（纯浏览器端）

## 注意事项

> ⚠️ **免责声明**：本工具仅供学习研究使用。使用前请确保符合抖音来客平台服务条款及用户协议。作者不对因使用本工具导致的任何后果负责。

- 本脚本是**浏览器端工具**，不会收集或上传任何数据到第三方服务器（除你自行配置的钉钉/飞书/企微/WPS 推送）
- 各机器人 Webhook 和 WPS Token 等敏感信息存储在浏览器 localStorage 中
- 建议定期更换机器人 Token
- v1.1.0 起新增飞书/企微通道，若需升级请先备份已有配置（localStorage）

## License

MIT License - 详见 [LICENSE](LICENSE) 文件

## Author

**[dboce](https://github.com/dboce)** (天生不同)
