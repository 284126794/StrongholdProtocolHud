/**
 * 阵容预设编辑与按本局禁用自动推荐的**纯内核**（ADR-0244）。
 *
 * 职责：
 *   1. 定义并归一化落盘在 `config.lineups` 中的预设阵容结构（`LineupPreset`）；
 *   2. 从网络旁路 `NetScene`（`bannedUnits` + `ChessResolver`）提取本席被禁干员集合；
 *   3. 按本局禁用盟约与个人禁用干员执行排除、上限缺失降档与优先级梯度排序。
 *
 * 纯内核纪律：不碰 DOM、不碰 Tauri、不读写配置，只做纯数据变换；
 * `scripts/verify_hud.mjs` 直接 import 本模块喂 fixture 验证行为。
 */

import type { ChessResolver } from "./chessIdentity";
import type { NetPlayer } from "./liveRounds";

/** 预设可选的基础优先级梯度（T0 最高，T3 最低；触发上限降档后实时梯度可继续下探 T4+） */
export const LINEUP_TIERS = ["T0", "T1", "T2", "T3"] as const;
export type LineupTier = (typeof LINEUP_TIERS)[number];

/** 单个干员需求条目 */
export interface LineupMember {
  /** 干员 id（`char_*`） */
  charId: string;
  /** 是否为必要干员：个人禁人表就绪且该干员被禁时，整套阵容直接排除 */
  required?: boolean;
  /** 是否推荐凑精锐（金卡） */
  elite?: boolean;
}

/** 任选干员组（如「能天使 / 空弦 / 灰喉 任选 1 名」） */
export interface LineupMemberGroup {
  /** 至少需要几名未被禁（1..members.length） */
  need: number;
  /** 组内可用人数不足时是否排除整套阵容（缺省 true = 必要组） */
  required?: boolean;
  /** 候选干员列表 */
  members: LineupMember[];
}

/** 盟约任选条件组（如「突袭 / 灵巧 至少 1 个可用」） */
export interface LineupBondGroup {
  /** 至少需要几个盟约未被禁（1..bondIds.length） */
  need: number;
  /** 候选盟约 id 列表（`xxxShip`） */
  bondIds: string[];
}

/** 单条上限降档规则内的条件匹配方式：any = 或（任一被禁即降一次），all = 且（全部被禁才降） */
export type LineupCeilingMatch = "any" | "all";

/** 多条上限规则同时触发时的降档合并方式：sum = 叠加（累加各条降档），max = 或/不叠加（仅取最高单条降档） */
export type LineupCeilingCombine = "sum" | "max";

/**
 * 上限变化规则（降档但不排除，ADR-0244 §2 / ADR-0246 §4）：
 *   · `match = "any"`（缺省，或）：列出的任一盟约或干员被禁即触发，全部被禁也只按本条 `drop` 降一次；
 *   · `match = "all"`（且）：列出的全部盟约与干员同时被禁才触发，按本条 `drop` 降档。
 */
export interface LineupCeilingRule {
  id: string;
  /** 该上限方案依赖的盟约 id */
  bondIds: string[];
  /** 该上限方案依赖的干员 charId */
  charIds: string[];
  /** 规则内条件的组合方式（缺省 `"any"`） */
  match?: LineupCeilingMatch;
  /** 触发时下调的梯度档数（1..4，缺省 1） */
  drop: number;
  /** 可选变阵提示（触发降档时展示，如「无谢拉格转纯叙拉古」） */
  note?: string;
}

