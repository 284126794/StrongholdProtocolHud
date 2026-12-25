# ADR-0248：阵容新增「道中抓卡」干员设置与商店抓取提醒

> **决定**：`LineupPreset` 新增单一轻量字段 `transitMembers: LineupMember[]`（道中抓卡，不再细分前/中期）。道中抓卡**不参与最终阵容的准入排除与成型计数**，但在对局中同步接入 500 ms 场上/备战区持仓与当前备战商店流水：未禁且尚未达成目标的道中抓卡出现在当前备战商店时同样青绿高亮并标「店」提醒抓取，已持有标 `✓`（标 `精` 且仅持初始态时标 `×N` 并继续提醒）。

## 1. 背景与定位

卫戍协议中很多体系在道中过渡阶段需要抓取不进入最终 8~9 人阵容的功能/打工/经济干员（例如前期低阶叠层卡、投资人或稳血打工卡）。此前这些干员若放进最终 `members` 会与成型名单混在一起并拉偏完成计数，若只写在文字备注里则无法享受实况窗的备战商店出货提醒。

本次以单一「道中抓卡」栏目补齐这一环节，保持配置轻量、不再切分前中期。

## 2. 数据与评估口径（`src/lineupModel.ts`）

1. **数据结构**：
   - `LineupPreset.transitMembers: LineupMember[]`（缺省 `[]`，旧配置与旧分享码完全兼容），仅保留 `charId` 与可选 `elite?: boolean`（归一化时忽略 `required`，不作为排除条件）。
   - `KNOWN_PRESET_KEYS` 纳入 `transitMembers`，自动随 JSON 导出与 `SPH-LU1:` 分享码无损往返。
2. **评估与排除边界**：
   - `evaluateLineup` 不因 `transitMembers` 被禁而排除整套阵容；本局禁用时仅在卡片上标 `禁`，并在追踪阶段关闭其商店高亮。
3. **追牌与商店提醒（`trackLineupProgress`）**：
   - `LineupProgress` 新增 `transit: Record<string, LineupMemberTrack>` 与 `transitShopHitCount: number`；
   - 最终阵容完成度 `doneCount / totalCount` 仍**只统计**最终 `members` 与 `memberGroups`，不被道中抓卡污染；
   - 每名 `transitMembers` 成员沿用同一套 `owned / partial / missing` 与 `inShop` 规则（仅备战阶段且当前回合未买槽位才点亮 `店`，已持有/已精锐或被禁时不亮）。

## 3. 界面边界

1. **信息窗「阵容编辑」（`LineupTab.vue`）**：
   - 干员需求块内、数据集干员池上方新增「道中抓卡（不参与最终阵容，商店提醒抓取）」子卡，支持点「选道中干员」从下方干员池增删成员，并可切换可选 `精`（目标精锐）标记；
   - 列表态卡片在「干员」行下方按需展示「道中」行（非空时渲染），本局禁用时同步标 `禁`。
2. **桌面实况窗「阵容推荐」（`HudApp.vue`）**：
   - 选中体系若配置了 `transitMembers`，在「干员」行下方渲染「道中」行；有道中抓卡出现在当前备战商店时，行头显示 `店 N`、对应干员卡青绿高亮并标 `店`，已持有标 `✓`，目标精锐仅持初始态时标 `×N`；悬停展示场上/备战持仓与商店在售价格/张数/冻结状态。
3. **文案规范**：严格遵循 ADR-0063，只展示状态与数据。

## 4. 验证

- `scripts/verify_hud.mjs` 补齐纯内核 fixture（道中抓卡被禁不排除阵容、不计入最终成型进度、备战商店命中亮 `店`、已持有/被禁/作战期不亮、JSON 与分享码往返）及 UI 接线与 ADR-0063 静态检查。
- 无头 Chromium 实测实况窗「道中」行商店高亮、编辑页「选道中干员」交互；`pnpm docs:check`、`pnpm type`、`pnpm verify`、`pnpm build` 全部通过。
