<script setup lang="ts">
/**
 * 阵容窗「阵容编辑」页（ADR-0244、0262）：
 *   · 列表态：展示已保存的预设阵容（顺序可上移 / 下移、复制、编辑、两步删除），
 *     对局已识别禁用信息时同步标出每套阵容的本局状态（可用 / 降档 / 加减分 / 已排除）；
 *   · 编辑态：设置名称、优先级梯度或分数、必需盟约与盟约任选组、
 *     干员需求与干员任选组、道中抓卡、装备需求、上限变化降档规则、推荐开局策略与运营思路文本。
 *
 * 文案遵循 ADR-0063：只保留状态与数据标签，不写操作引导或内部 ID。
 */
import { computed, ref, watch } from "vue";
import type { Band, Bond, ChessesFile } from "@kit/dataTypes";
import { bondEffectText, bondGroupOf, bondsInDisplayOrder } from "@kit/bondModel";
import { hasHudIcon, bondGlyphTransform } from "../autochessUiIcons";
import { filterChessRows, groupChess, TIER_ROMAN, type ChessCharRow } from "../chessDex";
import {
  autoLineupName,
  createEmptyLineupPreset,
  encodeLineupShareCode,
  exportLineupsJson,
  formatExclusionSummary,
  formatLineupChanges,
  formatLineupPenalty,
  LINEUP_POINTS_PER_TIER,
  LINEUP_TIERS,
  parseLineupsImport,
  tierScoreOf,
  type EvaluatedLineup,
  type LineupBondGroup,
  type LineupCeilingCombine,
  type LineupCeilingMatch,
  type LineupCeilingRule,
  type LineupMember,
  type LineupMemberGroup,
  type LineupPreset,
  type LineupTier,
} from "../lineupModel";
import type { EnemyTypeOption } from "../hudModel";
import { equipSlotsOf } from "../hudRecords";
import BandIcon from "./BandIcon.vue";
import HudIcon from "./HudIcon.vue";

export interface LineupBossOption {
  bossId: string;
  enemyId: string;
  name: string;
}

const props = defineProps<{
  lineups: readonly LineupPreset[];
  evaluated: readonly EvaluatedLineup[];
  scoreMode: boolean;
  banReady: boolean;
  bannedBonds: readonly string[];
  bannedCharIds: ReadonlySet<string> | null;
  liveBossId?: string | null;
  liveEnemyTypes?: readonly string[];
  bonds: readonly Bond[];
  chesses: ChessesFile | null;
  bands: readonly Band[];
  bossOptions?: readonly LineupBossOption[];
  enemyTypeOptions?: readonly EnemyTypeOption[];
  transferOpen?: boolean;
  /** 父级工具栏控制的编辑草稿（null = 列表态） */
  draft: LineupPreset | null;
}>();

const emit = defineEmits<{
  edit: [preset: LineupPreset];
  create: [];
  duplicate: [preset: LineupPreset];
  move: [index: number, delta: -1 | 1];
  remove: [id: string];
  save: [preset: LineupPreset];
  cancel: [];
  closeTransfer: [];
  importLineups: [lineups: LineupPreset[], mode: "merge" | "replace"];
}>();

const badAvatars = ref<Set<string>>(new Set());
function markAvatarBad(charId: string) {
  const next = new Set(badAvatars.value);
  next.add(charId);
  badAvatars.value = next;
}

const confirmRemoveId = ref<string | null>(null);
const expandedIds = ref(new Set<string>());
watch(
  () => props.lineups,
  (lineups) => {
    confirmRemoveId.value = null;
    if (!expandedIds.value.size) return;
    const remaining = new Set(lineups.map((p) => p.id));
    for (const id of expandedIds.value) {
      if (!remaining.has(id)) expandedIds.value.delete(id);
    }
  },
);

/** 按核心 → 附加（含特殊）排序后的盟约表 */
const orderedBonds = computed(() => bondsInDisplayOrder([...props.bonds]));
const coreBonds = computed(() => orderedBonds.value.filter((b) => bondGroupOf(b) === "core"));
const extraBonds = computed(() => orderedBonds.value.filter((b) => bondGroupOf(b) !== "core"));
const bondMap = computed(() => new Map(props.bonds.map((b) => [b.bondId, b])));

/** 棋子数据集里的全部干员（144 名） */
const chessRows = computed(() => groupChess(props.chesses?.charChesses ?? []));
const charMap = computed(() => new Map(chessRows.value.map((r) => [r.charId, r])));
const bandMap = computed(() => new Map(props.bands.map((b) => [b.bandId, b])));
const bossOptList = computed(() => props.bossOptions ?? []);
const enemyTypeOptList = computed(() => props.enemyTypeOptions ?? []);
const bossNameMap = computed(() => new Map(bossOptList.value.map((b) => [b.bossId, b.name])));
const enemyTypeMap = computed(() => new Map(enemyTypeOptList.value.map((t) => [t.type, t])));

function bossNameOf(bossId: string): string {
  return bossNameMap.value.get(bossId) ?? bossId;
}

function enemyTypeNameOf(type: string): string {
  return enemyTypeMap.value.get(type)?.short ?? type;
}

function isBossLive(bossId: string): boolean {
  return Boolean(props.liveBossId && props.liveBossId === bossId);
}

function isEnemyTypeLive(type: string): boolean {
  return Boolean(props.liveEnemyTypes?.includes(type));
}

function bondNameOf(bondId: string): string {
  return bondMap.value.get(bondId)?.name ?? bondId;
}

function bondIconOf(bondId: string): string {
  return bondMap.value.get(bondId)?.iconId ?? "";
}

function bondTipOf(bondId: string): string {
  const b = bondMap.value.get(bondId);
  if (!b) return bondId;
  const eff = bondEffectText(b);
  return eff ? `${b.name}\n${eff}` : b.name;
}

function charNameOf(charId: string): string {
  return charMap.value.get(charId)?.charName ?? charId;
}

function charTierOf(charId: string): number {
  return charMap.value.get(charId)?.tiers[0] ?? 0;
}

function charInitial(name: string): string {
  return (name || "?").slice(0, 1);
}

function cleanBandDesc(desc: string | null | undefined): string {
  if (!desc) return "";
  return desc
    .replace(/\\n/g, "\n")
    .replace(/<\/>|<\$[^>]*>|<@[^>]*>/g, "")
    .trim();
}

function bandTipOf(band: Band): string {
  const desc = cleanBandDesc(band.effectDesc || band.bandDesc);
  const head = `${band.bandName} · 生命 ${band.totalHp}`;
  return desc ? `${head}\n${desc}` : head;
}

const nameLookup = {
  bondName: bondNameOf,
  charName: charNameOf,
  bossName: bossNameOf,
  enemyTypeName: enemyTypeNameOf,
};

const lineupCards = computed(() => {
  const evalById = new Map(props.evaluated.map((e) => [e.preset.id, e]));
  return props.lineups.map((p) => {
    const ev = props.banReady ? evalById.get(p.id) : undefined;
    const drop = ev && !ev.excluded ? (props.scoreMode ? ev.totalPenalty : ev.totalDrop) : 0;
    const changes = ev && !ev.excluded && expandedIds.value.has(p.id)
      ? formatLineupChanges(ev, nameLookup, props.scoreMode)
      : [];
    return { p, ev, drop, changes };
  });
});

function ceilingRuleSummary(r: LineupCeilingRule): string {
  const missing = [...r.bondIds.map(bondNameOf), ...r.charIds.map(charNameOf)];
  const encountered = [
    ...(r.bossIds ?? []).map(bossNameOf),
    ...(r.enemyTypes ?? []).map(enemyTypeNameOf),
  ];
  const isAll = r.match === "all";
  const segs: string[] = [];
  if (missing.length) {
    const allMulti = isAll && missing.length > 1;
    segs.push(`${allMulti ? "同缺" : "任缺"} ${missing.join(allMulti ? " + " : " / ")}`);
  }
  if (encountered.length) {
    const allMulti = isAll && encountered.length > 1;
    segs.push(`${allMulti ? "同遇" : "遇"} ${encountered.join(allMulti ? " + " : " / ")}`);
  }
  const change = props.scoreMode
    ? formatLineupPenalty(r.penalty ?? r.drop * LINEUP_POINTS_PER_TIER)
    : `-${r.drop}档`;
  const head = `${segs.join(" · ")} → ${change}`;
  return r.note ? `${head}（${r.note}）` : head;
}

// ── 预设导入 / 导出与单套分享（ADR-0247 §1） ──
const importText = ref("");
const transferNotice = ref("");
const confirmReplaceImport = ref(false);
const copiedShareId = ref<string | null>(null);
const fileInputRef = ref<HTMLInputElement | null>(null);

const parsedImport = computed(() => {
  if (!importText.value.trim()) return null;
  return parseLineupsImport(importText.value);
});

watch(importText, () => {
  confirmReplaceImport.value = false;
});

watch(
  () => props.transferOpen,
  (open) => {
    if (!open) {
      confirmReplaceImport.value = false;
      transferNotice.value = "";
    }
  },
);

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }
}

function flashTransferNotice(msg: string) {
  transferNotice.value = msg;
  window.setTimeout(() => {
    if (transferNotice.value === msg) transferNotice.value = "";
  }, 2200);
}

async function shareSinglePreset(preset: LineupPreset) {
  const ok = await copyText(encodeLineupShareCode([preset]));
  if (!ok) {
    flashTransferNotice("复制失败");
    return;
  }
  copiedShareId.value = preset.id;
  window.setTimeout(() => {
    if (copiedShareId.value === preset.id) copiedShareId.value = null;
  }, 1500);
}

async function copyAllJson() {
  if (!props.lineups.length) return;
  const ok = await copyText(exportLineupsJson(props.lineups));
  flashTransferNotice(ok ? `已复制 ${props.lineups.length} 套 JSON` : "复制失败");
}

async function copyAllShareCode() {
  if (!props.lineups.length) return;
  const ok = await copyText(encodeLineupShareCode(props.lineups));
  flashTransferNotice(ok ? `已复制 ${props.lineups.length} 套分享码` : "复制失败");
}

function downloadAllJson() {
  if (!props.lineups.length) return;
  const blob = new Blob([exportLineupsJson(props.lineups)], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "stronghold-lineups.json";
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  flashTransferNotice(`已导出 ${props.lineups.length} 套 JSON`);
}

function triggerFileImport() {
  fileInputRef.value?.click();
}

function onImportFileChange(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file) return;
  void file.text().then((txt) => {
    importText.value = txt;
  });
}

function applyImport(mode: "merge" | "replace") {
  const res = parsedImport.value;
  if (!res || !res.ok) return;
  if (mode === "replace" && props.lineups.length > 0 && !confirmReplaceImport.value) {
    confirmReplaceImport.value = true;
    return;
  }
  emit("importLineups", res.lineups, mode);
  const n = res.lineups.length;
  importText.value = "";
  confirmReplaceImport.value = false;
  flashTransferNotice(mode === "merge" ? `已合并导入 ${n} 套` : `已覆盖导入 ${n} 套`);
}

function isBondBanned(bondId: string): boolean {
  return props.banReady && props.bannedBonds.includes(bondId);
}

function isCharBanned(charId: string): boolean {
  return Boolean(props.banReady && props.bannedCharIds?.has(charId));
}

// ── 编辑态本地副本 ──
const form = ref<LineupPreset>(createEmptyLineupPreset("draft"));

// 通用装备和各类成员共用一份归属列表，编辑和展开预设时都按这个顺序显示。
function equipmentOwners(p: LineupPreset) {
  return [
    { label: "通用装备", target: p },
    ...p.members.map((m) => ({ label: `固定 · ${charNameOf(m.charId)}`, target: m })),
    ...p.memberGroups.flatMap((g, i) =>
      g.members.map((m) => ({ label: `任选 #${i + 1} · ${charNameOf(m.charId)}`, target: m })),
    ),
    ...p.transitMembers.map((m) => ({ label: `道中 · ${charNameOf(m.charId)}`, target: m })),
  ];
}