/** 一套保存的预设阵容 */
export interface LineupPreset {
  id: string;
  name: string;
  /** 基础优先级梯度（缺省 T1） */
  tier: LineupTier;
  /** 必需可用盟约（任一被禁即排除） */
  requiredBonds: string[];
  /** 必需被禁盟约（任一未被禁即排除，如「莱塔尼亚存在且卡西米尔不存在」，ADR-0246 §3） */
  requireBannedBonds: string[];
  /** 必需被禁干员（任一未被禁即排除，ADR-0246 §3） */
  requireBannedChars: string[];
  /** 盟约任选条件组（任一组可用数 < need 即排除） */
  bondGroups: LineupBondGroup[];
  /** 阵容干员需求（其中 `required = true` 的干员被禁即排除） */
  members: LineupMember[];
  /** 任选干员组（`required !== false` 的组可用人数 < need 即排除） */
  memberGroups: LineupMemberGroup[];
  /** 上限变化规则（触发时降档，不排除） */
  ceilingRules: LineupCeilingRule[];
  /** 多条上限规则同时触发时的合并方式：`"sum"` 叠加（缺省）或 `"max"` 取最高不叠加（ADR-0246 §4） */
  ceilingCombine?: LineupCeilingCombine;
  /** 推荐开局策略 `bandId` 列表（可为空） */
  bandIds: string[];
  /** 运营思路自定义文本（多行纯文本，可为空） */
  notes: string;
}

/** 本局禁用判定上下文 */
export interface LineupBanContext {
  /** 本局被禁用的盟约 id */
  bannedBonds: readonly string[];
  /**
   * 本局本席被禁用的干员 `charId`。
   * `null` 表示当前仅读到禁用盟约、尚未拿到个人禁人表（此时只按盟约筛，不误判为 0 干员被禁）。
   */
  bannedCharIds: ReadonlySet<string> | readonly string[] | null;
}

/** 一条已触发的上限降档明细 */
export interface TriggeredCeiling {
  rule: LineupCeilingRule;
  missingBonds: string[];
  missingChars: string[];
  drop: number;
}

/** 一套预设在当前禁用上下文下的评估结果 */
export interface EvaluatedLineup {
  preset: LineupPreset;
  /** 在玩家预设列表中的原始顺序（0 起，同梯度内按它保序） */
  order: number;
  /** 是否被本局 ban 位排除 */
  excluded: boolean;
  /** 被禁用的必需盟约 id */
  blockedBonds: string[];
  /** 要求被禁但本局未被禁（仍然存在）的盟约 id */
  unbannedRequiredBanBonds: string[];
  /** 要求被禁但本局未被禁（仍然存在）的干员 charId */
  unbannedRequiredBanChars: string[];
  /** 未达标的盟约任选组下标 */
  blockedBondGroups: number[];
  /** 被禁用的必要干员 charId */
  blockedRequiredChars: string[];
  /** 未达标的必要干员任选组下标 */
  blockedMemberGroups: number[];
  /** 阵容固定名单中被禁用的非必要干员 charId（不排除，仅卡面标注） */
  bannedOptionalChars: string[];
  /** 基础梯度数值（T0=0 .. T3=3） */
  baseRank: number;
  /** 触发的上限降档总档数（>= 0） */
  totalDrop: number;
  /** 实时梯度数值（baseRank + totalDrop，越小优先级越高） */
  effectiveRank: number;
  /** 实时梯度文本（`T0` / `T1` / `T2` / `T3` / `T4`…） */
  effectiveTier: string;
  /** 已触发的上限变化规则 */
  triggeredCeilings: TriggeredCeiling[];
}

export const DEFAULT_LINEUP_TIER: LineupTier = "T1";
const MAX_CEILING_DROP = 4;
const MAX_NOTES_LEN = 2000;
const MAX_NAME_LEN = 48;

export function isLineupTier(v: unknown): v is LineupTier {
  return typeof v === "string" && (LINEUP_TIERS as readonly string[]).includes(v);
}

/** 梯度名 → 整数序（T0 = 0，越小优先级越高） */
export function tierRankOf(tier: LineupTier): number {
  const idx = LINEUP_TIERS.indexOf(tier);
  return idx >= 0 ? idx : 1;
}

/** 整数序 → 梯度显示文本（0 → `T0`，4 → `T4`） */
export function tierLabelOf(rank: number): string {
  const safe = Number.isFinite(rank) ? Math.max(0, Math.round(rank)) : 1;
  return `T${safe}`;
}

function uniqueStrings(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const s = item.trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  return Math.min(max, Math.max(min, Math.round(raw)));
}

