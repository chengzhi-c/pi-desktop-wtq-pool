<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://github.com/chengzhi-c/pi-desktop-wtq-pool/raw/main/docs/logo-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://github.com/chengzhi-c/pi-desktop-wtq-pool/raw/main/docs/logo.png">
    <img src="https://github.com/chengzhi-c/pi-desktop-wtq-pool/raw/main/docs/logo.png" width="240" alt="WTQ Pool">
  </picture>
</p>

<h1 align="center">WTQ Pool</h1>

<p align="center"><sub>PI-Desktop 版 · <a href="https://github.com/chengzhi-c/dsh-wtq-pool">DeepSeek Harness 版</a></sub></p>

<p align="center"><b>在 PI-Desktop 中使用 WorkBuddy、Trae、Qoder 账号和豆包工作模型。</b></p>

<p align="center">
  <a href="README.en.md">English</a> | <b>简体中文</b>
</p>

<p align="center">
  <a href="#安装">安装</a> ·
  <a href="#使用">使用</a> ·
  <a href="#豆包工作">豆包工作</a> ·
  <a href="#功能">功能</a> ·
  <a href="#设置">设置</a> ·
  <a href="CHANGELOG.md">更新日志</a> ·
  <a href="https://github.com/chengzhi-c/pi-desktop-wtq-pool/issues">问题反馈</a>
</p>

<p align="center">
  <a href="https://github.com/chengzhi-c/pi-desktop-wtq-pool/releases"><img src="https://img.shields.io/github/v/release/chengzhi-c/pi-desktop-wtq-pool?style=flat-square&amp;label=release" alt="release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/chengzhi-c/pi-desktop-wtq-pool?style=flat-square" alt="MIT license"></a>
  <a href="https://github.com/chengzhi-c/pi-desktop-wtq-pool/stargazers"><img src="https://img.shields.io/github/stars/chengzhi-c/pi-desktop-wtq-pool?style=flat-square" alt="GitHub stars"></a>
</p>

> 本项目仅供学习使用。非官方客户端可能触发厂商的账号限制。使用前请评估风险并遵守相关服务条款。

插件按来源和区域注册模型组。四个来源都可以指定账号或启用自动选择，豆包工作账号池按来源的分配方式分配请求。

## 安装

