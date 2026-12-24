# ADR-0244：阵容预设编辑与按本局禁用自动推荐

> **决定**：信息窗右侧新增常驻标签页「阵容编辑」（`lineups`），支持从静态数据集组建并保存预设阵容（优先级梯度 `T0`~`T3`、必需盟约与盟约任选组、干员需求与必要干员/任选组、上限降档规则、推荐开局策略、运营思路文本）；桌面实况窗在「盟约」卡下方新增「阵容推荐」卡（`lineup`），按已识别的本局禁用盟约与个人禁用干员自动排除不可用阵容、对触发上限缺失的阵容自动下调梯度后按实时梯度降序排列，并通过下拉选择展示对应体系的干员需求、推荐策略与运营思路。

## 1. 背景与目标

玩家在开局「确认本局信息 / 选策略」阶段会遇到 10 条禁用盟约与对应的个人禁用干员。此前实况窗只展示本局可用 / 禁用盟约，玩家仍需在脑中逐套比对常用体系的核心盟约、关键干员与外挂上限组件是否被禁。

本次新增两面能力：

1. **信息窗「阵容编辑」页**：对局外预先组建多套体系并持久化到本机配置。
2. **桌面实况窗「阵容推荐」卡**：对局内识别到禁用信息后自动排除被 ban 体系、按梯度与上限降档排序，并用下拉框查看任一可用体系的干员需求、推荐开局策略与运营思路。

## 2. 数据结构与持久化

配置新增前端拥有形状的 `config.lineups`（Rust `Config.lineups: serde_json::Value`，缺省 `Null` = 空列表 `[]`），写入口为补丁命令 `save_lineups`（落盘 + 广播 `"lineups-updated"`），同时加入 `save_config` 的服务端保留字段（`keep`），防止任一窗口整份写配置时覆盖预设。

单套预设 `LineupPreset`（定义于纯内核 `src/lineupModel.ts`）：

- `id: string`、`name: string`（未填名称保存时按前三个关联盟约自动命名，兜底「未命名阵容」）。
- `tier: "T0" | "T1" | "T2" | "T3"`：基础优先级梯度（缺省 `"T1"`）。
- `requiredBonds: string[]`：必需可用盟约（任一在本局禁用盟约中 → 排除该阵容）。
- `bondGroups: { need: number; bondIds: string[] }[]`：盟约任选条件组（组内可用盟约数 `< need` → 排除该阵容）。
- `members: { charId: string; required?: boolean; elite?: boolean }[]`：阵容固定干员需求；`required = true` 为必要干员（个人禁人表就绪且该干员被禁 → 排除），`required = false` 为常规组件（被禁不排除，仅在卡面标「禁用」），`elite = true` 标精锐金框。
- `memberGroups: { need: number; required?: boolean; members: { charId: string; elite?: boolean }[] }[]`：任选干员组（默认 `required = true`，组内未被禁人数 `< need` → 排除）。
- `ceilingRules: { id: string; bondIds: string[]; charIds: string[]; drop: number; note?: string }[]`：**上限变化规则**（降档不排除）。当预设未被排除、但规则指定的任一盟约或干员在本局被禁时，该规则触发，实时梯度自动下调 `drop`（1~4）档（如 `T0` 下调 1 档变为 `T1`），并附带可选变阵说明 `note`。
- `bandIds: string[]`：推荐开局策略（可为空，可多选，关联 `autochess_bands.json`）。
- `notes: string`：自定义多行纯文本，简述运营策略与过渡思路。

## 3. 禁用判定与梯度排序口径（纯内核 `src/lineupModel.ts`）

### 3.1 禁用上下文的两级就绪

