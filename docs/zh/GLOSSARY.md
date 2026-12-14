---
title: "简体中文术语表"
description: "dopusk 简体中文文档与官网的规范译法和排版约定。"
---

本文档定义了 `dopusk` 简体中文文档（`README.zh.md`、`docs/zh/`）与官网（`/zh/`）的规范译法与排版约定。所有简体中文翻译均应遵循本表，保持全文术语一致。

- **语言规范：** 仅使用简体中文（HTML 中标注 `lang="zh-Hans"`），不提供繁体中文版本。
- **保留英文的内容：**
  - 产品名 `dopusk`（全小写）与 CLI 命令（如 `dopusk api`、`dopusk worker`、`dopusk migrate`、`dopusk admin`、`dopusk audit verify`）。
  - 环境变量、配置键、API 路径、状态码、协议与技术专有名词（如 `OIDC`、`SSO`、`RBAC`、`RoleBinding`、`ClusterRole`、`Ed25519`、`MCP`、`HTTP`、`SQL`、`ETag`、`JIT`）。
  - 运行模式关键字：`observe`、`enforce`、`off`（必要时在括号或说明中补充中文解释，如“`observe`（仅观察）模式”）。
  - 界面中由用户/管理员录入的目录权限名称和描述原样保留，不作翻译。
- **排版约定：**
  - 中英文或数字混排时，在汉字与拉丁字母、数字或行内代码之间保留一个半角空格（如“在 `enforce` 模式下”、“4 个步骤”）。
  - 中文语境使用全角中文标点（`，`、`。`、`：`、`；`、`、`、`（）`、`“”`、`《》`）。

---

## 核心概念（Core Concepts）

| English | 简体中文 | 说明 / 用法 |
|---|---|---|
| access / entitlement | 访问权限 / 权限 / 权限项 | 泛指或界面列表称“权限”或“访问权限”；代码/API 中对应 `entitlement`，目录中的单个条目称“权限项” |
| resource | 资源 | 权限目录管理及资源卡片语境下的受控对象（“资源负责人”等） |
| catalog / access catalog | 权限目录 | 可申请和管理的权限列表 |
| application | 应用 | 在权限目录中将多个权限项归集到同一名称下的目录条目；不参与审批、没有负责人（区别于动词“应用”，后者指 apply） |
| grant (`access_grant`) | 授权 / 授权记录 | 技术与 API 语境下指已批准并生效的授权记录；作动词时译为“授予” |
| request (`access request`) | 申请 / 权限申请 | 向系统提交访问需求；对应动词为“申请” |
| request item / item | 申请项 | 单条申请中包含的具体权限条目 |
| approval | 审批 | 审核并决定是否批准申请的流程与页面 |
| approver | 审批人 | 对申请项作出“批准”或“驳回”决定的负责人或管理员 |
| approve / reject | 批准 / 驳回 | 审批人的两种决定动作 |
| requester | 申请人 | 提交申请的用户（代码中的 `author`） |
| recipient | 接收人 | 最终获得权限的人员（代码/API 中的 `beneficiary`） |
| holder | 持有人 | 当前持有有效授权的人员 |
| owner (`resource owner`, `system owner`) | 负责人（资源负责人 / 系统负责人） | 负责特定权限项或目标系统审批与管理的人员 |
| person / people | 人员 | `People` 页面与人员卡片，对应人员档案实体 |
| employee / guest | 员工 / 外部访客 | 入职时区分内部员工与外部成员 |
| user | 用户 | 具备登录账号和系统角色的使用者（如“用户与角色”） |
| admin | 管理员 | 拥有平台全局管理权限的角色 |
| account | 账号 | 外部目标系统或目录中的账号（如“未关联账号”、“服务账号”） |
| service account | 服务账号 | 连接器访问目标系统所使用的专用账号 |
| system / target system | 目标系统 / 系统 | `dopusk` 所管理的外部系统（如 Keycloak、GitLab、PostgreSQL 等） |
| identity system / IdP | 身份系统 / 身份提供方（IdP） | 提供 OIDC 登录认证或身份目录的系统 |
| connector | 连接器 | 隔离在 `worker` 中负责对接目标系统的适配器 |
| connector kit | 连接器开发套件 | 用于扩展支持新目标系统的公共接口包（`packages/connector-kit`） |

---

## 申请与生命周期（Lifecycle & Operations）