const equipmentById = computed(() => {
  const pool = new Map<string, { name: string; tier: number; permanent: boolean }>();
  // 普通和金色共用 charId，也有仅金色的装备。
  for (const item of props.chesses?.trapChesses ?? []) {
    if (!item.charId || !item.charName || pool.has(item.charId)) continue;
    pool.set(item.charId, { name: item.charName, tier: item.tier ?? 0, permanent: item.trapDuration !== 0 });
  }
  return pool;
});
const equipmentQuery = ref("");
const filteredEquipment = computed(() => {
  const keyword = equipmentQuery.value.trim().toLowerCase();
  return [...equipmentById.value]
    .filter(([, item]) => item.name.toLowerCase().includes(keyword))
    .sort(([, a], [, b]) => a.tier - b.tier);
});
const draftOwners = computed(() => equipmentOwners(form.value));
const equipmentOwnerIndex = ref(0);
// 成员删除或组号变化时跟随原对象。同名干员出现在不同组里也各自配装。
watch(draftOwners, (owners, previous) => {
  const selected = previous[equipmentOwnerIndex.value]?.target;
  equipmentOwnerIndex.value = Math.max(0, owners.findIndex((o) => o.target === selected));
});
const equipmentTarget = computed(() => draftOwners.value[equipmentOwnerIndex.value].target);
const pickedEquipment = computed(() => new Set(equipmentTarget.value.equipment?.map((e) => e.itemId)));
const equipmentSlotWarning = computed(() => {
  const target = equipmentTarget.value;
  if (!("charId" in target)) return "";
  const slots = equipSlotsOf(target.charId);
  const count = target.equipment?.filter((e) => e.priority && equipmentById.value.get(e.itemId)?.permanent).length ?? 0;
  return count > slots ? `优先 ${count} 件 · 装备栏 ${slots} 格` : "";
});

function toggleEquipment(itemId: string) {
  const target = equipmentTarget.value;
  const items = (target.equipment ??= []);
  const index = items.findIndex((e) => e.itemId === itemId);
  if (index < 0) items.push({ itemId });
  else items.splice(index, 1);
  if (!items.length) delete target.equipment;
}

interface ScoreLimit {
  key: string;
  label: string;
  group?: LineupBondGroup | LineupMemberGroup;
}

// 只列已选限制。任选组的分值跟随组对象，删除前一组不会改变后一组的分值。
const scoreLimits = computed(() => {
  const p = form.value;
  const rows: ScoreLimit[] = [
    ...p.requiredBonds.map((id) => ({ key: `requiredBonds:${id}`, label: `必需盟约被禁 · ${bondNameOf(id)}` })),
    ...p.requireBannedBonds.map((id) => ({ key: `requireBannedBonds:${id}`, label: `必禁盟约未禁 · ${bondNameOf(id)}` })),
    ...p.requireBannedChars.map((id) => ({ key: `requireBannedChars:${id}`, label: `必禁干员未禁 · ${charNameOf(id)}` })),
    ...p.avoidBossIds.map((id) => ({ key: `avoidBossIds:${id}`, label: `遇到首领 · ${bossNameOf(id)}` })),
    ...p.avoidEnemyTypes.map((id) => ({ key: `avoidEnemyTypes:${id}`, label: `遇到特训 · ${enemyTypeNameOf(id)}` })),
  ];
  for (const m of p.members) {
    if (m.required) rows.push({ key: `members:${m.charId}`, label: `必要干员被禁 · ${charNameOf(m.charId)}` });
  }
  p.bondGroups.forEach((group, i) => {
    if (!group.bondIds.length) return;
    rows.push({
      key: `bondGroups:${i}`,
      label: `盟约任选组 #${i + 1} · ${group.bondIds.map(bondNameOf).join("/")} 少于${group.need}个`,
      group,
    });
  });
  p.memberGroups.forEach((group, i) => {
    if (group.required === false || !group.members.length) return;
    rows.push({
      key: `memberGroups:${i}`,
      label: `干员任选组 #${i + 1} · ${group.members.map((m) => charNameOf(m.charId)).join("/")} 少于${group.need}人`,
      group,
    });
  });
  return rows.map((row) => ({
    ...row,
    penalty: row.group ? row.group.penalty : p.penalties?.[row.key],
  }));
});

function setLimitPenalty(limit: ScoreLimit, penalty?: number) {
  if (limit.group) limit.group.penalty = penalty;
  else if (penalty === undefined) delete form.value.penalties?.[limit.key];
  else (form.value.penalties ??= {})[limit.key] = penalty;
}

// 在梯度制下反选条件或取消必要时也清掉旧分值。
watch(scoreLimits, (current, previous) => {
  const active = new Set(current.map((item) => item.group ?? item.key));
  for (const item of previous) {
    if (item.penalty !== undefined && !active.has(item.group ?? item.key)) setLimitPenalty(item);
  }
});

// 编辑时用 -0 保留加分方向，继续输入时仍按加分处理。
function penaltySign(penalty = 0) {
  return penalty < 0 || Object.is(penalty, -0) ? -1 : 1;
}

// 清空时保留输入框，失焦后显示默认分值。上限的默认扣分跟随档数。
const blankPenaltyKey = ref("");
function scoreInput(event: Event, key?: string, penalty?: number, drop?: number): number | undefined {
  const input = event.target as HTMLInputElement;
  if (key) blankPenaltyKey.value = input.value ? "" : key;
  const sign = penaltySign(penalty);
  if (!input.value) {
    if (!key || (drop !== undefined && sign > 0)) return undefined;
    return sign * (drop ?? 1) * LINEUP_POINTS_PER_TIER;
  }
  const value = Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.round(input.valueAsNumber)));
  if (input.value !== String(value)) input.value = String(value);
  return sign * value;
}

/**
 * 当前干员池点击的目标去向：
 *   - `{ kind: "main" }` → 阵容固定干员 `form.members`
 *   - `{ kind: "transit" }` → 道中抓卡 `form.transitMembers`
 *   - `{ kind: "group", index }` → 第 `index` 个干员任选组
 *   - `{ kind: "ceiling", index }` → 第 `index` 条上限变化规则的 `charIds`
 *   - `{ kind: "requireBanned" }` → 必禁干员 `form.requireBannedChars`
 */
type OpPickTarget =
  | { kind: "main" }
  | { kind: "transit" }
  | { kind: "group"; index: number }
  | { kind: "ceiling"; index: number }
  | { kind: "requireBanned" };

const opTarget = ref<OpPickTarget>({ kind: "main" });
const opPool = ref<HTMLDetailsElement | null>(null);
function selectOperators(target: OpPickTarget) {
  opTarget.value = target;
  if (!opPool.value) return;
  opPool.value.open = true;
  opPool.value.scrollIntoView({ block: "nearest" });
}

const opQuery = ref("");
const opTier = ref(0);
const opCoreFilter = ref<string[]>([]);
const opAddFilter = ref<string[]>([]);
const opNoCore = ref(false);
const opFilterGroup = ref<"" | "tier" | "core" | "add">("");

const bandQuery = ref("");

watch(
  () => props.draft,
  (d) => {
    if (!d) return;
    form.value = JSON.parse(JSON.stringify(d)) as LineupPreset;
    blankPenaltyKey.value = "";
    if (!Array.isArray(form.value.avoidBossIds)) form.value.avoidBossIds = [];
    if (!Array.isArray(form.value.avoidEnemyTypes)) form.value.avoidEnemyTypes = [];
    opTarget.value = { kind: "main" };
    opQuery.value = "";
    opTier.value = 0;
    opCoreFilter.value = [];
    opAddFilter.value = [];
    opNoCore.value = false;
    opFilterGroup.value = "";
    equipmentQuery.value = "";
    equipmentOwnerIndex.value = 0;
    bandQuery.value = "";
  },
  { immediate: true },
);

const autoNamePlaceholder = computed(() =>
  autoLineupName(
    {
      name: "",
      requiredBonds: form.value.requiredBonds,
      bondGroups: form.value.bondGroups,
    },
    bondNameOf,
  ),
);

function setTier(t: LineupTier) {
  form.value.tier = t;
}

function toggleRequiredBond(bondId: string) {
  const idx = form.value.requiredBonds.indexOf(bondId);
  if (idx >= 0) {
    form.value.requiredBonds.splice(idx, 1);
  } else {
    form.value.requiredBonds.push(bondId);
    // 同一盟约不能既要求存在又要求被禁，自动移出必禁集
    const banIdx = form.value.requireBannedBonds.indexOf(bondId);
    if (banIdx >= 0) form.value.requireBannedBonds.splice(banIdx, 1);
  }
}

function toggleRequireBannedBond(bondId: string) {
  const idx = form.value.requireBannedBonds.indexOf(bondId);
  if (idx >= 0) {
    form.value.requireBannedBonds.splice(idx, 1);
  } else {
    form.value.requireBannedBonds.push(bondId);
    const reqIdx = form.value.requiredBonds.indexOf(bondId);
    if (reqIdx >= 0) form.value.requiredBonds.splice(reqIdx, 1);
  }
}

function removeRequireBannedChar(charId: string) {
  form.value.requireBannedChars = form.value.requireBannedChars.filter((id) => id !== charId);
}

function toggleAvoidBoss(bossId: string) {
  const idx = form.value.avoidBossIds.indexOf(bossId);
  if (idx >= 0) form.value.avoidBossIds.splice(idx, 1);
  else form.value.avoidBossIds.push(bossId);
}

function toggleAvoidEnemyType(type: string) {
  const idx = form.value.avoidEnemyTypes.indexOf(type);
  if (idx >= 0) form.value.avoidEnemyTypes.splice(idx, 1);
  else form.value.avoidEnemyTypes.push(type);
}

// ── 盟约任选组 ──
function addBondGroup() {
  form.value.bondGroups.push({ need: 1, bondIds: [] });
}

function removeBondGroup(index: number) {
  form.value.bondGroups.splice(index, 1);
}

function toggleBondInGroup(groupIndex: number, bondId: string) {
  const g = form.value.bondGroups[groupIndex];
  if (!g) return;
  const idx = g.bondIds.indexOf(bondId);
  if (idx >= 0) g.bondIds.splice(idx, 1);
  else g.bondIds.push(bondId);
  g.need = Math.max(1, Math.min(Math.max(1, g.bondIds.length), g.need));
}

function shiftBondGroupNeed(groupIndex: number, delta: number) {
  const g = form.value.bondGroups[groupIndex];
  if (!g) return;
  const max = Math.max(1, g.bondIds.length);
  g.need = Math.min(max, Math.max(1, g.need + delta));
}

// ── 固定干员与干员任选组 ──
function toggleMemberRequired(m: LineupMember) {
  m.required = !m.required;
}

function toggleMemberElite(m: LineupMember) {
  m.elite = !m.elite;
}

function removeMainMember(charId: string) {
  form.value.members = form.value.members.filter((m) => m.charId !== charId);
}

function addMemberGroup() {
  form.value.memberGroups.push({ need: 1, required: true, members: [] });
  selectOperators({ kind: "group", index: form.value.memberGroups.length - 1 });
}

function removeMemberGroup(index: number) {
  form.value.memberGroups.splice(index, 1);
  if (opTarget.value.kind === "group") {
    opTarget.value = { kind: "main" };
  }
}

function shiftMemberGroupNeed(index: number, delta: number) {
  const g = form.value.memberGroups[index];
  if (!g) return;
  const max = Math.max(1, g.members.length);
  g.need = Math.min(max, Math.max(1, g.need + delta));
}

function removeGroupMember(groupIndex: number, charId: string) {
  const g = form.value.memberGroups[groupIndex];
  if (!g) return;
  g.members = g.members.filter((m) => m.charId !== charId);
  g.need = Math.min(Math.max(1, g.members.length), Math.max(1, g.need));
}

// ── 上限变化规则 ──
let ceilSeq = 0;
function addCeilingRule() {
  ceilSeq += 1;
  const rule: LineupCeilingRule = {
    id: `ceil_${Date.now().toString(36)}_${ceilSeq}`,
    bondIds: [],
    charIds: [],
    match: "any",
    drop: 1,
    note: "",
  };
  form.value.ceilingRules.push(rule);
}

function setCeilingRuleMatch(index: number, match: LineupCeilingMatch) {
  const r = form.value.ceilingRules[index];
  if (!r) return;
  r.match = match;
}

function setCeilingCombine(mode: LineupCeilingCombine) {
  form.value.ceilingCombine = mode;
}

