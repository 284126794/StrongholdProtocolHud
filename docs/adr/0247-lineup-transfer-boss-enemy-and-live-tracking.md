# ADR-0247：阵容预设导入导出、首领与特训条件、实况窗追牌与商店高亮

> **决定**：围绕预设阵容全链路补齐三项纯前端能力（不改动 Rust 内存或抓包边界）：① 预设阵容支持整份 JSON 文件与单套/整份文本分享码（`SPH-LU1:`）的导入与导出，导入提供「追加合并」与「覆盖全部」两档并做完整归一化；② 阵容准入与上限降档规则接入「本局最终领袖」与「本局 3 类随机特训敌人」（不暴露 15 回合前未揭示的隐藏首领），在 Ban 选 / 选策略阶段即可与 Ban 位一并参与筛选与降档；③ 实况窗「阵容推荐」卡片接入现有 500 ms 场上/备战区快照与商店刷新流水（ADR-0107 / ADR-0232），实时标注每名目标干员的持有/精锐状态、任选组进度，以及当前备战商店正好刷出的目标干员。

## 1. 预设导入 / 导出（`src/lineupModel.ts` + `LineupTab.vue`）

1. **传输格式**：
   - JSON 信封：`{ format: "sph-lineups", version: 1, lineups: LineupPreset[] }`；
   - 文本分享码：`SPH-LU1:` 前缀接 UTF-8 JSON 的 Base64URL 编码（可承载单套或整份预设，解析时自动忽略社交软件插入的空白与换行）；
   - 解析器 `parseLineupsImport(raw)` 同时兼容分享码、信封 JSON、预设数组 JSON 及单套预设对象 JSON，并统一经 `normalizeLineupPresets` 清洗校验，避免脏字段落盘。
2. **合并策略（`mergeImportedLineups`）**：
   - **追加合并（`merge`）**：保留现有预设及其顺序，导入项追加在后；若 ID 与现有预设碰撞，自动生成唯一后缀，不覆盖已有预设。
   - **覆盖全部（`replace`）**：先经界面两步确认后整份替换。
3. **入口**：信息窗「阵容编辑」工具栏提供「导入 / 导出」展开面板（支持选择本地 JSON 文件、粘贴分享码/JSON、下载 JSON、复制 JSON / 分享码），单套卡片头部提供「分享」一键复制单套分享码。

## 2. 本局首领与 3 类特训敌人条件（`src/lineupModel.ts` + `LineupTab.vue` + `HudApp.vue`）

1. **信息边界**：
   - 可选首领仅列数据中的**最终领袖**（`!isHidingBoss`），不接入第 15 回合才揭示的隐藏首领（遵循 ADR-0093）；
   - 可选特训类型仅列随机池中的特训类型（`involveRandom = true`，排除每局固定出现的 `SPECIAL` 特异）。
2. **准入排除与上限降档**：
   - `LineupPreset` 新增 `avoidBossIds: string[]`（忌遇首领）与 `avoidEnemyTypes: string[]`（忌遇特训），本局首领或 3 类特训命中任一项即判为排除（排除摘要写 `忌首领 X` / `忌特训 Y`）；
   - `LineupCeilingRule` 新增可选 `bossIds?: string[]` 与 `enemyTypes?: string[]`，与既有 `bondIds` / `charIds` 统一受 `match`（`any` 任一 / `all` 全部）与 `ceilingCombine`（`sum` 叠加 / `max` 不叠加）支配；在 `match = "all"` 下，由于每局只有 1 名最终领袖，`bossIds` 非空时命中任一所选首领即满足首领子句，`enemyTypes` 须全部出现在本局 3 类特训中。
3. **就绪与向后兼容**：旧预设缺省 `avoidBossIds = []`、`avoidEnemyTypes = []`；Ban 选阶段 `802` / 内存数据中心已同时提供 10 条禁用盟约、本局首领与 3 类特训，条件实时生效。

## 3. 实况窗追牌与商店出货高亮（`src/lineupModel.ts` + `HudApp.vue`）

1. **数据源（零新增内存偏移、零 OCR）**：
   - **我方场上 + 备战区**：取自实时 `live.records.players[self].chess`（若瞬时空则退最新回合 `rounds[last].chess`），仅统计 `kind === 0`（干员）并经 `liveMatchChessResolver.chessById` 解出 `charId`（覆盖自选位）与 `golden`（初始 / 精锐），按 `posKnown && pos <= 0` 统计备战区与场上数量。
   - **当前商店在售货物**：取自 `live.records.shopRefreshes` 最新一版，仅在**备战阶段**（`state = 2 / 3 / 103`）且该版 `round === currentRound` 时视作在售，并扣除同一 `(round, seq)` 在 `shopBuys` 中已被买走的槽位，再经 `chessByIdent` 解出仍在架上的干员 `charId`、份数与价格。
2. **状态分级（`trackLineupProgress`）**：
   - 需求未标精锐：已持有任意张（场上或备战）→ `done`（完成）；0 张 → `missing`（待抓）；
   - 需求标了精锐（`elite: true`）：已持精锐 → `done`；仅持初始态 → `partial`（待凑精锐，记当前初始张数）；0 张 → `missing`；
   - 干员任选组：统计组内已持有成员数 `got` 与达标标记 `done = got >= need`；
   - **商店出货高亮（`inShop`）**：仅当干员未被禁、且仍处于需要抓取状态（固定干员 `missing`/`partial`，或任选组未达标成员 / 标精锐的 `partial` 成员）且当前备战商店架上存在该干员时点亮「店」标，已成型成员不误闪。
3. **退化与文案边界**：未进局或内存暂停读取时（无 `records`），自动退回普通静态需求展示；所有可见文案遵循 ADR-0063，只显示状态、进度数字与在售标记。

## 4. 验证

- `scripts/verify_hud.mjs` 直接 import `src/lineupModel.ts` 跑行为 fixture：覆盖 JSON / `SPH-LU1:` 分享码编解码往返、合并去重与覆盖、坏输入拦截、忌遇首领/特训排除、上限规则首领/特训 `any`/`all` 组合、场上/备战/精锐追牌状态、任选组凑齐判定，以及备战商店扣除已买槽位与非备战阶段不误亮。
- 无头 Chromium 端到端验证实况窗追牌高亮与商店「店」标、信息窗导入导出与首领/特训编辑界面；`pnpm docs:check`、`pnpm type`、`pnpm verify`、`pnpm build` 全部通过。