export function normalizeLineupMembers(raw: unknown): LineupMember[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: LineupMember[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const charId = typeof o.charId === "string" ? o.charId.trim() : "";
    if (!charId || seen.has(charId)) continue;
    seen.add(charId);
    const member: LineupMember = { charId };
    if (o.required === true) member.required = true;
    if (o.elite === true) member.elite = true;
    out.push(member);
  }
  return out;
}

export function normalizeLineupBondGroups(raw: unknown): LineupBondGroup[] {
  if (!Array.isArray(raw)) return [];
  const out: LineupBondGroup[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const bondIds = uniqueStrings(o.bondIds);
    if (!bondIds.length) continue;
    const need = clampInt(o.need, 1, bondIds.length, 1);
    out.push({ need, bondIds });
  }
  return out;
}

export function normalizeLineupMemberGroups(raw: unknown): LineupMemberGroup[] {
  if (!Array.isArray(raw)) return [];
  const out: LineupMemberGroup[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const members = normalizeLineupMembers(o.members).map((m) =>
      m.elite ? { charId: m.charId, elite: true } : { charId: m.charId },
    );
    if (!members.length) continue;
    const need = clampInt(o.need, 1, members.length, 1);
    const group: LineupMemberGroup = { need, members };
    if (o.required === false) group.required = false;
    else group.required = true;
    out.push(group);
  }
  return out;
}

export function normalizeLineupCeilingRules(raw: unknown): LineupCeilingRule[] {
  if (!Array.isArray(raw)) return [];
  const out: LineupCeilingRule[] = [];
  let seq = 0;
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const bondIds = uniqueStrings(o.bondIds);
    const charIds = uniqueStrings(o.charIds);
    if (!bondIds.length && !charIds.length) continue;
    seq += 1;
    const id = typeof o.id === "string" && o.id.trim() ? o.id.trim() : `ceil_${seq}`;
    const match: LineupCeilingMatch = o.match === "all" ? "all" : "any";
    const drop = clampInt(o.drop, 1, MAX_CEILING_DROP, 1);
    const note = typeof o.note === "string" ? o.note.trim().slice(0, 120) : "";
    const rule: LineupCeilingRule = { id, bondIds, charIds, match, drop };
    if (note) rule.note = note;
    out.push(rule);
  }
  return out;
}

/** 构造一份空白预设草稿 */
export function createEmptyLineupPreset(id: string): LineupPreset {
  return {
    id,
    name: "",
    tier: DEFAULT_LINEUP_TIER,
    requiredBonds: [],
    requireBannedBonds: [],
    requireBannedChars: [],
    bondGroups: [],
    members: [],
    memberGroups: [],
    ceilingRules: [],
    ceilingCombine: "sum",
    bandIds: [],
    notes: "",
  };
}

/** 预设未手填名称时的默认命名：取前三个必需/关联盟约名拼接，否则「未命名阵容」 */
export function autoLineupName(
  preset: Pick<LineupPreset, "name" | "requiredBonds" | "bondGroups">,
  bondNameOf: (bondId: string) => string,
): string {
  const trimmed = preset.name.trim().slice(0, MAX_NAME_LEN);
  if (trimmed) return trimmed;
  const ids = [
    ...preset.requiredBonds,
    ...preset.bondGroups.flatMap((g) => g.bondIds),
  ];
  const unique = [...new Set(ids)].slice(0, 3);
  if (!unique.length) return "未命名阵容";
  return unique.map((id) => bondNameOf(id) || id).join(" · ").slice(0, MAX_NAME_LEN);
}

