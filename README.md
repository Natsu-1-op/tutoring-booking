# TutorBooking

TutorBooking 为 1v1 辅导提供学生预约、教师排班和课时费管理，并提供在线模拟考试。839 题库现已迁至独立站点。

## 运行架构

GitHub Pages 从公开仓库 `main` 分支的根目录直接发布静态文件。所有页面均在浏览器中运行，并通过 Firebase Web SDK 直连 Firebase 项目 `class-optic`（Authentication + Realtime Database，RTDB 区域为 `asia-southeast1`）。**当前架构不含 Cloudflare Worker、Firebase App Check、Cloud Functions，也不使用 Google 教师登录**；这些组件曾在历史提交中出现，已随回退提交 `910c730` 移除，仓库中不再保留引用。

预约后台、命题评卷和课时费管理入口沿用管理口令，由各页面读取 Realtime Database 的 `admin_auth` 验证（口令命中的节点值为 `true` 即放行）。学生预约使用姓名和班级口令，凭预约码查询或取消。

839 题库已迁至[独立站点](https://natsu-1-op.github.io/question-bank/)。本仓库的 `question-bank/index.html` 只保留兼容跳转页，旧入口中的查询参数和通行证片段会转发到新站。题库与约课名单互相独立。

数据库规则现状：`admin_auth` 根节点仅支持按口令验证；`examRankings`、`submittedExamLocks` 用于成绩排名与交卷锁。`years/{学年}` 下的业务节点（`slots`、`reservations`、`settings`、`studentWhitelist`、`studentHours`、`operationLog`、`metadata`、`dailyLocks`、`feeVault`、`feeVaultDeletedAt`）保留匿名读写以支持约课与课时费加密同步。独立题库仍使用同一 Firebase 项目，其授权规则继续保留在本仓库的 `database.rules.json`；调整规则前需核对两个应用的依赖。实际权限以线上已发布规则为准。

## 页面与代码

| 页面与脚本 | 职责 |
| --- | --- |
| `index.html`、`app.js` | 学生预约入口。查看公告、排班，提交预约，查询、取消及导出日历。 |
| `admin.html`、`admin.js` | 教师工作台。管理学年、排班、学生名单、预约及日志，并进入评卷和课时费页面。 |
| `config/firebase-env.js`、`database.rules.json` | Firebase 连接配置和 Realtime Database 规则；规则还保留独立题库需要的授权节点。 |
| 839 题库 | [独立站点](https://natsu-1-op.github.io/question-bank/)；本仓库只保留兼容跳转入口。 |
| `exam_student.html`、`exam_student.js` | 导入学生卷、答题、交卷、下载答卷并查看复查包。Firebase 记录交卷状态和凭证，学生将下载的答卷 JSON 交给老师。 |
| `exam_teacher.html`、`exam_teacher.js` | 命题、导出母卷和学生卷、导入答卷、评卷以及导出复查包。成绩排名可写入 Firebase。启用 AI 或 OCR 时，相关答题内容会发送到所配置的接口。 |
| `money.html`、`money.css` | 课时费管家。预约入账、补录、对账、统计和备份。账本在浏览器用独立口令加密，再按学年同步到 Firebase，本机保留同步和恢复所需的副本。 |
| `utils/time-parser.js` | 时间解析工具，由 `index.html`、`admin.html`、`money.html` 引入，用于梳理排班时段与预约时间。 |

题库原稿和发布脚本维护在私有题库仓库；独立公开仓库只提供加密后的学生端站点。Realtime Database 仍由本仓库中的 `database.rules.json` 管理，须保留独立站所需授权规则。

## 独立题库

- 学生入口：[https://natsu-1-op.github.io/question-bank/](https://natsu-1-op.github.io/question-bank/)
- 通行证申请：[申请页](https://natsu-1-op.github.io/question-bank/apply.html)；管理员入口：[管理页](https://natsu-1-op.github.io/question-bank/manage/)。
- 学生端与加密资源由独立公开仓库 `Natsu-1-op/question-bank` 发布；题目原稿与发布脚本由私有题库仓库维护。旧站 `/question-bank/` 仅做兼容跳转，并保留查询参数和 `#` 通行证片段。
- 题库和 TutorBooking 共用 Firebase 项目，但使用独立页面与数据授权。更改 `database.rules.json` 前需保留题库当前使用的授权节点。

## 课时费账本：金额、同步与入账口径

**金额口径**：单条金额只有一个算法 `computeTotal(rate, hours)`（`rate × hours` 四舍五入到分），课时也统一到两位小数。日合计、年度合计、按学生汇总与图表全部按「分」的整数累加（`toCents` / `moneySum` / `fromCents`）后再转回两位小数，不再逐笔 `toFixed(2)` 后用浮点相加，因此明细相加与汇总永远一致。

**学年与时间**：记录归属学年只看 `date` 的年份。手工记账必须落在当前 `activeYear`（`isValidLedgerDate(date, activeYear)`），预约入账前也会先过滤日期不在本学年的预约并提示切换学年；否则记录会进内存却被云端切片排除（列表有、云端没有）。新建记录写 `createdAt`，修改记录写 `updatedAt`；`amountConfirmedAt` 属本机确认时间，不参与账本指纹，也不会制造多设备冲突。

**版本不因重加密空转**：同步状态里新增 `baseFingerprint`（上一次成功同步的账本指纹）。内容与基线一致时直接返回成功，不重新加密、不写云端、不消耗 `revision`——避免「同一份账本每保存一次就换个版本号」让另一台设备误判成冲突。只有内容真的变化才写入，且 `revision` 只 +1。

**口令校验**：解密缓存绑定当时使用的口令（`passUsed`），换口令后不会命中旧明文；解密失败立即丢弃该年缓存并提示「云端账本口令与本机不一致：本机修改已保留，不会覆盖云端」，需要点「重新输入云端口令」重试。写入前必定先用当前口令解开现有云端版本，口令不一致不会发生任何覆盖。

**预约入账一致性**：同一时间只允许一个导入流程（手动/自动互斥）；入账前按 `reservationImportFingerprint` 复核预约是否仍存在、仍完成；按 `sourceId`/`reservationId` 去重，预约端已指向其他账本记录时跳过。预约状态事务失败会自动重试一次，仍失败则该条账本记录撤回并重新上传，避免「账本已入账、预约仍是待入账」的半成功状态；撤回上传也失败时把记录放回本机，交给刷新后的核对流程。删除账本记录并解除预约关联后会立即刷新待入账列表。

## 历史遗留与回退

- `papers/`（模拟卷领取登记页 `papers/index.html`，含 A/B 卷答案 PDF、补充说明 PDF 与 8 张答案页图片）**暂时保留**。主站页面与脚本（`index.html`、`app.js`、`admin.js` 等）均不链接到它，只能通过 `/papers/` 直接访问；页面内的领取登记指向两个腾讯文档表单，属站外链接。该目录与主站功能独立，后续要下线时直接删除即可，不影响预约或考试。
- `workers/`、`functions/`、`teacher-auth.js` 等 Worker / Cloud Functions / 教师登录相关文件已在回退提交 `910c730` 中移除，代码与页面不再引用（仅本段作为历史说明保留名称）。
- `rollback/6654ea8/` 与 `rollback/README-回退步骤.md` 是 6654ea8 旧版（口令登录、无 Worker）的历史快照与回退说明，**仅作历史回退参考**，不属于当前运行架构；其中的旧版 `database.rules.json` 不应覆盖当前规则。

## 本地检查与发布

- 从仓库根目录运行 `python3 -m http.server 8000`，通过 HTTP 打开页面检查资源和导航。当前配置指向线上数据库，本地检查时请使用只读流程，或换成独立测试项目。
- 运行 `node --test tests/*.test.js` 执行预约、模拟考试与课时费回归测试。`tests/fee-sync-regression.test.js` 覆盖课时费的加密同步、金额口径、口令缓存与预约入账回滚。`firebase.emulator.test.json` 和 `tests/database-rules.integration.cjs` 用于本地 Realtime Database 规则测试。
- 静态文件随 GitHub Pages 发布。数据库规则独立部署：`firebase deploy --only database --project class-optic`。**规则已按本文件部署到线上**（部署前逐节点比对过线上版本，差异仅本轮新增的三处：链接与激活码允许删除、激活码 `release` 可读），`blinkConsole` 节点规则保留，`ieltsReading` 已不在线上。若其他应用共用同一数据库，改规则前仍应先比对 Firebase 当前生效版本再合并。
