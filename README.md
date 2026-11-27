# 痕迹 · Claude Code 版（trace）

把 DSH 插件 `dsh-tracepoint`（痕迹）搬到 Claude Code 这边来。

**一句话**：写文件之前自动拍一个点，改坏了能退回去；说"改好了"的时候，得挂得上机器能跑的检查，否则结论里要明说"未验证"。

## 它做了三件事

1. **写之前自动拍点**——`Write` / `Edit` / `MultiEdit` / `NotebookEdit` 真正执行前，如果这个文件还没进过任何快照，就先把旧样子存下来。哪怕模型一次都没想起来，第一笔改动也退得回去。
2. **三个工具**
   - `trace_anchor`：`save` 手动留检查点 / `list` 看拍过什么 / `diff` 看改了什么 / `restore` 退回（第一次只给清单，带 `confirm:true` 才真写；**退之前自动把现在的样子再存一个点**，退错了还能再退）/ `forget` 删点
   - `trace_verify`：把"改好了"挂上四类机器检查——`file`（含不含某段）、`json`（字段）、`dir`（文件清单）、`cmd`（跑命令看退出码/输出）。一条检查都不给的声称记 `UNVERIFIABLE`。**默认只在对话框回一行**（`痕迹 ✓ 11/11 条机器检查全过`），明细写 `%USERPROFILE%\.claude\trace-verify-last.txt`；要全量传 `verbose:true`（2026-11-20 雨说终端刷屏，改的）。检查很多时把 claims 写进工作区里的 JSON，传 `claimsFile: "路径"`，调用本身也只占一行。
   - `trace_attempt`：失败尝试簿，`log` 记、`recall` 按文件捞。上下文被压缩后还留着，专治"同一个坑试第三遍"
3. **轮末记账＋不刷屏的兜底**——这一轮写过文件、却一条检查都没跑：调试日志记一行；下一轮里，模型的上下文会被自动垫进一行「改过文件没验，说'好了'前先调 trace_verify」——**走的是上下文注入，不占你的聊天正文，也不逼模型多回一轮**。改文件当场贴一次，下一句话前面再垫一次，出手即清不复读。跑过测试命令或调过 trace_verify 就算验过，兜底自动闭嘴。

外加一个 `/trace`：在输入框里打 `/trace`，看最近五个点。

## 纪律长在插件里，不靠谁的记性

以前"别忘了验"是一条插件主动插进对话的消息——占正文、还逼模型多回一轮，2026-11-27 去掉了。

现在纪律写在这两处，**插件装到哪台机器、哪个模型头上都一样**：

- **工具说明**：`trace_verify` 的描述第一句就是"说'好了'之前先调这个"——它永远在模型的工具列表里。
- **自带技能** `skills/trace-discipline/SKILL.md`：什么时候用、三步怎么做、什么不许做，模型在技能列表里就能读到。

不依赖任何工作区的门牌文件——别的模型没有那张卡，也能拿到这套。

## 安装

**要能装上，先确认插件目录是开着的**：`~/.claude/settings.json` 里 `env` 段的 `CLAUDE_CODE_PLUGIN_DIRS` 要指到一个目录（例如 `C:\Users\<你>\.claude\mods`）。

1. 把整个 `trace` 文件夹放进那个目录：
   ```
   <CLAUDE_CODE_PLUGIN_DIRS>\trace\
   ```
2. 重启 Claude Code（或开一个新会话）。
3. 打 `/trace`，能看到提示就装好了。

**不想用命令行装**：下载 Release 里的 `trace-0.2.1.zip`，解开后把 `trace` 文件夹放进同一个目录。

**确认装上了**：随便问一句"改好了吗"，模型如果先调了 `trace_verify`，就是这套在起作用。技能表里应该也能看到 `trace-discipline`。

## 存档在哪

`%USERPROFILE%\.claude\trace-store.json`——放在工作区外面，git 状态不会变脏。最多留 40 个点、200 条尝试，旧的先丢。

## 边界（说清楚，不吹）

- **只拍文本文件**，单个 ≤ 512KB。二进制、超大文件不拍，拍不成静默跳过（不挡写文件）。
- **不拍新文件**——没有"旧样子"可存。
- **`restore` 是整文件写回**，不是按行合并。
- **`cmd` 检查有允许清单**：只放 `node`/`npm`/`pnpm`/`python`/`pytest`/`git`/`go`/`cargo` 这类，带了 `install`/`publish`/`--force`/`rm` 一类危险参数的直接拒。
- **`trace_learn`（从"我写完→他改过"里学）没搬过来**——这版还没有对话级数据，先不做。

## 怎么拆

删掉整个文件夹，或者 `claude plugin disable trace`。存档在 `~\.claude\trace-store.json`，一起删就干净了。

## 出处

- 母本：`DeepSeek 记录中心\TRP-痕迹\插件代码\dsh-trace`（dsh-tracepoint 0.8.x）
- 翻译：小D，2026-11-18 夜