/** 单套预设归一化（脏字段回落默认，保证读写幂等） */
export function normalizeLineupPreset(raw: unknown, fallbackId = "lineup_1"): LineupPreset | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const id = typeof o.id === "string" && o.id.trim() ? o.id.trim() : fallbackId;
  const name = typeof o.name === "string" ? o.name.trim().slice(0, MAX_NAME_LEN) : "";
  const tier = isLineupTier(o.tier) ? o.tier : DEFAULT_LINEUP_TIER;
  const requiredBonds = uniqueStrings(o.requiredBonds);
  const reqSet = new Set(requiredBonds);
  // 同一盟约不能同时出现在必需与必禁中：以必需优先，剔除冲突项
  const requireBannedBonds = uniqueStrings(o.requireBannedBonds).filter((id) => !reqSet.has(id));
  const requireBannedChars = uniqueStrings(o.requireBannedChars);
  const bondGroups = normalizeLineupBondGroups(o.bondGroups);
  const members = normalizeLineupMembers(o.members);
  const memberGroups = normalizeLineupMemberGroups(o.memberGroups);
  const ceilingRules = normalizeLineupCeilingRules(o.ceilingRules);
  const ceilingCombine: LineupCeilingCombine = o.ceilingCombine === "max" ? "max" : "sum";
  const bandIds = uniqueStrings(o.bandIds);
  const notes =
    typeof o.notes === "string"
      ? o.notes.replace(/\r\n/g, "\n").slice(0, MAX_NOTES_LEN)
      : "";
  return {
    id,
    name: name || "未命名阵容",
    tier,
    requiredBonds,
    requireBannedBonds,
    requireBannedChars,
    bondGroups,
    members,
    memberGroups,
    ceilingRules,
    ceilingCombine,
    bandIds,
    notes,
  };
}

/** 整份 `config.lineups` 归一化（去重 id，保留玩家排定的顺序） */
export function normalizeLineupPresets(raw: unknown): LineupPreset[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: LineupPreset[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const p = normalizeLineupPreset(raw[i], `lineup_${i + 1}`);
    if (!p) continue;
    let id = p.id;
    if (seen.has(id)) {
      let suffix = 2;
      while (seen.has(`${id}_${suffix}`)) suffix += 1;
      id = `${id}_${suffix}`;
    }
    seen.add(id);
    out.push(id === p.id ? p : { ...p, id });
  }
  return out;
}

/**
 * 从网络旁路 `NetScene` 提取本席被禁干员 `charId` 集合（ADR-0244 §3.1）。
 *
 * - 当 `players` 为空、找不到本席、或本席 `bannedUnits` 为空（如匹配早期 `802` 帧）时，
 *   返回 `null` —— 表示「个人禁人表尚未就绪」，调用方此时只按禁用盟约筛选；
 * - 当本席 `bannedUnits` 非空（`300` 完整同步帧）时，通过 `ChessResolver.chessByIdent(ident, owner)`
 *   把被禁的棋子数字编号（含本席 DIY 自选槽位）统一解析为 `charId` 集合。
 */
export function bannedCharIdsFromNet(
  players: readonly Pick<NetPlayer, "index" | "bannedUnits">[] | null | undefined,
  selfIndex: number | null | undefined,
  resolver: Pick<ChessResolver, "chessByIdent">,
): Set<string> | null {
  if (!players?.length) return null;
  const target =
    (typeof selfIndex === "number" && selfIndex > 0
      ? players.find((p) => p.index === selfIndex)
      : null) ?? (players.length === 1 ? players[0] : null);
  if (!target || !target.bannedUnits?.length) return null;
  const owner = target.index > 0 ? target.index : 0;
  const set = new Set<string>();
  let totalIdents = 0;
  for (const group of target.bannedUnits) {
    for (const ident of group.chessIdentifiers ?? []) {
      totalIdents += 1;
      const entry = resolver.chessByIdent(ident, owner);
      if (entry.charId) set.add(entry.charId);
    }
  }
  // `bannedUnits` 结构在但没有任何棋子编号时，同样视作未就绪
  return totalIdents > 0 ? set : null;
}

function toCharSet(
  raw: ReadonlySet<string> | readonly string[] | null,
): ReadonlySet<string> | null {
  if (raw === null) return null;
  return raw instanceof Set ? raw : new Set(raw);
}

/** 当前禁用上下文是否已读到本局 ban 位（盟约或个人禁人表任一非空） */
export function isLineupBanReady(ctx: LineupBanContext): boolean {
  if (ctx.bannedBonds.length > 0) return true;
  if (ctx.bannedCharIds === null) return false;
  const size = "size" in ctx.bannedCharIds ? ctx.bannedCharIds.size : ctx.bannedCharIds.length;
  return size > 0;
}