1. 从 [Releases](https://github.com/chengzhi-c/pi-desktop-wtq-pool/releases) 下载 `io.github.chengzhi-c.pi-desktop-wtq-pool-<版本>.piplug`。
2. 在 PI-Desktop「扩展」页打开右上角更多菜单，选择「安装插件包」，选中下载的文件。
3. 重新启用 WTQ Pool 或重启 PI-Desktop，以刷新提供商列表。

需要 PI-Desktop 0.16.0 或更高版本，输入框积分控件使用该版本引入的渲染器扩展接口。从 1.1.x 升级到 1.2.0 后，提供商 ID 改为 `wtqpool-*`，请重新选择模型。

## 使用

从命令面板运行 `WTQ Pool: Open panel`（`wtqpool.open`）。PI-Desktop 0.22 起也可按 `Alt+Space` 打开启动器，搜索 WTQ Pool。

登录 WorkBuddy、Trae 或 Qoder 后，在面板中点击「重新检测账号」。WorkBuddy 支持多个登录。国内 Trae 可使用 Trae CN 或 TRAE SOLO CN 登录，同一账号只显示一行。企业旗舰版用户也可通过 Trae CLI 登录使用模型。Qoder 和 Trae 可在插件内保存多个账号；切换桌面登录后，已保存的账号仍保留，账号可单独启用、停用、移出账号池或恢复。

WorkBuddy 5.6 起的 `$wbEncrypted` 登录需要本机应用的解密密钥。Windows 只使用签名有效且公钥受支持的本地安装，管理员进程跳过解密；macOS 会运行本机应用读取密钥，不校验签名，root 进程跳过解密。请使用可信的 WorkBuddy 安装。

- **账号池**。先选来源。WorkBuddy、Trae 和 Qoder 可切换国内版与国际版，豆包工作按账号管理。展开账号卡可查看额度和可用操作。WorkBuddy 可设置最低保留积分，填 0 后保存即可清除。
- **模型**。WorkBuddy 用「获取列表」，豆包工作用「刷新模型」，Trae 和 Qoder 用顶栏「刷新」。搜索并勾选模型，在右侧「高级」调整支持的选项，再点「保存」。每个模型组最多发布 64 个模型。「放弃修改」可恢复已保存的设置。
- **连接检查**。点击「运行连接检查」查看来源、可用账号、模型和本机网关状态。可展开「详细信息」或复制报告。
- **成长中心**。点击「读取状态」查看 WorkBuddy 连登、补签、抽奖和猫猫旅行。展开账号可逐项操作。

国内版 WorkBuddy、国内版 Trae 和豆包工作支持「全部签到」。自动签到默认关闭，预设北京时间 09:00，可输入多个整点（如 `9,21`）后保存。Trae 默认共用设备，可开启「账号独立签到」。定时签到、「立即运行」和成长中心的「立即执行」可能派遣旅行、消耗补签卡和抽奖机会。

WorkBuddy「登录续期」中的「立即刷新」会续期签发满六小时或五分钟内到期的插件管理登录。桌面应用负责续期自己管理的登录。

### 添加账号

- **Qoder**：选择国内版或国际版，点击「添加账号」，在官方网页完成授权。可重复添加多个账号，也可通过「保存 / 导入」保存当前桌面登录或导入 JSON。
- **Trae**：点击「保存 / 导入」→「保存当前登录」，再到 Trae 切换账号并重复保存；也可导入 JSON。插件保留各账号的副本，并使用现有账号选择和自动切换规则。
- 已保存的 Trae、Qoder 登录在读取账号时，若访问令牌将在五分钟内到期且有可用刷新令牌，会自动续期。续期失败会显示在账号卡片上；无刷新令牌的登录使用至到期。

JSON 文件最多 32 KiB（UTF-8 字节），接受单个账号、账号数组或 `{credentials: [...]}`。Trae 接受原始登录对象（`token`、`userId`、`account`）或插件格式（`accessToken`、`userId`、`edition`）；SOLO 账号需带 `edition: "solo"` 或 `"solo-sg"`。国际版 Trae 自动续期还需原登录对象中的 HTTPS `host`（`trae.ai` 域名），应保留该字段。

Qoder 接受原始会话（`token`、`user.id`）或插件格式（`token`、`userID`、`region`）。自动续期需同时提供 `refreshToken`（或 `refresh_token`）和 `machineID`（也接受 `machineId`、`machine_id`）；可通过「添加账号」浏览器授权获取完整凭证。导入区域必须与面板当前区域一致。

「保存当前登录」按账号去重，跳过缺少用户 ID 的条目并显示数量。已导入、授权或续期成功的可用副本会保留；要替换它们，请重新导入或授权。连接检查若提示保存文件损坏，可从备份恢复插件数据目录中的 `source-signins/trae.json` 或 `qoder.json`，或将损坏文件移出后重新导入。

**WorkBuddy**：通过面板官方登录页添加账号，或导入含 `{auth, account}` 的 `.info` 文件。从源码仓库运行：

```powershell
$storageFile = Join-Path $env:APPDATA "PI-Desktop\storage-location.json"
$piData = if (Test-Path $storageFile) { (Get-Content $storageFile -Raw | ConvertFrom-Json).roots.data } else { Join-Path $HOME ".pi-desktop" }
$pluginData = Join-Path $piData "plugins\data\io.github.chengzhi-c.pi-desktop-wtq-pool"
$accountFile = Read-Host "账号文件路径"
node .\tools\import-signins.cjs --data $pluginData --from $accountFile
```

可选参数：`--region cn|global|all`、`--dry-run`、`--force`。

`signins/`（WorkBuddy）和 `source-signins/`（Trae、Qoder）含可用的访问令牌和刷新令牌，应按账号密码保护。Trae、Qoder 的「删除」仅删除插件副本，桌面应用当前登录仍会显示；未保存的桌面登录不会自动写入插件账号池。删除面板添加的登录需要再次确认；桌面应用当前使用的登录不能从面板删除。

展开账号可查看本月登录状态：绿色表示已登录，灰色表示未登录，悬停日期可查看日期。成长中心支持领取连登档位和旅行积分、选择旅行地点、单次抽奖及补签。「立即执行」批量处理猫猫旅行和成长奖励；补签、抽奖和派遣会先确认消耗。功能可用性因地区而异。

## 豆包工作

点击「添加账号」，按官方网页提示扫码或使用验证码登录。插件核验账号后加密保存登录信息。展开账号卡，点击「刷新积分」查看分类余额、积分到期时间、额度重置时间和今日签到奖励。点击「签到」领取奖励，结果待确认时可点击「复查签到状态」；也可点击来源标题旁的「全部签到」领取所有账号的奖励。

添加豆包账号和登录会话需要本机有可用的 Chrome、Edge 或其他 Chromium 浏览器，也可用 `DOUBAO_BROWSER_PATH` 指定浏览器。已有登录会话在浏览器暂时不可用时仍可查询账号、模型、对话和积分。每日签到使用隔离的 Chromium 浏览器运行。

在「模型」页点击「刷新模型」，勾选要使用的模型并保存。模型页标题标出当前账号，勾选和高级设置按账号独立保存。在「高级」中可设置别名和默认思考档位，分别调整上下文窗口和输出预算。输出预算是给模型的长度提示，实际回复可能更长。若模型列表未更新，请重启 PI-Desktop。

在「使用哪个账号的额度」中指定账号，或选择「自动选择（按使用方式）」让账号池按当前来源的分配方式分配请求。自动模式会合并各账号已启用的模型，同一模型请求使用实际目标账号自己的模型设置；同一会话会固定到首次分配的账号，插件重载后仍保持。手动切换账号后请新建会话，切回原账号可继续之前的对话。

豆包目录提供对话模型和 PI Task 任务模型。切换对话和任务模式时会新建豆包云端会话，并带上当前上下文。对话模型的工具调用按本轮 PI 工具声明返回标准 `tool_calls`，交由 PI-Desktop 执行。同一会话历史未变时只发送新增消息；历史、系统提示或模型变化时会重发完整上下文。图片输入默认按模型目录标记勾选，可在「模型 → 高级 → 图片」中手动切换。

## 功能

- 账号列表可按积分或名称排序。WorkBuddy、Trae 和 Qoder 还支持按令牌到期时间排序。点账号可展开详情，也可一次展开或折叠全部账号。
- 「账号使用方式」可选「优先使用」「轮流使用」或「优先使用临期积分」。「优先使用」从选中账号向下尝试，末尾接回顶部。
- 点击 PI-Desktop 输入框的积分读数可切换四个来源的账号。即使只剩一个已指定账号，也可点「自动选择」清除偏好。豆包有多个账号时，读数显示新会话的预计余额。「启用并切换」会为目标账号启用当前模型。
- 豆包工作发布账号目录中的对话模型与 PI Task 任务模型，按模型目录声明的模式发送请求。
- 模型目录：启动时加载，过期后按需刷新；停用或登录失效的账号不参与探测。
- 网关默认通过 SSE 返回 `chat.completion.chunk`。豆包工作请求指定 `stream: false` 时，一次返回完整的 `chat.completion`。

PI-Desktop 将「关闭思考」和「省略」编码为相同请求；Qoder 可关闭思考的模型将两者均按关闭处理。

PI-Desktop 0.25.0-beta.4 起支持插件声明的思考参数能力，WTQ Pool 已为 WorkBuddy DeepSeek 模型和豆包工作模型声明该能力。PI-Desktop 0.24.0-beta.1 会忽略所选思考档位。

### 账号切换与恢复

| 情况 | 处理 |
| --- | --- |
| 请求无效，或 Trae、Qoder 模型不在目录 | 返回 400 或 404，不发送对话 |
| WorkBuddy 限流、5xx 或主机不可达 | 尝试下一个账号；限流按上游等待时间或冷却处理 |
| WorkBuddy 额度耗尽 | 最长暂停六小时；读到正余额或手动清除冷却后恢复 |
| WorkBuddy 登录失效 | 最长暂停六小时；成功刷新令牌、重新登录或手动清除冷却后恢复 |
| WorkBuddy 套餐不支持模型（11158） | 该账号对此模型暂停 24 小时；全部账号均不支持时返回 400 |
| Trae、Qoder 认证失败、限流、额度耗尽或空响应 | 尝试下一个账号，并按冷却降低该账号优先级；仅剩一个账号时仍会使用 |
| Trae、Qoder 上游 5xx | 返回上游错误 |

Trae、Qoder 冷却默认 60 秒，最长 24 小时。WorkBuddy 登录失效时刷新令牌并重试一次；国内 WorkBuddy 返回 11128 时调整对话格式后重试一次。

## 设置

宿主设置页提供以下选项，定义与默认值见 [`manifest.json`](manifest.json)。

| 设置 | 默认值 | 用途 |
| --- | --- | --- |
| `enabled` | `true` | 启用网关 |
| `sourceWorkbuddy` / `sourceTrae` / `sourceQoder` / `sourceDoubao` | `true` | 启用对应来源 |
| `distribution` | `priority` | WorkBuddy 分发：`priority`、`round-robin` 或 `expiry` |
| `cooldownSeconds` | `60` | 限流冷却时间 |
| `authFile` | `""` | WorkBuddy 登录文件；留空时自动发现 |
| `showComposerPoints` | `true` | 在输入框显示当前账号积分 |

面板可按来源设置使用方式，按区域启停和指定账号，也可隐藏输入框积分。四个来源默认均为「优先使用」。

## 端口

| 来源 | 国内 | 国际 |
| --- | ---: | ---: |
| WorkBuddy | `41831` | `41841` |
| Trae | `41851` | `41861` |
| Qoder | `41871` | `41881` |
| 豆包工作 | `41891` | — |

连接检查提示端口被占用时，请暂停使用受影响的模型，释放端口后重启 PI-Desktop。DeepSeek Harness 版使用 `42831` 起始的独立端口范围；两版设置和凭证分开，共用同一登录凭证时，刷新令牌轮换可能使另一版或桌面应用中的旧凭证失效。

## 隐私与出网

会话内容会发送给所选厂商，不保存为本地历史。豆包工作会在 `doubao-work/conversation-bindings.json` 保存会话关联信息，包括宿主会话 key 的 SHA-256 摘要、豆包 userId、豆包会话标识、sectionId、localConversationId、消息索引、模型和工具签名，以及以当前账号 `sessionid` 或 `sessionid_ss` Cookie 为密钥的上下文消息 HMAC 摘要。文件不保存消息正文、Cookie 或令牌。豆包网页登录会话以 AES-256-GCM 加密保存在 `doubao-work/doubao-work-accounts.json`，密钥保存在同目录的 `doubao-work-session.key`，两者依赖插件数据目录的本机文件权限保护。官方登录页使用 `accounts.doubao.com` 与 `www.doubao.com`；模型目录、对话、积分和签到使用此会话访问 `www.doubao.com`；生成请求遇到 `710022004` 时会停止，请在豆包官网查看验证提示。账号核验、模型目录查询、积分查询、签到状态查询、图片上传准备以及本机任务的消息确认、结果上传和完成通知明确返回该错误时，插件可通过临时无头浏览器中的官方页面重试一次，请求结束后清理临时配置目录。签到使用隔离的 Chromium 浏览器；`DOUBAO_BROWSER_PATH` 可指定浏览器路径。图片字节按豆包返回的短期凭据上传到 `byteimg.com`、`bytedance.com`、`bytedancevod.com`、`bytecdn.cn`、`volces.com` 或 `doubao.com` 域名下的主机。请求携带所选厂商的账号与设备标识（账号 UID、机器码、设备 ID）。豆包任务模式还会发送本机名称和临时工作目录的绝对路径，路径可能包含系统用户名。PI-Desktop 在宿主侧管理会话删除，插件没有宿主会话删除回调，因此删除 PI-Desktop 宿主会话不会移除本地绑定。通过插件删除账号会移除该账号保存的登录会话和设置，并从本地绑定中清除 userId、云端会话标识和其他云端上下文细节；每个受影响的 PI 会话只保留宿主会话 key 的 SHA-256 摘要，用于阻止原会话误路由。原会话会被拒绝，需要新建会话；新会话按当前可用账号处理。这里的操作不会删除豆包云端会话，如需清理请在豆包客户端或官网操作。

启用豆包工作工具时，当前请求中的工具名、工具描述、参数 JSON Schema 以及其中的默认值、示例、注释等标注会发送到 `www.doubao.com`，供模型选择工具并填写参数；请勿在这些字段中放入凭据或无关的内部信息。

WorkBuddy、Trae 和 Qoder 的登录文件和归档含可用令牌，未额外加密，依赖操作系统权限保护。归档在访问令牌或刷新令牌中较晚的到期时间后保留 30 天；未记录到期时间的归档在删除账号时清除。macOS 读取 Qoder 登录时会访问登录钥匙串，系统可能请求授权。

PI-Desktop 不提供系统级沙箱。网关只监听 `127.0.0.1`，同机进程仍可调用并消耗账号额度；Windows 下请确保插件数据目录 ACL 仅允许当前用户访问。

访问凭据仅发送至以下主机：

- WorkBuddy：`copilot.tencent.com`、`www.codebuddy.cn`、`www.codebuddy.ai`、`www.workbuddy.ai`
- Trae：登录对象指定的 HTTPS `trae.cn` / `trae.com.cn` / `trae.ai` 域名或子域用于续期；对话和额度使用 `api.trae.cn`、`solo.trae.cn`、`trae-api-cn.mchost.guru`、`coresg-normal.trae.ai`、`growsg-normal.trae.ai`
- Qoder：浏览器授权使用 `qoder.cn` / `qoder.com`；令牌与模型请求使用 `gateway.qoder.com.cn`、`openapi.qoder.com.cn`、`api3.qoder.sh`、`openapi.qoder.sh`
- 豆包工作：官方登录页使用 `accounts.doubao.com` 与 `www.doubao.com`；模型目录、对话、积分和签到使用 `www.doubao.com`

## 预览

[亮色预览](https://chengzhi-c.github.io/pi-desktop-wtq-pool/) · [暗色预览](https://chengzhi-c.github.io/pi-desktop-wtq-pool/?theme=dark)

预览使用实际面板和内存中的演示数据。切换账号、保存模型和领取奖励只影响当前页面，刷新即可重置。登录和文件导入请在插件内操作。应用内面板跟随 PI-Desktop 的主题和语言。

在仓库根目录运行 `node docs/serve.cjs 8123`，打开 [本地预览](http://127.0.0.1:8123/)。

![账号池](https://github.com/chengzhi-c/pi-desktop-wtq-pool/raw/main/docs/preview-pool.png)

![成长中心](https://github.com/chengzhi-c/pi-desktop-wtq-pool/raw/main/docs/preview-growth.png)

## 开发

```sh
npm ci
npm run typecheck
npm run build
npm test
```

测试需要 Node 22.15 或更高版本。修改 `src/` 后运行 `npm run build` 更新 `lib/`。运行 `npm run pack -- --devkit ../PI-Desktop` 会先构建，再将运行文件和随包文档复制到白名单暂存目录，调用官方开发工具生成 `dist/` 下的安装包与 SHA-256 校验文件。`--devkit` 指向已构建插件开发工具的 PI-Desktop 源码目录，`--temp-dir <目录>` 可指定暂存根目录，默认使用系统临时目录。详见 [插件开发文档](https://github.com/vastsa/PI-Desktop/blob/HEAD/docs/plugin-development.md)。

## 致谢

| 项目 | 内容 |
| --- | --- |
| [eric8bit/pi-desktop-workbuddy](https://github.com/eric8bit/pi-desktop-workbuddy) | PI-Desktop WorkBuddy 移植来源 |
| [XDTrees/dsh-workbuddy-xdpool](https://github.com/XDTrees/dsh-workbuddy-xdpool) | WorkBuddy 账号池基础实现 |
| [corrinehu/dsh-workbuddy-connect](https://github.com/corrinehu/dsh-workbuddy-connect) | 回环端点安全模型 |
| [dingminhua/dsh-connect-workbuddy](https://github.com/dingminhua/dsh-connect-workbuddy) | WorkBuddy 接口与错误分类参考 |
| [dingminhua/dsh-connect-trae](https://github.com/dingminhua/dsh-connect-trae) | Trae 协议参考 |
| [eghrhegpe/dsh-connect-qoder](https://github.com/eghrhegpe/dsh-connect-qoder) | Qoder 协议参考 |
| [ardeyouxipianyi/workbuddy2api-hub](https://github.com/ardeyouxipianyi/workbuddy2api-hub) | 成长中心与凭证留存参考 |

## 许可

本项目采用 MIT 许可，见 [LICENSE](./LICENSE)。