function removeCeilingRule(index: number) {
  form.value.ceilingRules.splice(index, 1);
  if (opTarget.value.kind === "ceiling") {
    opTarget.value = { kind: "main" };
  }
}

function toggleCeilingBond(index: number, bondId: string) {
  const r = form.value.ceilingRules[index];
  if (!r) return;
  const at = r.bondIds.indexOf(bondId);
  if (at >= 0) r.bondIds.splice(at, 1);
  else r.bondIds.push(bondId);
}

function toggleCeilingBoss(index: number, bossId: string) {
  const r = form.value.ceilingRules[index];
  if (!r) return;
  if (!r.bossIds) r.bossIds = [];
  const at = r.bossIds.indexOf(bossId);
  if (at >= 0) r.bossIds.splice(at, 1);
  else r.bossIds.push(bossId);
}

function toggleCeilingEnemyType(index: number, type: string) {
  const r = form.value.ceilingRules[index];
  if (!r) return;
  if (!r.enemyTypes) r.enemyTypes = [];
  const at = r.enemyTypes.indexOf(type);
  if (at >= 0) r.enemyTypes.splice(at, 1);
  else r.enemyTypes.push(type);
}

function removeCeilingChar(index: number, charId: string) {
  const r = form.value.ceilingRules[index];
  if (!r) return;
  r.charIds = r.charIds.filter((id) => id !== charId);
}

function shiftCeilingDrop(index: number, delta: number) {
  const r = form.value.ceilingRules[index];
  if (!r) return;
  r.drop = Math.min(4, Math.max(1, r.drop + delta));
}

// ── 推荐开局策略 ──
const filteredBands = computed(() => {
  const q = bandQuery.value.trim().toLowerCase();
  if (!q) return props.bands;
  return props.bands.filter(
    (b) =>
      b.bandName.toLowerCase().includes(q) ||
      cleanBandDesc(b.effectDesc).toLowerCase().includes(q),
  );
});

function toggleBand(bandId: string) {
  const idx = form.value.bandIds.indexOf(bandId);
  if (idx >= 0) form.value.bandIds.splice(idx, 1);
  else form.value.bandIds.push(bandId);
}

// ── 干员池过滤与点击分配 ──
const filteredOps = computed<ChessCharRow[]>(() => {
  const base = filterChessRows(chessRows.value, {
    tier: opTier.value,
    cores: opCoreFilter.value,
    adds: opAddFilter.value,
    noCore: opNoCore.value,
  });
  const q = opQuery.value.trim().toLowerCase();
  if (!q) return base;
  return base.filter((r) => r.charName.toLowerCase().includes(q));
});

const opHasFilter = computed(
  () =>
    opTier.value !== 0 ||
    opCoreFilter.value.length > 0 ||
    opAddFilter.value.length > 0 ||
    opNoCore.value ||
    opQuery.value.trim().length > 0,
);

function clearOpFilter() {
  opTier.value = 0;
  opCoreFilter.value = [];
  opAddFilter.value = [];
  opNoCore.value = false;
  opQuery.value = "";
}

function toggleOpCoreFilter(bondId: string) {
  opNoCore.value = false;
  const idx = opCoreFilter.value.indexOf(bondId);
  if (idx >= 0) opCoreFilter.value.splice(idx, 1);
  else opCoreFilter.value.push(bondId);
}

function toggleOpNoCore() {
  opNoCore.value = !opNoCore.value;
  if (opNoCore.value) opCoreFilter.value = [];
}

function toggleOpAddFilter(bondId: string) {
  const idx = opAddFilter.value.indexOf(bondId);
  if (idx >= 0) opAddFilter.value.splice(idx, 1);
  else opAddFilter.value.push(bondId);
}

function isOpPickedInTarget(charId: string): boolean {
  const t = opTarget.value;
  if (t.kind === "main") return form.value.members.some((m) => m.charId === charId);
  if (t.kind === "transit") return form.value.transitMembers.some((m) => m.charId === charId);
  if (t.kind === "group") {
    return form.value.memberGroups[t.index]?.members.some((m) => m.charId === charId) ?? false;
  }
  if (t.kind === "requireBanned") {
    return form.value.requireBannedChars.includes(charId);
  }
  return form.value.ceilingRules[t.index]?.charIds.includes(charId) ?? false;
}

function pickOperatorFromPool(charId: string) {
  const t = opTarget.value;
  if (t.kind === "main" || t.kind === "transit") {
    const members = t.kind === "main" ? form.value.members : form.value.transitMembers;
    const idx = members.findIndex((m) => m.charId === charId);
    if (idx >= 0) members.splice(idx, 1);
    else members.push({ charId });
    return;
  }
  if (t.kind === "group") {
    const g = form.value.memberGroups[t.index];
    if (!g) return;
    const idx = g.members.findIndex((m) => m.charId === charId);
    if (idx >= 0) g.members.splice(idx, 1);
    else g.members.push({ charId });
    g.need = Math.min(Math.max(1, g.members.length), Math.max(1, g.need));
    return;
  }
  if (t.kind === "requireBanned") {
    const idx = form.value.requireBannedChars.indexOf(charId);
    if (idx >= 0) form.value.requireBannedChars.splice(idx, 1);
    else form.value.requireBannedChars.push(charId);
    return;
  }
  const r = form.value.ceilingRules[t.index];
  if (!r) return;
  const idx = r.charIds.indexOf(charId);
  if (idx >= 0) r.charIds.splice(idx, 1);
  else r.charIds.push(charId);
}

const opTargetLabel = computed(() => {
  const t = opTarget.value;
  if (t.kind === "group") return `任选组 #${t.index + 1}`;
  if (t.kind === "ceiling") return `上限规则 #${t.index + 1}`;
  if (t.kind === "requireBanned") return "必禁干员";
  if (t.kind === "transit") return "道中抓卡";
  return "阵容固定干员";
});

function buildNormalizedDraft(): LineupPreset {
  const raw = form.value;
  const finalName = autoLineupName(raw, bondNameOf);
  const reqBonds = [...new Set(raw.requiredBonds)];
  const reqSet = new Set(reqBonds);
  return {
    ...raw,
    name: finalName,
    requiredBonds: reqBonds,
    requireBannedBonds: [...new Set(raw.requireBannedBonds)].filter((id) => !reqSet.has(id)),
    requireBannedChars: [...new Set(raw.requireBannedChars)],
    avoidBossIds: [...new Set(raw.avoidBossIds ?? [])],
    avoidEnemyTypes: [...new Set(raw.avoidEnemyTypes ?? [])],
    bondGroups: raw.bondGroups
      .filter((g) => g.bondIds.length > 0)
      .map((g) => ({
        need: Math.min(g.bondIds.length, Math.max(1, g.need)),
        bondIds: [...new Set(g.bondIds)],
        penalty: g.penalty,
      })),
    memberGroups: raw.memberGroups
      .filter((g) => g.members.length > 0)
      .map((g) => ({
        need: Math.min(g.members.length, Math.max(1, g.need)),
        required: g.required !== false,
        penalty: g.penalty,
        members: g.members.map(({ charId, elite, equipment }) => ({
          charId,
          ...(elite ? { elite: true } : {}),
          ...(equipment?.length ? { equipment } : {}),
        })),
      })),
    ceilingRules: raw.ceilingRules
      .filter(
        (r) =>
          r.bondIds.length > 0 ||
          r.charIds.length > 0 ||
          (r.bossIds?.length ?? 0) > 0 ||
          (r.enemyTypes?.length ?? 0) > 0,
      )
      .map((r) => {
        const bossIds = [...new Set(r.bossIds ?? [])];
        const enemyTypes = [...new Set(r.enemyTypes ?? [])];
        return {
          id: r.id,
          bondIds: [...new Set(r.bondIds)],
          charIds: [...new Set(r.charIds)],
          ...(bossIds.length ? { bossIds } : {}),
          ...(enemyTypes.length ? { enemyTypes } : {}),
          match: r.match === "all" ? "all" : "any",
          drop: Math.min(4, Math.max(1, r.drop)),
          penalty: r.penalty,
          ...(r.note?.trim() ? { note: r.note.trim() } : {}),
        };
      }),
    ceilingCombine: raw.ceilingCombine === "max" ? "max" : "sum",
    bandIds: [...new Set(raw.bandIds)],
    notes: raw.notes.trim(),
  };
}

function submitSave() {
  emit("save", buildNormalizedDraft());
}

defineExpose({ submitSave });
</script>