/** 评估单套预设在当前禁用上下文下的可用性与实时梯度 */
export function evaluateLineup(
  preset: LineupPreset,
  ctx: LineupBanContext,
  order = 0,
): EvaluatedLineup {
  const bannedBonds = new Set(ctx.bannedBonds);
  const bannedChars = toCharSet(ctx.bannedCharIds);

  const blockedBonds = preset.requiredBonds.filter((id) => bannedBonds.has(id));
  const unbannedRequiredBanBonds = (preset.requireBannedBonds ?? []).filter(
    (id) => !bannedBonds.has(id),
  );
  const unbannedRequiredBanChars =
    bannedChars !== null
      ? (preset.requireBannedChars ?? []).filter((id) => !bannedChars.has(id))
      : [];
  const blockedBondGroups: number[] = [];
  preset.bondGroups.forEach((g, idx) => {
    if (!g.bondIds.length) return;
    const avail = g.bondIds.filter((id) => !bannedBonds.has(id)).length;
    const need = Math.min(g.bondIds.length, Math.max(1, g.need));
    if (avail < need) blockedBondGroups.push(idx);
  });

  const blockedRequiredChars: string[] = [];
  const bannedOptionalChars: string[] = [];
  if (bannedChars !== null) {
    for (const m of preset.members) {
      if (!bannedChars.has(m.charId)) continue;
      if (m.required) blockedRequiredChars.push(m.charId);
      else bannedOptionalChars.push(m.charId);
    }
  }

  const blockedMemberGroups: number[] = [];
  if (bannedChars !== null) {
    preset.memberGroups.forEach((g, idx) => {
      if (g.required === false || !g.members.length) return;
      const avail = g.members.filter((m) => !bannedChars.has(m.charId)).length;
      const need = Math.min(g.members.length, Math.max(1, g.need));
      if (avail < need) blockedMemberGroups.push(idx);
    });
  }

  const excluded =
    blockedBonds.length > 0 ||
    unbannedRequiredBanBonds.length > 0 ||
    unbannedRequiredBanChars.length > 0 ||
    blockedBondGroups.length > 0 ||
    blockedRequiredChars.length > 0 ||
    blockedMemberGroups.length > 0;

  const triggeredCeilings: TriggeredCeiling[] = [];
  let totalDrop = 0;
  if (!excluded) {
    for (const rule of preset.ceilingRules) {
      const hasBonds = rule.bondIds.length > 0;
      const hasChars = rule.charIds.length > 0;
      if (!hasBonds && !hasChars) continue;
      const missingBonds = rule.bondIds.filter((id) => bannedBonds.has(id));
      const missingChars =
        bannedChars !== null ? rule.charIds.filter((id) => bannedChars.has(id)) : [];
      const match: LineupCeilingMatch = rule.match === "all" ? "all" : "any";
      const triggered =
        match === "all"
          ? (!hasBonds || missingBonds.length === rule.bondIds.length) &&
            (!hasChars || (bannedChars !== null && missingChars.length === rule.charIds.length))
          : missingBonds.length > 0 || missingChars.length > 0;
      if (triggered) {
        const drop = clampInt(rule.drop, 1, MAX_CEILING_DROP, 1);
        triggeredCeilings.push({ rule, missingBonds, missingChars, drop });
      }
    }
    if (triggeredCeilings.length > 0) {
      const combine: LineupCeilingCombine = preset.ceilingCombine === "max" ? "max" : "sum";
      totalDrop =
        combine === "max"
          ? Math.max(...triggeredCeilings.map((tc) => tc.drop))
          : triggeredCeilings.reduce((sum, tc) => sum + tc.drop, 0);
    }
  }

  const baseRank = tierRankOf(preset.tier);
  const effectiveRank = baseRank + totalDrop;
  const effectiveTier = tierLabelOf(effectiveRank);

  return {
    preset,
    order,
    excluded,
    blockedBonds,
    unbannedRequiredBanBonds,
    unbannedRequiredBanChars,
    blockedBondGroups,
    blockedRequiredChars,
    blockedMemberGroups,
    bannedOptionalChars,
    baseRank,
    totalDrop,
    effectiveRank,
    effectiveTier,
    triggeredCeilings,
  };
}