1. **禁用盟约（`bannedBonds`）**：取自记录板 `HudRun.bannedBonds`、网络旁路开局数据或内存场景数据的禁用盟约列表。
2. **个人禁用干员（`bannedCharIds`）**：当网络旁路收到本席的 `bannedUnits`（非空）时，结合静态棋子表与本席自选干员映射（`ChessResolver`）解出被禁干员 `charId` 集合；若仅读到禁用盟约而尚未拿到个人禁人表（如早期匹配帧或仅内存退化路径），`bannedCharIds` 置为 `null` —— 此时只执行盟约级排除与盟约级上限降档，不误把个人禁人表当作「零人被禁」。
3. **未识别门控**：当禁用盟约与个人禁人表均未读到时（`banReady = false`），桌面实况窗「阵容推荐」卡与「盟约」卡保持同一口径，只显示状态「本局禁用还没读到」，不把未经筛选的全量预设冒充为本局可用。

### 3.2 排除、降档与排序

- **排除**：违反任一条 `requiredBonds`、`bondGroups`，或在 `bannedCharIds !== null` 时违反任一必要干员 / 必要干员任选组，即判为 `excluded = true`，从实况窗下拉候选中剔除。
- **上限降档**：未被排除的阵容逐条检查非空的 `ceilingRules`；多条同时触发时 `drop` 累加，`effectiveRank = baseRank + totalDrop`（`T0` 对应 `0`，实时标签为 `T${effectiveRank}`）。
- **排序**：实况窗只保留 `!excluded` 的阵容，先按 `effectiveRank` 升序（即 `T0 → T1 → T2 → T3 → T4…` 优先级降序），同梯度内保持玩家在「阵容编辑」页排定的预设先后顺序。

## 4. 界面与窗口边界

1. **窗口与台账**：
   - `HUD_SECTIONS` 扩为 10 块：实况窗 5 块（`status` / `bonds` / `lineup` / `bounty` / `output`），信息窗 5 块（`enemies` / `chess` / `records` / `lineups` / `debug`）。
   - `INFO_TABS` 在「对局记录」右侧新增常驻页签「阵容编辑」（开发构建的「转储」仍在最末）。
   - `LIVE_CARDS` 在「盟约」后新增 `{ id: "lineup", title: "阵容推荐" }`，设置页「实况窗卡片」自动支持其显示开关与默认折叠；桌面实况窗外观变量（`--lv-fs-*` / `--lv-op-*` / `--lv-card-bg` / 薄底·线框·无底）同步覆盖该卡片。
   - **OBS 浏览器源不渲染「阵容推荐」卡**（`!IS_OBS`）：OBS 直播源是无交互的 340×1200 固定版面，且直播脱敏快照不下发 `bannedUnits`。
2. **实况窗下拉交互**：
   - 实况窗为 `focusable: false`（不抢游戏焦点），下拉框采用 DOM 内自绘列表而非原生 `<select>`，避免 Windows 原生弹出菜单在无焦点窗口下失灵。
   - 可用列表更新时，若当前选中项仍在可用列表中则保持不变，否则自动切到排在第一位的最高优先级体系。
   - 选中体系后依次展示：推荐开局策略（非空时）、触发的上限变阵提示（有降档时）、干员需求（固定干员 + 任选组，标出必要 / 精锐 / 本局被禁的非必要组件）、运营思路正文（非空时）。
3. **界面文案**：严格遵循 ADR-0063，只写数据与状态，不写操作引导、包号或内部 ID。

## 5. 验证

- `src/lineupModel.ts` 纯内核由 `scripts/verify_hud.mjs` 直接 import 跑行为 fixture：覆盖必需盟约 / 盟约任选组排除、必要干员 / 干员任选组排除、`bannedCharIds = null` 时的仅盟约筛选、上限缺失降档不排除（如「有叙拉古、缺谢拉格 → 降档保留」）、同梯度按预设顺序稳定排序、个人 `bannedUnits` 结合 DIY 映射解出 `bannedCharIds`、非法配置归一化。
- `cargo test --lib --manifest-path src-tauri/Cargo.toml` 校验 `Config.lineups` 默认值与原样往返。
- `pnpm docs:check`、`pnpm type`、`pnpm verify` 通过。