<template>
  <div class="lt-root">
    <!-- ── 列表态 ── -->
    <template v-if="!draft">
      <!-- 导入 / 导出面板（ADR-0247 §1） -->
      <section v-if="transferOpen" class="lt-transfer">
        <div class="lt-sec-head">
          <span class="lt-label">导出预设</span>
          <span class="lt-count">{{ lineups.length }} 套</span>
          <span class="grow" />
          <button
            type="button"
            class="lt-mini-btn"
            :disabled="!lineups.length"
            @click="downloadAllJson"
          >
            下载 JSON
          </button>
          <button
            type="button"
            class="lt-mini-btn"
            :disabled="!lineups.length"
            @click="copyAllJson"
          >
            复制 JSON
          </button>
          <button
            type="button"
            class="lt-mini-btn"
            :disabled="!lineups.length"
            @click="copyAllShareCode"
          >
            复制分享码
          </button>
          <button type="button" class="lt-del-inline" @click="emit('closeTransfer')">收起</button>
        </div>

        <div class="lt-sec-head">
          <span class="lt-label">导入预设</span>
          <span v-if="parsedImport?.ok" class="lt-import-stat ok">
            已识别 {{ parsedImport.lineups.length }} 套：{{
              parsedImport.lineups
                .slice(0, 3)
                .map((x) => x.name)
                .join("、")
            }}{{ parsedImport.lineups.length > 3 ? "…" : "" }}
          </span>
          <span v-else-if="parsedImport && !parsedImport.ok" class="lt-import-stat bad">
            {{ parsedImport.error }}
          </span>
          <span v-else-if="transferNotice" class="lt-import-stat ok">{{ transferNotice }}</span>
          <span class="grow" />
          <input
            ref="fileInputRef"
            class="lt-file-hidden"
            type="file"
            accept=".json,.txt,application/json,text/plain"
            @change="onImportFileChange"
          />
          <button type="button" class="lt-mini-btn" @click="triggerFileImport">选择文件</button>
        </div>

        <textarea
          v-model="importText"
          class="lt-textarea sm"
          rows="3"
          placeholder="SPH-LU1:... 或 JSON"
        />

        <div class="lt-transfer-acts">
          <button
            type="button"
            class="lt-act primary"
            :disabled="!parsedImport?.ok"
            @click="applyImport('merge')"
          >
            追加合并
          </button>
          <button
            type="button"
            class="lt-act danger"
            :class="{ armed: confirmReplaceImport }"
            :disabled="!parsedImport?.ok"
            @click="applyImport('replace')"
          >
            {{ confirmReplaceImport ? "确认覆盖全部" : "覆盖全部" }}
          </button>
          <button v-if="importText" type="button" class="lt-act" @click="importText = ''">
            清空
          </button>
        </div>
      </section>

      <p v-if="!lineups.length" class="lt-empty">还没有预设阵容</p>

      <div v-else class="lt-list">
        <article
          v-for="({ p, ev, drop, changes }, idx) in lineupCards"
          :key="p.id"
          class="lt-card"
          :class="{ excluded: ev?.excluded, dropped: drop > 0 }"
        >
          <div class="lt-card-head">
            <button
              type="button"
              class="lt-card-toggle"
              :aria-expanded="expandedIds.has(p.id)"
              @click="expandedIds.has(p.id) ? expandedIds.delete(p.id) : expandedIds.add(p.id)"
            >
              <span v-if="scoreMode" class="lt-tier score">
                {{ ev && !ev.excluded ? ev.effectiveScore : (p.score ?? tierScoreOf(p.tier)) }} 分
              </span>
              <span
                v-else
                class="lt-tier"
                :class="`is-t${Math.min(
                  ev && !ev.excluded ? ev.effectiveRank : LINEUP_TIERS.indexOf(p.tier),
                  4,
                )}`"
              >
                {{ ev && !ev.excluded ? ev.effectiveTier : p.tier }}
              </span>
              <strong class="lt-card-name" :title="p.name">{{ p.name }}</strong>
              <span v-if="ev?.excluded" class="lt-status bad">已排除</span>
              <span v-else-if="drop !== 0" class="lt-status" :class="drop < 0 ? 'ok' : 'warn'">
                {{ scoreMode ? formatLineupPenalty(drop) : `降${drop}档` }}
              </span>
              <span v-else-if="ev" class="lt-status ok">本局可用</span>
            </button>
            <div class="lt-acts">
              <button
                type="button"
                class="lt-act"
                :disabled="idx === 0"
                title="上移"
                @click="emit('move', idx, -1)"
              >
                ↑
              </button>
              <button
                type="button"
                class="lt-act"
                :disabled="idx === lineups.length - 1"
                title="下移"
                @click="emit('move', idx, 1)"
              >
                ↓
              </button>
              <button type="button" class="lt-act" @click="shareSinglePreset(p)">
                {{ copiedShareId === p.id ? "已复制" : "分享" }}
              </button>
              <button type="button" class="lt-act" @click="emit('duplicate', p)">复制</button>
              <button type="button" class="lt-act primary" @click="emit('edit', p)">编辑</button>
              <button
                v-if="confirmRemoveId === p.id"
                type="button"
                class="lt-act danger armed"
                @click="emit('remove', p.id)"
              >
                确认删除
              </button>
              <button
                v-else
                type="button"
                class="lt-act danger"
                @click="confirmRemoveId = p.id"
              >
                删除
              </button>
            </div>
          </div>

          <template v-if="expandedIds.has(p.id)">
          <div
            v-if="ev && (ev.excluded || changes.length)"
            class="lt-status-banner"
            :class="ev.excluded ? 'bad' : drop < 0 ? 'ok' : 'warn'"
          >
            <template v-if="ev.excluded">
              已排除 · {{ formatExclusionSummary(ev, nameLookup) }}
            </template>
            <template v-else>
              原 {{ scoreMode ? `${ev.baseScore} 分` : p.tier }} · {{ changes.join(" · ") }}
            </template>
          </div>

          <!-- 必需盟约、必禁条件与盟约任选组 -->
          <div
            v-if="
              p.requiredBonds.length ||
              p.requireBannedBonds.length ||
              p.requireBannedChars.length ||
              p.bondGroups.length
            "
            class="lt-row"
          >
            <span class="lt-k">盟约</span>
            <div class="lt-tags">
              <span
                v-for="bid in p.requiredBonds"
                :key="bid"
                class="lt-bond"
                :class="{ banned: isBondBanned(bid) }"
                :title="bondTipOf(bid)"
              >
                <HudIcon
                  v-if="hasHudIcon('bond', bondIconOf(bid))"
                  kind="bond"
                  :name="bondIconOf(bid)"
                  :size="13"
                  :transform="bondGlyphTransform(bid)"
                />
                {{ bondNameOf(bid) }}
              </span>
              <span
                v-if="p.requireBannedBonds.length || p.requireBannedChars.length"
                class="lt-bgroup req-ban"
              >
                <em class="ban">必禁</em>
                <span
                  v-for="bid in p.requireBannedBonds"
                  :key="`rb-${bid}`"
                  class="lt-bond req-ban"
                  :class="{ unmet: banReady && !isBondBanned(bid) }"
                  :title="bondTipOf(bid)"
                >
                  {{ bondNameOf(bid) }}
                </span>
                <span
                  v-for="cid in p.requireBannedChars"
                  :key="`rc-${cid}`"
                  class="lt-bond req-ban"
                  :class="{ unmet: banReady && !isCharBanned(cid) }"
                >
                  {{ charNameOf(cid) }}
                </span>
              </span>
              <span
                v-for="(bg, gi) in p.bondGroups"
                :key="`bg-${gi}`"
                class="lt-bgroup"
              >
                <em>任{{ bg.need }}</em>
                <span
                  v-for="bid in bg.bondIds"
                  :key="bid"
                  class="lt-bond"
                  :class="{ banned: isBondBanned(bid) }"
                  :title="bondTipOf(bid)"
                >
                  {{ bondNameOf(bid) }}
                </span>
              </span>
            </div>
          </div>

          <!-- 推荐策略 -->
          <div v-if="p.bandIds.length" class="lt-row">
            <span class="lt-k">策略</span>
            <div class="lt-tags">
              <span
                v-for="sid in p.bandIds"
                :key="sid"
                class="lt-band"
                :title="bandMap.get(sid) ? bandTipOf(bandMap.get(sid)!) : undefined"
              >
                <BandIcon
                  :icon-id="bandMap.get(sid)?.bandIconId ?? null"
                  :name="bandMap.get(sid)?.bandName ?? sid"
                  :size="18"
                />
                {{ bandMap.get(sid)?.bandName ?? sid }}
              </span>
            </div>
          </div>

          <!-- 最终阵容与道中抓卡 -->
          <div
            v-for="row in [
              { label: '干员', members: p.members, groups: p.memberGroups },
              { label: '道中', members: p.transitMembers, groups: [] },
            ].filter((r) => r.members.length || r.groups.length)"
            :key="row.label"
            class="lt-row"
          >
            <span class="lt-k">{{ row.label }}</span>
            <div class="lt-ops">
              <span
                v-for="m in row.members"
                :key="m.charId"
                class="lt-op"
                :class="{ elite: m.elite, req: m.required, banned: isCharBanned(m.charId) }"
              >
                <span class="lt-op-face">
                  <img
                    v-if="!badAvatars.has(m.charId)"
                    :src="`/avatar/${m.charId}.png`"
                    alt=""
                    loading="lazy"
                    @error="markAvatarBad(m.charId)"
                  />
                  <span v-else class="lt-op-letter">{{ charInitial(charNameOf(m.charId)) }}</span>
                </span>
                <span class="lt-op-name">{{ charNameOf(m.charId) }}</span>
                <i v-if="m.required" class="lt-badge req">必</i>
                <i v-if="isCharBanned(m.charId)" class="lt-badge ban">禁</i>
              </span>
              <span
                v-for="(mg, gi) in row.groups"
                :key="`mg-${gi}`"
                class="lt-mgroup"
              >
                <em class="lt-mg-tag">任{{ mg.need }}</em>
                <span
                  v-for="m in mg.members"
                  :key="m.charId"
                  class="lt-op"
                  :class="{ elite: m.elite, banned: isCharBanned(m.charId) }"
                >
                  <span class="lt-op-face">
                    <img
                      v-if="!badAvatars.has(m.charId)"
                      :src="`/avatar/${m.charId}.png`"
                      alt=""
                      loading="lazy"
                      @error="markAvatarBad(m.charId)"
                    />
                    <span v-else class="lt-op-letter">{{ charInitial(charNameOf(m.charId)) }}</span>
                  </span>
                  <span class="lt-op-name">{{ charNameOf(m.charId) }}</span>
                  <i v-if="isCharBanned(m.charId)" class="lt-badge ban">禁</i>
                </span>
              </span>
            </div>
          </div>

          <div
            v-for="(owner, i) in equipmentOwners(p).filter((o) => o.target.equipment?.length)"
            :key="owner.label"
            class="lt-row lt-equip-row"
          >
            <span class="lt-k">{{ i === 0 ? "装备" : "" }}</span>
            <div class="lt-tags">
              <span class="lt-target-tag">{{ owner.label }}</span>
              <span v-for="item in owner.target.equipment" :key="item.itemId" class="lt-op">
                <HudIcon kind="item" :name="item.itemId" :size="18" />
                {{ equipmentById.get(item.itemId)?.name ?? "未知装备" }}
                <i v-if="item.priority" class="lt-badge req">优先</i>
              </span>
            </div>
          </div>

          <!-- 首领 / 特训 -->
          <div
            v-if="p.avoidBossIds.length || p.avoidEnemyTypes.length"
            class="lt-row"
          >
            <span class="lt-k">{{ scoreMode ? "遇到" : "忌遇" }}</span>
            <div class="lt-tags">
              <span
                v-for="bid in p.avoidBossIds"
                :key="`ab-${bid}`"
                class="lt-bond req-ban"
                :class="{ unmet: isBossLive(bid) }"
              >
                首领 · {{ bossNameOf(bid) }}
              </span>
              <span
                v-for="et in p.avoidEnemyTypes"
                :key="`ae-${et}`"
                class="lt-bond req-ban"
                :class="{ unmet: isEnemyTypeLive(et) }"
              >
                <HudIcon
                  v-if="enemyTypeMap.get(et)?.icon"
                  kind="type"
                  :name="enemyTypeMap.get(et)!.icon"
                  :size="13"
                />
                {{ enemyTypeNameOf(et) }}
              </span>
            </div>
          </div>

          <!-- 上限变化规则摘要 -->
          <div v-if="p.ceilingRules.length" class="lt-row">
            <span class="lt-k">上限</span>
            <div class="lt-tags">
              <span
                v-if="p.ceilingRules.length > 1 && p.ceilingCombine === 'max'"
                class="lt-ceil-mode"
              >
                不叠加
              </span>
              <span
                v-for="r in p.ceilingRules"
                :key="r.id"
                class="lt-ceil-tag"
              >
                {{ ceilingRuleSummary(r) }}
              </span>
            </div>
          </div>

          <!-- 运营思路摘要 -->
          <p v-if="p.notes" class="lt-notes-preview">{{ p.notes }}</p>
          </template>
        </article>
      </div>
    </template>

    <!-- ── 编辑态 ── -->
    <div v-else :key="form.id" class="lt-editor">
      <!-- 1. 名称与优先级 -->
      <div class="lt-block">
        <div class="lt-form-row">
          <label class="lt-field grow">
            <span class="lt-label">阵容名称</span>
            <input
              v-model="form.name"
              class="lt-input"
              type="text"
              maxlength="48"
              :placeholder="autoNamePlaceholder"
            />
          </label>
          <label v-if="scoreMode" class="lt-field">
            <span class="lt-label">
              基础分 <span class="lt-count">{{ form.tier }} 默认 {{ tierScoreOf(form.tier) }}</span>
            </span>
            <input
              type="number"
              min="0"
              step="1"
              class="lt-input lt-base-score"
              :placeholder="String(tierScoreOf(form.tier))"
              :value="form.score"
              @input="form.score = scoreInput($event)"
            />
          </label>
          <div v-else class="lt-field">
            <span class="lt-label">优先级梯度</span>
            <div class="lt-seg">
              <button
                v-for="t in LINEUP_TIERS"
                :key="t"
                type="button"
                class="lt-seg-btn"
                :class="{ on: form.tier === t }"
                @click="setTier(t)"
              >
                {{ t }}
              </button>
            </div>
          </div>
        </div>

        <details v-if="scoreMode && scoreLimits.length" class="lt-penalties">
          <summary class="lt-sec-head">
            <span class="lt-label">限制条件</span>
            <span class="lt-count">{{ scoreLimits.length }} 条 · 排除 / 扣分 / 加分</span>
          </summary>
          <div class="lt-penalty-grid">
            <div
              v-for="item in scoreLimits"
              :key="item.key"
              class="lt-penalty-row"
              :data-limit="item.key"
            >
              <span class="lt-limit-label" :title="item.label">{{ item.label }}</span>
              <div class="lt-seg sm" role="group" :aria-label="item.label">
                <button
                  type="button"
                  class="lt-seg-btn sm"
                  :class="{ on: item.penalty === undefined }"
                  :aria-pressed="item.penalty === undefined"
                  @click="setLimitPenalty(item)"
                >
                  排除
                </button>
                <button
                  v-for="sign in [1, -1]"
                  :key="sign"
                  type="button"
                  class="lt-seg-btn sm"
                  :class="{ on: item.penalty !== undefined && penaltySign(item.penalty) === sign }"
                  :aria-pressed="item.penalty !== undefined && penaltySign(item.penalty) === sign"
                  @click="setLimitPenalty(item, sign * Math.abs(item.penalty ?? LINEUP_POINTS_PER_TIER))"
                >
                  {{ sign < 0 ? "加分" : "扣分" }}
                </button>
              </div>
              <input
                v-if="item.penalty !== undefined"
                type="number"
                min="0"
                step="1"
                class="lt-input sm lt-penalty-input"
                :aria-label="`${item.label} ${penaltySign(item.penalty) < 0 ? '加分' : '扣分'}`"
                :placeholder="String(LINEUP_POINTS_PER_TIER)"
                :value="blankPenaltyKey === item.key ? '' : Math.abs(item.penalty)"
                @input="setLimitPenalty(item, scoreInput($event, item.key, item.penalty))"
                @blur="blankPenaltyKey = ''"
              />
            </div>
          </div>
        </details>
      </div>

      <!-- 2. 盟约与必禁准入条件 -->
      <details class="lt-block">
        <summary class="lt-sec-head">
          <span class="lt-label">{{ scoreMode ? "必需盟约" : "必需盟约（存在才可选）" }}</span>
          <span class="lt-count">{{ form.requiredBonds.length }} 个</span>
        </summary>

        <div class="lt-bond-section">
          <span class="lt-sub-k">核心</span>
          <div class="lt-chip-wrap">
            <button
              v-for="b in coreBonds"
              :key="b.bondId"
              type="button"
              class="lt-bchip"
              :class="{ on: form.requiredBonds.includes(b.bondId), banned: isBondBanned(b.bondId) }"
              :title="bondTipOf(b.bondId)"
              @click="toggleRequiredBond(b.bondId)"
            >
              <HudIcon
                v-if="hasHudIcon('bond', b.iconId)"
                kind="bond"
                :name="b.iconId"
                :size="13"
                :transform="bondGlyphTransform(b.bondId)"
              />
              {{ b.name }}
            </button>
          </div>
        </div>

        <div class="lt-bond-section">
          <span class="lt-sub-k">附加</span>
          <div class="lt-chip-wrap">
            <button
              v-for="b in extraBonds"
              :key="b.bondId"
              type="button"
              class="lt-bchip"
              :class="{ on: form.requiredBonds.includes(b.bondId), banned: isBondBanned(b.bondId) }"
              :title="bondTipOf(b.bondId)"
              @click="toggleRequiredBond(b.bondId)"
            >
              <HudIcon
                v-if="hasHudIcon('bond', b.iconId)"
                kind="bond"
                :name="b.iconId"
                :size="13"
                :transform="bondGlyphTransform(b.bondId)"
              />
              {{ b.name }}
            </button>
          </div>
        </div>
      </details>

      <!-- 必禁条件（不存在才作为选项，ADR-0246 §3） -->
      <details class="lt-block" :class="{ active: opTarget.kind === 'requireBanned' }">
        <summary class="lt-sec-head">
          <span class="lt-label">{{ scoreMode ? "必禁条件" : "必禁条件（不存在才可选）" }}</span>
          <span class="lt-count">
            {{ form.requireBannedBonds.length }} 盟约 · {{ form.requireBannedChars.length }} 干员
          </span>
        </summary>
        <div class="lt-sec-head">
          <button
            type="button"
            class="lt-mini-btn"
            :class="{ on: opTarget.kind === 'requireBanned' }"
            @click="selectOperators({ kind: 'requireBanned' })"
          >
            选必禁干员
          </button>
        </div>
        <div class="lt-bond-section">
          <span class="lt-sub-k">核心</span>
          <div class="lt-chip-wrap">
            <button
              v-for="b in coreBonds"
              :key="`rbc-${b.bondId}`"
              type="button"
              class="lt-bchip sm"
              :class="{
                'on-ban': form.requireBannedBonds.includes(b.bondId),
                banned: isBondBanned(b.bondId),
              }"
              :title="bondTipOf(b.bondId)"
              @click="toggleRequireBannedBond(b.bondId)"
            >
              {{ b.name }}
            </button>
          </div>
        </div>
        <div class="lt-bond-section">
          <span class="lt-sub-k">附加</span>
          <div class="lt-chip-wrap">
            <button
              v-for="b in extraBonds"
              :key="`rbe-${b.bondId}`"
              type="button"
              class="lt-bchip sm"
              :class="{
                'on-ban': form.requireBannedBonds.includes(b.bondId),
                banned: isBondBanned(b.bondId),
              }"
              :title="bondTipOf(b.bondId)"
              @click="toggleRequireBannedBond(b.bondId)"
            >
              {{ b.name }}
            </button>
          </div>
        </div>
        <div v-if="form.requireBannedChars.length" class="lt-picked-ops">
          <span v-for="cid in form.requireBannedChars" :key="`rbop-${cid}`" class="lt-edit-op req-ban">
            <span class="lt-op-face">
              <img
                v-if="!badAvatars.has(cid)"
                :src="`/avatar/${cid}.png`"
                alt=""
                loading="lazy"
                @error="markAvatarBad(cid)"
              />
              <span v-else class="lt-op-letter">{{ charInitial(charNameOf(cid)) }}</span>
            </span>
            <span class="lt-op-name">{{ charNameOf(cid) }}</span>
            <button type="button" class="lt-op-x" @click="removeRequireBannedChar(cid)">×</button>
          </span>
        </div>
      </details>

      <!-- 首领 / 特训（ADR-0247 §2） -->
      <details v-if="enemyTypeOptList.length || bossOptList.length" class="lt-block">
        <summary class="lt-sec-head">
          <span class="lt-label">{{ scoreMode ? "首领 / 特训" : "忌遇首领 / 特训（命中即排除）" }}</span>
          <span class="lt-count">
            {{ form.avoidBossIds.length }} 首领 · {{ form.avoidEnemyTypes.length }} 特训
          </span>
        </summary>
        <div v-if="enemyTypeOptList.length" class="lt-bond-section">
          <span class="lt-sub-k">特训</span>
          <div class="lt-chip-wrap">
            <button
              v-for="et in enemyTypeOptList"
              :key="`aet-${et.type}`"
              type="button"
              class="lt-bchip sm"
              :class="{
                'on-ban': form.avoidEnemyTypes.includes(et.type),
                banned: isEnemyTypeLive(et.type),
              }"
              :title="`${et.name}：${et.description}`"
              @click="toggleAvoidEnemyType(et.type)"
            >
              <HudIcon kind="type" :name="et.icon" :size="13" />
              {{ et.short }}
            </button>
          </div>
        </div>
        <div v-if="bossOptList.length" class="lt-bond-section">
          <span class="lt-sub-k">首领</span>
          <div class="lt-chip-wrap">
            <button
              v-for="bo in bossOptList"
              :key="`abo-${bo.bossId}`"
              type="button"
              class="lt-bchip sm"
              :class="{
                'on-ban': form.avoidBossIds.includes(bo.bossId),
                banned: isBossLive(bo.bossId),
              }"
              @click="toggleAvoidBoss(bo.bossId)"
            >
              {{ bo.name }}
            </button>
          </div>
        </div>
      </details>

      <details class="lt-block">
        <summary class="lt-sec-head">
          <span class="lt-label">盟约任选组</span>
          <span class="lt-count">{{ form.bondGroups.length }} 组</span>
        </summary>
        <div
          v-for="(bg, gi) in form.bondGroups"
          :key="`ebg-${gi}`"
          class="lt-subcard"
        >
          <div class="lt-subcard-head">
            <span class="lt-sub-title">盟约任选组 #{{ gi + 1 }}</span>
            <span class="lt-stepper">
              至少可用
              <button type="button" :disabled="bg.need <= 1" @click="shiftBondGroupNeed(gi, -1)">−</button>
              <b>{{ bg.need }}</b>
              <button
                type="button"
                :disabled="bg.need >= Math.max(1, bg.bondIds.length)"
                @click="shiftBondGroupNeed(gi, 1)"
              >
                +
              </button>
              / {{ bg.bondIds.length }}
            </span>
            <span class="grow" />
            <button type="button" class="lt-del-inline" @click="removeBondGroup(gi)">删除组</button>
          </div>
          <div class="lt-chip-wrap">
            <button
              v-for="b in orderedBonds"
              :key="b.bondId"
              type="button"
              class="lt-bchip sm"
              :class="{ on: bg.bondIds.includes(b.bondId) }"
              @click="toggleBondInGroup(gi, b.bondId)"
            >
              {{ b.name }}
            </button>
          </div>
        </div>
        <button type="button" class="lt-mini-btn" @click="addBondGroup">+ 盟约任选组</button>
      </details>

      <!-- 3. 上限变化规则（降档不排除，ADR-0244 / ADR-0246） -->
      <details class="lt-block">
        <summary class="lt-sec-head">
          <span class="lt-label">{{ scoreMode ? "上限变化（命中加减分）" : "上限变化（命中降档，不排除）" }}</span>
          <span class="lt-count">{{ form.ceilingRules.length }} 条</span>
        </summary>
        <div class="lt-sec-head">
          <div v-if="form.ceilingRules.length > 1" class="lt-seg sm">
            <button
              type="button"
              class="lt-seg-btn sm"
              :class="{ on: form.ceilingCombine !== 'max' }"
              :title="scoreMode ? '多条上限规则同时触发时累加分值' : '多条上限规则同时触发时累加降档'"
              @click="setCeilingCombine('sum')"
            >
              多条叠加
            </button>
            <button
              type="button"
              class="lt-seg-btn sm"
              :class="{ on: form.ceilingCombine === 'max' }"
              :title="scoreMode ? '取绝对值最大的单条调整，同值取第一条' : '多条上限规则同时触发时仅取最高单条降档'"
              @click="setCeilingCombine('max')"
            >
              多条不叠加
            </button>
          </div>
          <button type="button" class="lt-mini-btn" @click="addCeilingRule">+ 上限规则</button>
        </div>

        <div
          v-for="(rule, ri) in form.ceilingRules"
          :key="rule.id"
          class="lt-subcard"
          :class="{ active: opTarget.kind === 'ceiling' && opTarget.index === ri }"
        >
          <div class="lt-subcard-head">
            <span class="lt-sub-title">规则 #{{ ri + 1 }}</span>
            <div class="lt-seg sm">
              <button
                type="button"
                class="lt-seg-btn sm"
                :class="{ on: rule.match !== 'all' }"
                :title="scoreMode ? '任一条件命中只计一次' : '任一条件命中只降一次'"
                @click="setCeilingRuleMatch(ri, 'any')"
              >
                任一（或）
              </button>
              <button
                type="button"
                class="lt-seg-btn sm"
                :class="{ on: rule.match === 'all' }"
                :title="scoreMode ? '全部条件命中才计分' : '全部条件命中才降档'"
                @click="setCeilingRuleMatch(ri, 'all')"
              >
                全部（且）
              </button>
            </div>
            <div v-if="scoreMode" class="lt-sec-head">
              <div class="lt-seg sm" role="group" :aria-label="`上限规则 #${ri + 1} 计分`">
                <button
                  v-for="sign in [1, -1]"
                  :key="sign"
                  type="button"
                  class="lt-seg-btn sm"
                  :class="{ on: penaltySign(rule.penalty) === sign }"
                  :aria-pressed="penaltySign(rule.penalty) === sign"
                  @click="rule.penalty = sign * Math.abs(rule.penalty ?? rule.drop * LINEUP_POINTS_PER_TIER)"
                >
                  {{ sign < 0 ? "加分" : "扣分" }}
                </button>
              </div>
              <input
                type="number"
                min="0"
                step="1"
                class="lt-input sm lt-rule-penalty"
                :aria-label="`上限规则 #${ri + 1} ${penaltySign(rule.penalty) < 0 ? '加分' : '扣分'}`"
                :placeholder="String(rule.drop * LINEUP_POINTS_PER_TIER)"
                :title="`默认 ${rule.drop * LINEUP_POINTS_PER_TIER} 分`"
                :value="blankPenaltyKey === rule.id || rule.penalty === undefined ? '' : Math.abs(rule.penalty)"
                @input="rule.penalty = scoreInput($event, rule.id, rule.penalty, rule.drop)"
                @blur="blankPenaltyKey = ''"
              />
            </div>
            <span v-else class="lt-stepper">
              降
              <button type="button" :disabled="rule.drop <= 1" @click="shiftCeilingDrop(ri, -1)">−</button>
              <b>{{ rule.drop }}</b>
              <button type="button" :disabled="rule.drop >= 4" @click="shiftCeilingDrop(ri, 1)">+</button>
              档
            </span>
            <span class="grow" />
            <button
              type="button"
              class="lt-mini-btn"
              :class="{ on: opTarget.kind === 'ceiling' && opTarget.index === ri }"
              @click="selectOperators({ kind: 'ceiling', index: ri })"
            >
              选干员
            </button>
            <button type="button" class="lt-del-inline" @click="removeCeilingRule(ri)">删除</button>
          </div>

          <details class="lt-ceil-env">
            <summary class="lt-sec-head">
              <span class="lt-label">盟约</span>
              <span class="lt-count">{{ rule.bondIds.length }} 个</span>
            </summary>
            <div class="lt-chip-wrap">
              <button
                v-for="b in orderedBonds"
                :key="b.bondId"
                type="button"
                class="lt-bchip sm"
                :class="{ on: rule.bondIds.includes(b.bondId) }"
                @click="toggleCeilingBond(ri, b.bondId)"
              >
                {{ b.name }}
              </button>
            </div>
          </details>

          <details v-if="enemyTypeOptList.length || bossOptList.length" class="lt-ceil-env">
            <summary class="lt-sec-head">
              <span class="lt-label">首领 / 特训</span>
              <span class="lt-count">{{ rule.bossIds?.length ?? 0 }} 首领 · {{ rule.enemyTypes?.length ?? 0 }} 特训</span>
            </summary>
            <div v-if="enemyTypeOptList.length" class="lt-bond-section">
              <span class="lt-sub-k">特训</span>
              <div class="lt-chip-wrap">
                <button
                  v-for="et in enemyTypeOptList"
                  :key="`cet-${rule.id}-${et.type}`"
                  type="button"
                  class="lt-bchip sm"
                  :class="{
                    on: rule.enemyTypes?.includes(et.type),
                    banned: isEnemyTypeLive(et.type),
                  }"
                  @click="toggleCeilingEnemyType(ri, et.type)"
                >
                  <HudIcon kind="type" :name="et.icon" :size="13" />
                  {{ et.short }}
                </button>
              </div>
            </div>
            <div v-if="bossOptList.length" class="lt-bond-section">
              <span class="lt-sub-k">首领</span>
              <div class="lt-chip-wrap">
                <button
                  v-for="bo in bossOptList"
                  :key="`cbo-${rule.id}-${bo.bossId}`"
                  type="button"
                  class="lt-bchip sm"
                  :class="{
                    on: rule.bossIds?.includes(bo.bossId),
                    banned: isBossLive(bo.bossId),
                  }"
                  @click="toggleCeilingBoss(ri, bo.bossId)"
                >
                  {{ bo.name }}
                </button>
              </div>
            </div>
          </details>

          <div v-if="rule.charIds.length" class="lt-picked-ops">
            <span v-for="cid in rule.charIds" :key="cid" class="lt-edit-op">
              <span class="lt-op-face">
                <img
                  v-if="!badAvatars.has(cid)"
                  :src="`/avatar/${cid}.png`"
                  alt=""
                  loading="lazy"
                  @error="markAvatarBad(cid)"
                />
                <span v-else class="lt-op-letter">{{ charInitial(charNameOf(cid)) }}</span>
              </span>
              <span class="lt-op-name">{{ charNameOf(cid) }}</span>
              <button type="button" class="lt-op-x" @click="removeCeilingChar(ri, cid)">×</button>
            </span>
          </div>

          <input
            v-model="rule.note"
            class="lt-input sm"
            type="text"
            maxlength="120"
            placeholder="变阵说明（可选，如：无谢拉格转纯叙拉古）"
          />
        </div>
      </details>

      <!-- 4. 推荐策略与运营思路 -->
      <details class="lt-block">
        <summary class="lt-sec-head">
          <span class="lt-label">推荐开局策略</span>
          <span class="lt-count">{{ form.bandIds.length }} 个</span>
        </summary>

        <div v-if="form.bandIds.length" class="lt-tags">
          <span
            v-for="sid in form.bandIds"
            :key="sid"
            class="lt-band editable"
            :title="bandMap.get(sid) ? bandTipOf(bandMap.get(sid)!) : undefined"
          >
            <BandIcon
              :icon-id="bandMap.get(sid)?.bandIconId ?? null"
              :name="bandMap.get(sid)?.bandName ?? sid"
              :size="18"
            />
            {{ bandMap.get(sid)?.bandName ?? sid }}
            <button type="button" class="lt-op-x" @click="toggleBand(sid)">×</button>
          </span>
        </div>

        <div class="lt-band-picker">
          <input
            v-model="bandQuery"
            class="lt-input sm"
            type="text"
            placeholder="筛选策略名称或效果"
          />
          <div class="lt-band-grid">
            <button
              v-for="b in filteredBands"
              :key="b.bandId"
              type="button"
              class="lt-band-opt"
              :class="{ on: form.bandIds.includes(b.bandId) }"
              :title="bandTipOf(b)"
              @click="toggleBand(b.bandId)"
            >
              <BandIcon :icon-id="b.bandIconId" :name="b.bandName" :size="22" />
              <span class="lt-band-opt-name">{{ b.bandName }}</span>
            </button>
          </div>
        </div>
      </details>

      <details class="lt-block">
        <summary class="lt-sec-head">
          <span class="lt-label">运营思路</span>
          <span class="lt-count">{{ form.notes.length }} 字</span>
        </summary>
        <textarea
          v-model="form.notes"
          aria-label="运营思路"
          class="lt-textarea"
          rows="4"
          maxlength="2000"
          placeholder="前中期过渡、搜卡节奏、核心站位与变阵思路"
        />
      </details>

      <!-- 5. 阵容干员需求 + 数据集干员池 -->
      <details class="lt-block">
        <summary class="lt-sec-head">
          <span class="lt-label">阵容干员需求</span>
          <span class="lt-count">{{ form.members.length }} 名 · {{ form.memberGroups.length }} 任选组</span>
        </summary>
        <div class="lt-sec-head">
          <button type="button" class="lt-mini-btn" @click="selectOperators({ kind: 'main' })">选固定干员</button>
          <button type="button" class="lt-mini-btn" @click="addMemberGroup">+ 干员任选组</button>
        </div>

        <div v-if="form.members.length" class="lt-picked-ops">
          <span
            v-for="m in form.members"
            :key="m.charId"
            class="lt-edit-op"
            :class="{ elite: m.elite, req: m.required }"
          >
            <span class="lt-op-face">
              <img
                v-if="!badAvatars.has(m.charId)"
                :src="`/avatar/${m.charId}.png`"
                alt=""
                loading="lazy"
                @error="markAvatarBad(m.charId)"
              />
              <span v-else class="lt-op-letter">{{ charInitial(charNameOf(m.charId)) }}</span>
            </span>
            <span class="lt-op-name">{{ charNameOf(m.charId) }}</span>
            <button
              type="button"
              class="lt-flag"
              :class="{ on: m.required }"
              :title="scoreMode ? '必要干员' : '必要干员（被禁时整套阵容排除）'"
              @click="toggleMemberRequired(m)"
            >
              必
            </button>
            <button
              type="button"
              class="lt-flag elite"
              :class="{ on: m.elite }"
              title="目标精锐"
              @click="toggleMemberElite(m)"
            >
              精
            </button>
            <button type="button" class="lt-op-x" @click="removeMainMember(m.charId)">×</button>
          </span>
        </div>
        <p v-else class="lt-muted">未添加固定干员</p>

        <!-- 干员任选组 -->
        <div
          v-for="(mg, gi) in form.memberGroups"
          :key="`emg-${gi}`"
          class="lt-subcard"
          :class="{ active: opTarget.kind === 'group' && opTarget.index === gi }"
        >
          <div class="lt-subcard-head">
            <span class="lt-sub-title">干员任选组 #{{ gi + 1 }}</span>
            <span class="lt-stepper">
              任选
              <button type="button" :disabled="mg.need <= 1" @click="shiftMemberGroupNeed(gi, -1)">−</button>
              <b>{{ mg.need }}</b>
              <button
                type="button"
                :disabled="mg.need >= Math.max(1, mg.members.length)"
                @click="shiftMemberGroupNeed(gi, 1)"
              >
                +
              </button>
              / {{ mg.members.length }}
            </span>
            <label class="lt-chk">
              <input v-model="mg.required" type="checkbox" />
              必要组
            </label>
            <span class="grow" />
            <button
              type="button"
              class="lt-mini-btn"
              :class="{ on: opTarget.kind === 'group' && opTarget.index === gi }"
              @click="selectOperators({ kind: 'group', index: gi })"
            >
              往本组加人
            </button>
            <button type="button" class="lt-del-inline" @click="removeMemberGroup(gi)">删除组</button>
          </div>
          <div v-if="mg.members.length" class="lt-picked-ops">
            <span
              v-for="m in mg.members"
              :key="m.charId"
              class="lt-edit-op"
              :class="{ elite: m.elite }"
            >
              <span class="lt-op-face">
                <img
                  v-if="!badAvatars.has(m.charId)"
                  :src="`/avatar/${m.charId}.png`"
                  alt=""
                  loading="lazy"
                  @error="markAvatarBad(m.charId)"
                />
                <span v-else class="lt-op-letter">{{ charInitial(charNameOf(m.charId)) }}</span>
              </span>
              <span class="lt-op-name">{{ charNameOf(m.charId) }}</span>
              <button
                type="button"
                class="lt-flag elite"
                :class="{ on: m.elite }"
                title="目标精锐"
                @click="toggleMemberElite(m)"
              >
                精
              </button>
              <button type="button" class="lt-op-x" @click="removeGroupMember(gi, m.charId)">×</button>
            </span>
          </div>
          <p v-else class="lt-muted">未添加组员</p>
        </div>
      </details>

      <details class="lt-block" :class="{ active: opTarget.kind === 'transit' }">
        <summary class="lt-sec-head">
          <span class="lt-label">道中抓卡</span>
          <span class="lt-count">{{ form.transitMembers.length }} 名 · 仅商店提醒，不计入最终阵容</span>
        </summary>
        <div class="lt-sec-head">
          <button
            type="button"
            class="lt-mini-btn"
            :class="{ on: opTarget.kind === 'transit' }"
            @click="selectOperators({ kind: 'transit' })"
          >
            选道中干员
          </button>
        </div>
        <div v-if="form.transitMembers.length" class="lt-picked-ops">
          <span
            v-for="(m, i) in form.transitMembers"
            :key="m.charId"
            class="lt-edit-op"
            :class="{ elite: m.elite }"
          >
            <span class="lt-op-face">
              <img
                v-if="!badAvatars.has(m.charId)"
                :src="`/avatar/${m.charId}.png`"
                alt=""
                loading="lazy"
                @error="markAvatarBad(m.charId)"
              />
              <span v-else class="lt-op-letter">{{ charInitial(charNameOf(m.charId)) }}</span>
            </span>
            <span class="lt-op-name">{{ charNameOf(m.charId) }}</span>
            <button
              type="button"
              class="lt-flag elite"
              :class="{ on: m.elite }"
              title="目标精锐"
              @click="toggleMemberElite(m)"
            >
              精
            </button>
            <button type="button" class="lt-op-x" @click="form.transitMembers.splice(i, 1)">×</button>
          </span>
        </div>
      </details>

      <!-- 各来源共用同一份干员池，切换目标时自动展开。 -->
      <details ref="opPool" class="lt-block lt-op-pool">
        <summary class="lt-sec-head">
          <span class="lt-label">干员池</span>
          <span class="lt-target-tag">当前加入：{{ opTargetLabel }}</span>
        </summary>
        <div class="lt-pool-box">
          <div class="lt-pool-bar">
            <button
              v-if="opTarget.kind !== 'main'"
              type="button"
              class="lt-mini-btn on"
              @click="opTarget = { kind: 'main' }"
            >
              切回固定干员
            </button>
            <input
              v-model="opQuery"
              class="lt-input sm grow"
              type="text"
              placeholder="筛选干员名"
            />
            <button
              type="button"
              class="lt-bchip sm"
              :class="{ on: opFilterGroup === 'tier' || opTier > 0 }"
              @click="opFilterGroup = opFilterGroup === 'tier' ? '' : 'tier'"
            >
              等阶 · {{ opTier ? TIER_ROMAN[opTier] : "全部" }}
            </button>
            <button
              type="button"
              class="lt-bchip sm"
              :class="{ on: opFilterGroup === 'core' || opCoreFilter.length > 0 || opNoCore }"
              @click="opFilterGroup = opFilterGroup === 'core' ? '' : 'core'"
            >
              核心{{ opCoreFilter.length ? ` · ${opCoreFilter.length}` : opNoCore ? " · 无" : "" }}
            </button>
            <button
              type="button"
              class="lt-bchip sm"
              :class="{ on: opFilterGroup === 'add' || opAddFilter.length > 0 }"
              @click="opFilterGroup = opFilterGroup === 'add' ? '' : 'add'"
            >
              附加{{ opAddFilter.length ? ` · ${opAddFilter.length}` : "" }}
            </button>
            <button v-if="opHasFilter" type="button" class="lt-del-inline" @click="clearOpFilter">
              清空
            </button>
          </div>

          <div v-if="opFilterGroup === 'tier'" class="lt-chip-wrap">
            <button
              type="button"
              class="lt-bchip sm"
              :class="{ on: opTier === 0 }"
              @click="opTier = 0"
            >
              全部
            </button>
            <button
              v-for="t in [1, 2, 3, 4, 5, 6]"
              :key="t"
              type="button"
              class="lt-bchip sm"
              :class="{ on: opTier === t }"
              @click="opTier = t"
            >
              {{ TIER_ROMAN[t] }}
            </button>
          </div>
          <div v-else-if="opFilterGroup === 'core'" class="lt-chip-wrap">
            <button
              v-for="b in coreBonds"
              :key="b.bondId"
              type="button"
              class="lt-bchip sm"
              :class="{ on: opCoreFilter.includes(b.bondId) }"
              @click="toggleOpCoreFilter(b.bondId)"
            >
              {{ b.name }}
            </button>
            <button
              type="button"
              class="lt-bchip sm"
              :class="{ on: opNoCore }"
              @click="toggleOpNoCore"
            >
              无核心
            </button>
          </div>
          <div v-else-if="opFilterGroup === 'add'" class="lt-chip-wrap">
            <button
              v-for="b in extraBonds"
              :key="b.bondId"
              type="button"
              class="lt-bchip sm"
              :class="{ on: opAddFilter.includes(b.bondId) }"
              @click="toggleOpAddFilter(b.bondId)"
            >
              {{ b.name }}
            </button>
          </div>

          <p v-if="!filteredOps.length" class="lt-muted">没有符合的干员</p>
          <div v-else class="lt-pool-grid">
            <button
              v-for="row in filteredOps"
              :key="row.charId"
              type="button"
              class="lt-pool-tile"
              :class="{
                picked: isOpPickedInTarget(row.charId),
                banned: isCharBanned(row.charId),
              }"
              :title="`${row.charName} · ${row.tiers.map((t) => TIER_ROMAN[t]).join('/')} · ${(row.pieces[0]?.bondNames ?? []).join('、')}`"
              @click="pickOperatorFromPool(row.charId)"
            >
              <span class="lt-pool-face">
                <img
                  v-if="!badAvatars.has(row.charId)"
                  :src="`/avatar/${row.charId}.png`"
                  alt=""
                  loading="lazy"
                  @error="markAvatarBad(row.charId)"
                />
                <span v-else class="lt-op-letter">{{ charInitial(row.charName) }}</span>
                <b class="lt-pool-tier">{{ TIER_ROMAN[row.tiers[0]] ?? charTierOf(row.charId) }}</b>
              </span>
              <span class="lt-pool-name">{{ row.charName }}</span>
            </button>
          </div>
        </div>
      </details>

      <details class="lt-block lt-equipment">
        <summary class="lt-sec-head">
          <span class="lt-label">装备需求</span>
          <span class="lt-count">{{ draftOwners.reduce((n, o) => n + (o.target.equipment?.length ?? 0), 0) }} 件</span>
        </summary>
        <div class="lt-sec-head">
          <select v-model="equipmentOwnerIndex" class="lt-input sm lt-equip-owner" aria-label="装备归属">
            <option v-for="(owner, i) in draftOwners" :key="i" :value="i">
              {{ owner.label }}{{ owner.target.equipment?.length ? ` · ${owner.target.equipment.length} 件` : "" }}
            </option>
          </select>
        </div>
        <div v-if="equipmentTarget.equipment?.length" class="lt-picked-ops lt-equip-picked">
          <span
            v-for="item in equipmentTarget.equipment"
            :key="item.itemId"
            class="lt-edit-op"
            :class="{ priority: item.priority }"
          >
            <HudIcon kind="item" :name="item.itemId" :size="20" />
            {{ equipmentById.get(item.itemId)?.name ?? "未知装备" }}
            <button
              type="button"
              class="lt-flag"
              :class="{ on: item.priority }"
              :aria-pressed="!!item.priority"
              :title="item.priority ? '改为候选' : '设为优先'"
              @click="item.priority = !item.priority"
            >
              {{ item.priority ? "优先" : "候选" }}
            </button>
            <button
              type="button"
              class="lt-op-x"
              :aria-label="`移除${equipmentById.get(item.itemId)?.name ?? '装备'}`"
              @click="toggleEquipment(item.itemId)"
            >×</button>
          </span>
        </div>
        <span v-if="equipmentSlotWarning" class="lt-count lt-equip-warning">{{ equipmentSlotWarning }}</span>
        <div class="lt-pool-box">
          <div class="lt-pool-bar">
            <input v-model="equipmentQuery" type="search" class="lt-input sm grow" placeholder="筛选装备名" />
            <span class="lt-count">{{ filteredEquipment.length }} 种</span>
          </div>
          <p v-if="!filteredEquipment.length" class="lt-muted">没有符合的装备</p>
          <div v-else class="lt-pool-grid lt-equip-pool">
            <button
              v-for="[itemId, item] in filteredEquipment"
              :key="itemId"
              type="button"
              class="lt-pool-tile"
              :class="{ picked: pickedEquipment.has(itemId) }"
              :aria-pressed="pickedEquipment.has(itemId)"
              :title="`${item.name} · ${item.tier} 阶`"
              @click="toggleEquipment(itemId)"
            >
              <HudIcon kind="item" :name="itemId" :size="24" />
              <span class="lt-pool-name">{{ item.name }}</span>
              <span class="lt-equip-tier">{{ item.tier }} 阶</span>
            </button>
          </div>
        </div>
      </details>

      <div class="lt-foot">
        <button type="button" class="lt-act" @click="emit('cancel')">取消</button>
        <button type="button" class="lt-act primary" @click="submitSave">保存阵容</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.lt-root {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 10px 0 18px;
}
.grow {
  flex: 1;
}
.lt-empty {
  margin: 18px 0;
  text-align: center;
  color: var(--ia-text-3);
  font-size: 12px;
}
.lt-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.lt-card {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 10px 11px;
  border: 1px solid var(--ia-line-2);
  border-radius: 8px;
  background: var(--ia-bg-1);
}
.lt-card.excluded {
  opacity: 0.62;
}
.lt-card.dropped {
  border-color: rgba(217, 174, 98, 0.42);
}
.lt-card-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 7px;
}
.lt-card-toggle {
  display: flex;
  flex: 1 1 170px;
  align-items: center;
  gap: 7px;
  min-width: 0;
  min-height: 24px;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--ia-text-3);
  font: inherit;
  cursor: pointer;
}
.lt-card-toggle::before,
.lt-editor summary::before {
  content: "";
  flex: none;
  width: 6px;
  height: 6px;
  border: solid currentColor;
  border-width: 0 1.5px 1.5px 0;
  transform: rotate(-45deg);
}
.lt-card-toggle[aria-expanded="true"]::before,
.lt-editor details[open] > summary::before {
  transform: rotate(45deg);
}
.lt-card-toggle:hover,
.lt-card-toggle:focus-visible {
  color: var(--ia-text);
}
.lt-tier {
  flex: none;
  padding: 1px 6px;
  border-radius: 4px;
  font-size: 11px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  background: var(--ia-raise);
  color: var(--ia-text);
  border: 1px solid var(--ia-line-3);
}
.lt-tier.is-t0 {
  background: rgba(226, 176, 78, 0.2);
  border-color: rgba(226, 176, 78, 0.6);
  color: #f4cc74;
}
.lt-tier.is-t1,
.lt-tier.score {
  background: rgba(114, 176, 229, 0.18);
  border-color: rgba(114, 176, 229, 0.52);
  color: #9dd0fa;
}
.lt-tier.is-t2 {
  background: rgba(132, 198, 155, 0.16);
  border-color: rgba(132, 198, 155, 0.45);
  color: #a5dfba;
}
.lt-card-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  font-weight: 600;
  color: var(--ia-text);
}
.lt-status {
  flex: none;
  padding: 1px 6px;
  border-radius: 4px;
  font-size: 10.5px;
  max-width: 240px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.lt-status.ok,
.lt-status-banner.ok {
  background: rgba(91, 201, 138, 0.14);
  color: #82dba9;
}
.lt-status-banner {
  padding: 4px 8px;
  border-radius: 5px;
  font-size: 11px;
  line-height: 1.45;
}
.lt-status-banner.warn {
  border-left: 2px solid rgba(226, 176, 78, 0.72);
}
.lt-status.warn,
.lt-status-banner.warn {
  background: rgba(226, 176, 78, 0.12);
  color: #ebd08f;
}
.lt-status-banner.bad {
  border-left: 2px solid rgba(214, 106, 94, 0.72);
}
.lt-status.bad,
.lt-status-banner.bad {
  background: rgba(214, 106, 94, 0.12);
  color: #e29b93;
}
.lt-acts {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  margin-left: auto;
}
.lt-act {
  height: 24px;
  padding: 0 8px;
  border: 1px solid var(--ia-line-2);
  border-radius: 5px;
  background: var(--ia-raise);
  color: var(--ia-text-2);
  font: inherit;
  font-size: 11px;
  cursor: pointer;
}
.lt-act:hover:not(:disabled) {
  border-color: var(--ia-line-3);
  color: var(--ia-text);
}
.lt-act:disabled {
  opacity: 0.35;
  cursor: default;
}
.lt-act.primary {
  border-color: var(--ia-accent-dim);
  background: rgba(159, 180, 204, 0.16);
  color: var(--ia-text);
}
.lt-act.danger {
  color: #d69c8c;
}
.lt-act.danger.armed {
  border-color: rgba(214, 106, 94, 0.65);
  background: rgba(196, 43, 28, 0.25);
  color: #ffb8b0;
}
.lt-row {
  display: flex;
  align-items: flex-start;
  gap: 8px;
}
.lt-k {
  flex: none;
  width: 30px;
  padding-top: 2px;
  font-size: 11px;
  color: var(--ia-text-3);
}
.lt-tags,
.lt-ops {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
}
.lt-bond {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 20px;
  padding: 0 6px;
  border-radius: 4px;
  border: 1px solid var(--ia-line-2);
  background: var(--ia-raise);
  color: var(--ia-text-2);
  font-size: 11px;
}
.lt-bond.banned {
  opacity: 0.48;
  text-decoration: line-through;
}
.lt-bgroup.req-ban {
  border-color: rgba(232, 93, 93, 0.42);
}
.lt-bgroup em.ban {
  color: #f3a6a6;
}
.lt-bond.req-ban {
  border-color: rgba(232, 93, 93, 0.35);
  background: rgba(154, 38, 38, 0.16);
  color: #f3b5b5;
}
.lt-bond.req-ban.unmet {
  border-color: rgba(232, 93, 93, 0.72);
  background: rgba(180, 46, 46, 0.28);
  color: #ffd5d5;
}
.lt-ceil-mode {
  padding: 2px 6px;
  border-radius: 4px;
  background: rgba(159, 180, 204, 0.14);
  border: 1px solid var(--ia-accent-dim);
  color: var(--ia-text-2);
  font-size: 10.5px;
}
.lt-bgroup,
.lt-mgroup {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 3px;
  padding: 2px 5px;
  border: 1px dashed var(--ia-line-3);
  border-radius: 5px;
}
.lt-bgroup em,
.lt-mg-tag {
  font-style: normal;
  font-size: 10px;
  color: var(--ia-accent);
  padding: 0 2px;
}
.lt-band {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 22px;
  padding: 0 7px 0 3px;
  border-radius: 11px;
  border: 1px solid var(--ia-line-2);
  background: var(--ia-raise);
  color: var(--ia-text-2);
  font-size: 11px;
}
.lt-op {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 5px 0 2px;
  border-radius: 5px;
  border: 1px solid var(--ia-line-2);
  background: var(--ia-raise);
  color: var(--ia-text-2);
  font-size: 11px;
}
.lt-op.elite,
.lt-edit-op.elite {
  border-color: rgba(226, 176, 78, 0.62);
}
.lt-op.banned {
  opacity: 0.5;
}
.lt-op-face {
  width: 20px;
  height: 20px;
  flex: none;
  border-radius: 3px;
  overflow: hidden;
  background: #0f1216;
  display: grid;
  place-items: center;
}
.lt-op-face img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.lt-op-letter {
  font-size: 10px;
  color: var(--ia-text-3);
}
.lt-badge {
  font-style: normal;
  font-size: 9.5px;
  padding: 0 3px;
  border-radius: 3px;
}
.lt-badge.req {
  background: rgba(226, 176, 78, 0.2);
  color: #f0c975;
}
.lt-badge.ban {
  background: rgba(214, 106, 94, 0.22);
  color: #e4978e;
}
.lt-ceil-tag {
  padding: 2px 6px;
  border-radius: 4px;
  background: rgba(226, 176, 78, 0.1);
  border: 1px solid rgba(226, 176, 78, 0.3);
  color: #dfc384;
  font-size: 11px;
}
.lt-notes-preview {
  margin: 2px 0 0;
  padding: 6px 8px;
  border-radius: 5px;
  background: rgba(0, 0, 0, 0.2);
  color: var(--ia-text-2);
  font-size: 11.5px;
  line-height: 1.5;
  white-space: pre-wrap;
}

/* ── 编辑器 ── */
.lt-editor {
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.lt-block {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 11px;
  border: 1px solid var(--ia-line-2);
  border-radius: 8px;
  background: var(--ia-bg-1);
}
.lt-form-row {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 10px;
}
.lt-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.lt-label {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--ia-text-2);
}
.lt-count {
  font-size: 11px;
  color: var(--ia-text-3);
  font-variant-numeric: tabular-nums;
}
.lt-input,
.lt-textarea {
  padding: 5px 8px;
  border: 1px solid var(--ia-line-2);
  border-radius: 6px;
  background: var(--ia-bg);
  color: var(--ia-text);
  font: inherit;
  font-size: 12px;
  outline: none;
}
.lt-input.sm {
  height: 26px;
  padding: 0 8px;
  font-size: 11.5px;
}
.lt-base-score {
  width: 120px;
}
.lt-editor summary {
  list-style: none;
  min-height: 18px;
  color: var(--ia-text-3);
  user-select: none;
  cursor: pointer;
}
.lt-editor summary:hover,
.lt-editor summary:hover .lt-label {
  color: var(--ia-text);
}
.lt-editor details.lt-block {
  padding: 8px 11px;
}
.lt-penalty-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 315px), 1fr));
  gap: 3px 14px;
  margin-top: 6px;
}
.lt-penalty-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto 64px;
  align-items: center;
  gap: 6px;
  min-height: 28px;
  border-top: 1px solid var(--ia-line-2);
}
.lt-limit-label {
  color: var(--ia-text-2);
  font-size: 11px;
  overflow-wrap: anywhere;
}
.lt-input.lt-penalty-input,
.lt-input.lt-rule-penalty {
  width: 64px;
  height: 24px;
  padding: 0 4px;
  font-variant-numeric: tabular-nums;
}
.lt-input:focus,
.lt-textarea:focus {
  border-color: var(--ia-accent-dim);
}
.lt-textarea {
  resize: vertical;
  min-height: 68px;
  line-height: 1.5;
}
.lt-seg {
  display: inline-flex;
  padding: 2px;
  gap: 2px;
  border-radius: 6px;
  background: var(--ia-bg);
  border: 1px solid var(--ia-line-2);
}
.lt-seg-btn {
  height: 24px;
  padding: 0 10px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--ia-text-3);
  font: inherit;
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}
.lt-seg-btn.on {
  background: rgba(159, 180, 204, 0.2);
  color: var(--ia-text);
}
.lt-seg.sm {
  padding: 1px;
}
.lt-seg-btn.sm {
  height: 20px;
  padding: 0 7px;
  font-size: 10.5px;
  font-weight: 500;
}
.lt-sec-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.lt-mini-btn {
  height: 22px;
  padding: 0 8px;
  border: 1px solid var(--ia-line-2);
  border-radius: 5px;
  background: var(--ia-raise);
  color: var(--ia-text-2);
  font: inherit;
  font-size: 11px;
  cursor: pointer;
}
.lt-mini-btn:hover {
  border-color: var(--ia-line-3);
  color: var(--ia-text);
}
.lt-mini-btn.on {
  border-color: var(--ia-accent-dim);
  background: rgba(159, 180, 204, 0.18);
  color: var(--ia-text);
}
.lt-bond-section {
  display: flex;
  align-items: flex-start;
  gap: 7px;
}
.lt-sub-k {
  flex: none;
  width: 28px;
  padding-top: 3px;
  font-size: 11px;
  color: var(--ia-text-3);
}
.lt-chip-wrap {
  flex: 1;
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.lt-bchip {
  height: 24px;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 0 7px;
  border: 1px solid var(--ia-line-2);
  border-radius: 5px;
  background: transparent;
  color: var(--ia-text-3);
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;
}
.lt-bchip.sm {
  height: 22px;
  padding: 0 6px;
  font-size: 11px;
}
.lt-bchip:hover {
  border-color: var(--ia-line-3);
  color: var(--ia-text-2);
}
.lt-bchip.on {
  border-color: var(--ia-accent-dim);
  background: rgba(159, 180, 204, 0.18);
  color: var(--ia-text);
}
.lt-bchip.on-ban {
  border-color: rgba(232, 93, 93, 0.65);
  background: rgba(164, 42, 42, 0.26);
  color: #ffd5d5;
}
.lt-edit-op.req-ban {
  border-color: rgba(232, 93, 93, 0.55);
}
.lt-transfer {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 11px;
  border: 1px solid var(--ia-accent-dim);
  border-radius: 8px;
  background: var(--ia-bg-1);
}
.lt-file-hidden {
  display: none;
}
.lt-textarea.sm {
  min-height: 54px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11px;
}
.lt-transfer-acts {
  display: flex;
  align-items: center;
  gap: 6px;
}
.lt-import-stat {
  font-size: 11px;
}
.lt-import-stat.ok {
  color: #79d8a9;
}
.lt-import-stat.bad {
  color: #e99a92;
}
.lt-ceil-env {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding-top: 5px;
  border-top: 1px dashed var(--ia-line-2);
}
.lt-bchip.banned {
  border-style: dashed;
}
.lt-subcard {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  border: 1px solid var(--ia-line-2);
  border-radius: 6px;
  background: var(--ia-bg);
}
.lt-subcard.active,
.lt-block.active {
  border-color: var(--ia-accent-dim);
}
.lt-subcard-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  color: var(--ia-text-2);
}
.lt-sub-title {
  font-weight: 600;
}
.lt-stepper {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--ia-text-3);
}
.lt-stepper button {
  width: 18px;
  height: 18px;
  padding: 0;
  border: 1px solid var(--ia-line-2);
  border-radius: 4px;
  background: var(--ia-raise);
  color: var(--ia-text-2);
  font: inherit;
  cursor: pointer;
}
.lt-stepper button:disabled {
  opacity: 0.35;
  cursor: default;
}
.lt-stepper b {
  min-width: 12px;
  text-align: center;
  color: var(--ia-text);
}
.lt-chk {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: var(--ia-text-2);
  cursor: pointer;
}
.lt-del-inline {
  border: 0;
  background: transparent;
  color: #c4897a;
  font: inherit;
  font-size: 11px;
  cursor: pointer;
}
.lt-del-inline:hover {
  color: #e4978e;
}
.lt-picked-ops {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}
.lt-edit-op {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 26px;
  padding: 0 4px 0 3px;
  border: 1px solid var(--ia-line-2);
  border-radius: 5px;
  background: var(--ia-raise);
  color: var(--ia-text);
  font-size: 11.5px;
}
.lt-flag {
  height: 18px;
  padding: 0 4px;
  border: 1px solid var(--ia-line-2);
  border-radius: 3px;
  background: transparent;
  color: var(--ia-text-3);
  font: inherit;
  font-size: 10px;
  cursor: pointer;
}
.lt-flag.on {
  border-color: rgba(226, 176, 78, 0.6);
  background: rgba(226, 176, 78, 0.2);
  color: #f4cc74;
}
.lt-flag.elite.on {
  border-color: rgba(226, 176, 78, 0.75);
  background: rgba(226, 176, 78, 0.28);
  color: #ffe093;
}
.lt-op-x {
  width: 18px;
  height: 18px;
  padding: 0;
  border: 0;
  border-radius: 3px;
  background: transparent;
  color: var(--ia-text-3);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.lt-op-x:hover {
  background: rgba(255, 255, 255, 0.08);
  color: var(--ia-text);
}
.lt-muted {
  margin: 0;
  font-size: 11px;
  color: var(--ia-text-3);
}
.lt-band-picker {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  border: 1px solid var(--ia-line-2);
  border-radius: 6px;
  background: var(--ia-bg);
}
.lt-band-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(112px, 1fr));
  gap: 4px;
  max-height: 170px;
  overflow-y: auto;
}
.lt-band-opt {
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 4px 6px;
  border: 1px solid var(--ia-line-2);
  border-radius: 5px;
  background: var(--ia-raise);
  color: var(--ia-text-2);
  font: inherit;
  font-size: 11px;
  text-align: left;
  cursor: pointer;
}
.lt-band-opt.on {
  border-color: var(--ia-accent-dim);
  background: rgba(159, 180, 204, 0.2);
  color: var(--ia-text);
}
.lt-band-opt-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.lt-pool-box {
  display: flex;
  flex-direction: column;
  gap: 7px;
  margin-top: 2px;
  padding-top: 8px;
  border-top: 1px solid var(--ia-line);
}
.lt-pool-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
}
.lt-target-tag {
  padding: 2px 6px;
  border-radius: 4px;
  background: rgba(159, 180, 204, 0.14);
  color: var(--ia-text-2);
  font-size: 11px;
}
.lt-pool-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(54px, 1fr));
  gap: 5px;
  max-height: 280px;
  overflow-y: auto;
  padding-right: 2px;
}
.lt-pool-tile {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 3px;
  padding: 4px 3px;
  border: 1px solid var(--ia-line-2);
  border-radius: 6px;
  background: var(--ia-bg);
  color: var(--ia-text-2);
  font: inherit;
  cursor: pointer;
}
.lt-pool-tile:hover {
  border-color: var(--ia-line-3);
  color: var(--ia-text);
}
.lt-pool-tile.picked {
  border-color: var(--ia-accent);
  background: rgba(159, 180, 204, 0.18);
  color: var(--ia-text);
}
.lt-pool-tile.banned {
  opacity: 0.48;
}
.lt-pool-face {
  position: relative;
  width: 38px;
  height: 38px;
  border-radius: 4px;
  overflow: hidden;
  background: #0f1216;
  display: grid;
  place-items: center;
}
.lt-pool-face img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.lt-pool-tier {
  position: absolute;
  right: 1px;
  bottom: 1px;
  padding: 0 2px;
  border-radius: 2px;
  background: rgba(8, 9, 11, 0.84);
  color: #ebd08f;
  font-size: 8.5px;
  line-height: 1.2;
}
.lt-pool-name {
  width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: center;
  font-size: 10px;
}
.lt-equip-owner {
  flex: 1 1 145px;
  min-width: 0;
  cursor: pointer;
}
.lt-equip-picked .priority {
  order: -1;
  border-color: rgba(226, 176, 78, 0.62);
}
.lt-equip-pool {
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 145px), 1fr));
  max-height: 230px;
}
.lt-equip-pool .lt-pool-tile {
  flex-direction: row;
  gap: 5px;
  padding: 4px 6px;
}
.lt-equip-pool .lt-pool-name {
  text-align: left;
  font-size: 11px;
}
.lt-equip-tier,
.lt-equip-warning {
  flex: none;
  color: #ebd08f;
  font-size: 11px;
}
.lt-foot {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
</style>