/**
 * 评估全部预设：返回完整评估表（供编辑页展示每套状态）与筛除被 ban 后按优先级降序排列的推荐表（供实况窗下拉使用）。
 *
 * 排序规则（ADR-0244 §3.2）：
 *   1. `effectiveRank` 升序（T0 -> T1 -> T2 -> T3 -> T4…）；
 *   2. 同实时梯度内保持玩家预设的原始先后顺序 `order`。
 */
export function recommendLineups(
  presets: readonly LineupPreset[],
  ctx: LineupBanContext,
): {
  all: EvaluatedLineup[];
  available: EvaluatedLineup[];
} {
  const all = presets.map((p, idx) => evaluateLineup(p, ctx, idx));
  const available = all
    .filter((item) => !item.excluded)
    .sort((a, b) => a.effectiveRank - b.effectiveRank || a.order - b.order);
  return { all, available };
}

/**
 * 生成排除原因的简短状态摘要（如 `缺盟约：叙拉古` / `缺必要干员：拉普兰德`）。
 * 只陈述数据状态，不写操作引导（ADR-0063）。
 */
export function formatExclusionSummary(
  ev: EvaluatedLineup,
  look: {
    bondName: (bondId: string) => string;
    charName: (charId: string) => string;
  },
): string {
  if (!ev.excluded) return "";
  const parts: string[] = [];
  if (ev.blockedBonds.length) {
    parts.push(`禁盟约 ${ev.blockedBonds.map((id) => look.bondName(id) || id).join("、")}`);
  }
  if (ev.unbannedRequiredBanBonds.length) {
    parts.push(`未禁盟约 ${ev.unbannedRequiredBanBonds.map((id) => look.bondName(id) || id).join("、")}`);
  }
  if (ev.unbannedRequiredBanChars.length) {
    parts.push(`未禁干员 ${ev.unbannedRequiredBanChars.map((id) => look.charName(id) || id).join("、")}`);
  }
  if (ev.blockedBondGroups.length) {
    const labels = ev.blockedBondGroups.map((idx) => {
      const g = ev.preset.bondGroups[idx];
      if (!g) return "";
      return `${g.bondIds.map((id) => look.bondName(id) || id).join("/")} 不足${g.need}`;
    }).filter(Boolean);
    if (labels.length) parts.push(`盟约组 ${labels.join("；")}`);
  }
  if (ev.blockedRequiredChars.length) {
    parts.push(`禁干员 ${ev.blockedRequiredChars.map((id) => look.charName(id) || id).join("、")}`);
  }
  if (ev.blockedMemberGroups.length) {
    const labels = ev.blockedMemberGroups.map((idx) => {
      const g = ev.preset.memberGroups[idx];
      if (!g) return "";
      return `${g.members.map((m) => look.charName(m.charId) || m.charId).join("/")} 不足${g.need}`;
    }).filter(Boolean);
    if (labels.length) parts.push(`任选组 ${labels.join("；")}`);
  }
  return parts.join(" · ");
}

/**
 * 生成单条触发的上限降档摘要（如 `缺谢拉格（-1档）：无谢拉格转纯叙拉古`）。
 */
export function formatTriggeredCeiling(
  tc: TriggeredCeiling,
  look: {
    bondName: (bondId: string) => string;
    charName: (charId: string) => string;
  },
): string {
  const missing = [
    ...tc.missingBonds.map((id) => look.bondName(id) || id),
    ...tc.missingChars.map((id) => look.charName(id) || id),
  ];
  const isAllMulti = tc.rule.match === "all" && missing.length > 1;
  const prefix = isAllMulti ? "同缺" : "缺";
  const sep = isAllMulti ? "+" : "、";
  const head = missing.length ? `${prefix} ${missing.join(sep)}（-${tc.drop}档）` : `-${tc.drop}档`;
  return tc.rule.note ? `${head} · ${tc.rule.note}` : head;
}