| English | 简体中文 | 说明 / 用法 |
|---|---|---|
| access lifecycle | 权限生命周期 | 从申请、审批、授予、续期/回收、对账到离职回收的完整流程 |
| access package | 访问包 | 打包多个目录权限并作为一个整体进行申请、审批、授予与续期管理的权限组合 |
| cart | 申请清单 | 目录中暂存待提交权限项的侧边栏（避免直译为“购物车”） |
| draft | 草稿 | 本地保存的未提交申请或导入后尚未发布的状态 |
| justification | 申请理由 | 提交申请时填写的用途说明 |
| approval class (`standard` / `privileged`) | 审批类别（标准 / 高权限） | 单步审批（`standard`）或双步职责分离审批（`privileged`） |
| separation of duties | 职责分离 | 禁止自批及双步审批由不同审批人决策的原则 |
| auto-approval | 自动审批 | 满足条件时自动通过第一步审批（如负责人为他人申请自己负责的标准权限） |
| request progress (`timeline`) | 申请进度 | 申请详情页中各申请项的当前步骤与状态时间线 |
| Now | 当前待办 | 对象详情页顶部的当前状态与待处理事项区块 |
| Needs your decision | 待您审批 | 等待当前用户处理的审批标签 |
| Activity | 操作动态 | 单个对象页面上的局部历史记录（区别于全局“审计日志”） |
| cancel (request / item) | 撤回（申请 / 申请项） | 申请人在审批完成前取消待决申请 |
| send reminder | 发送提醒 | 申请人向审批人重新发送待审批提醒 |
| request again | 再次申请 | 基于历史申请重新填充申请清单 |
| duration / expiry (`term`) | 有效期 / 到期时间 | 权限的有效期限与到期日期 |
| perpetual (`No expiry`) | 长期有效（无期限） | 不设到期时间的长期授权 |
| extend / extension | 延期 / 续期 | 在权限到期前延长有效期限 |
| extension window | 延期窗口 | 允许发起延期申请的到期前时间范围 |
| revoke / revocation | 回收 / 权限回收 | 终止已生效的授权（管理员手动回收或到期自动回收） |
| give up access (`given_up`) | 主动放弃权限 | 持有人在权限到期前自行提前交还权限 |
| retire / retired | 停用 / 已停用 | 将权限项从目录中下线，不再允许新申请，同时保留历史记录 |
| onboarding | 入职配置 | 为新成员创建账号并开通首批权限的流程 |
| offboarding | 离职回收 | 成员离开时一次性禁用其账号并回收全部有效权限的流程 |
| close item | 关闭条目 | 管理员关闭授予失败的申请项 |
| retry | 重试 | 对失败的授予、回收或同步任务重新入队执行 |

---

## 对账与管理（Reconciliation & Administration）

| English | 简体中文 | 说明 / 用法 |
|---|---|---|
| reconciliation / reconcile | 对账 / 权限对账 | 定期比对目标系统实际状态与 `dopusk` 授权记录的过程 |
| drift / drift item | 权限漂移 / 漂移项 | 目标系统实际状态与 `dopusk` 记录之间的偏差 |
| extra access | 多余权限 | 目标系统中存在但 `dopusk` 中未授权的权限 |
| missing access | 缺失权限 | `dopusk` 中有效但目标系统中缺失的权限 |
| group settings (`object` drift) | 组设置 | 目标系统群组属性/角色与目录配置之间的漂移 |
| account state | 账号状态 | 外部账号的启用/禁用/缺失状态 |
| `observe` mode | `observe`（仅观察）模式 | 仅记录漂移与偏差，不自动修改目标系统 |
| `enforce` mode | `enforce`（强制执行）模式 | 自动移除多余权限、补全缺失权限并恢复组设置 |
| `off` mode | `off`（关闭）模式 | 关闭该权限项或系统的对账 |
| mode ceiling / reconciliation override | 模式上限 / 全局对账限制 | `DOPUSK_RECONCILE_CEILING` 环境变量强制限制全站最高对账模式 |
| accept (extra access) | 纳管 | 保留目标系统中的多余权限，并在 `dopusk` 中生成导入授权记录 |
| link to person | 关联到人员 | 将外部未关联账号绑定到系统内的人员档案 |
| remove access | 移除权限 | 从外部目标系统中直接移除未纳管的成员关系（区别于对 `dopusk` 授权执行的“回收”） |
| grant again | 重新授予 | 针对缺失权限重新在目标系统中补全授权 |
| snapshot | 快照 | 从目标系统拉取的当前组、角色与成员只读镜像 |
| run (`reconcile/runs`) | 对账记录 / 执行轮次 | 单次对账任务及其摘要 |
| catalog & member import | 目录与成员导入 | 从目标系统快照导入组/权限项草稿及现有成员授权 |
| coverage (`Included in` / `Includes`) | 包含关系 | 权限项之间的覆盖/继承关系 |
| name-based hierarchy | 基于名称的层级关系 | 根据组名称命名规则与角色层级字典自动推导的包含关系 |
| audit log | 审计日志 | 全局不可篡改（只追加）的操作事件日志 |
| hash-chained audit log | 哈希链审计日志 | 通过加密哈希链串联事件、防止中途篡改的审计存储 |
| append-only | 只追加 | 仅允许新增记录、禁止修改或删除的存储约束 |
| sign-in | 登录 | 通过 SSO/OIDC 进入 `dopusk` 面板 |
| out of the SSO path | 不在 SSO 登录路径中 | 权限服务独立于工具自身的登录认证链路，故障不影响已有权限 |
| self-hosted | 自托管 | 部署在用户自有基础设施上的运行方式 |
| break-glass | 应急 | 仅在面板或常规途径不可用时使用的 CLI 紧急操作（`dopusk admin`） |
| usage reports / telemetry | 匿名使用统计 | 仅在管理员同意后发送的每日匿名版本与规模范围上报 |
