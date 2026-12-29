<script setup lang="ts">
/**
 * 游戏画面覆盖层（ADR-0199、ADR-0254）。路线按棋盘投影，抓卡提醒置于视口顶部。
 * 两者独立显示，整个窗口始终允许鼠标穿透。
 */
import { computed, onMounted, onUnmounted, ref } from "vue";
import { listen, type UnlistenFn } from "../runtime";
import { api, type RouteOverlayState } from "../api";

const overlay = ref<RouteOverlayState | null>(null);
const payload = computed(() => overlay.value?.payload);
/** 视口尺寸（CSS px）：窗口就是游戏客户区，归一化坐标乘它才是屏幕位置 */
const vw = ref(1);
const vh = ref(1);
let unlisten: UnlistenFn | null = null;

function readViewport() {
  vw.value = Math.max(1, window.innerWidth);
  vh.value = Math.max(1, window.innerHeight);
}

onMounted(async () => {
  readViewport();
  window.addEventListener("resize", readViewport);
  unlisten = await listen<RouteOverlayState>("route-overlay", (e) => {
    overlay.value = e.payload;
  });
  // 只在尚未收到广播时用快照补首屏，避免旧请求把已经收起的提醒重新画出来。
  const snap = await api.routeOverlayState().catch(() => null);
  overlay.value ??= snap;
});

onUnmounted(() => {
  window.removeEventListener("resize", readViewport);
  unlisten?.();
  unlisten = null;
});

/** 棋盘格 → 窗口 CSS 像素（单应投影） */
function project(x: number, y: number): [number, number] {
  const h = payload.value?.homography;
  if (!h || h.length !== 9) return [0, 0];
  const d = h[6] * x + h[7] * y + h[8];
  if (Math.abs(d) < 1e-9) return [0, 0];
  const u = (h[0] * x + h[1] * y + h[2]) / d;
  const v = (h[3] * x + h[4] * y + h[5]) / d;
  return [u * vw.value, v * vh.value];
}

function pts(points: [number, number][]): string {
  return points.map(([x, y]) => project(x, y).map((n) => n.toFixed(1)).join(",")).join(" ");
}

/** 线宽跟着窗口走：底图 910 宽时的 3 px 在 2560 屏上约 8 px，细了看不见、粗了糊住格子 */
const k = computed(() => vw.value / 910);
const halo = computed(() => 6 * k.value);
const line = computed(() => 3 * k.value);
const dash = computed(() => `${(9 * k.value).toFixed(1)} ${(7 * k.value).toFixed(1)}`);
const dot = computed(() => 6 * k.value);
const svgBox = computed(() => `0 0 ${vw.value} ${vh.value}`);
</script>

<template>
  <div v-if="overlay?.visible" class="ov">
    <svg v-if="payload && payload.homography.length === 9" :viewBox="svgBox" preserveAspectRatio="none">
      <!-- 先铺一层深色描边：实机图很亮（雪地 / 街道），细线在上面几乎看不见 -->
      <polyline
        v-for="(s, i) in payload.strokes"
        :key="'h' + i"
        :points="pts(s.points)"
        fill="none"
        stroke="#0b0d12"
        stroke-opacity="0.55"
        :stroke-width="halo"
        :stroke-dasharray="s.dashed ? dash : undefined"
        stroke-linejoin="round"
        stroke-linecap="round"
      />
      <polyline
        v-for="(s, i) in payload.strokes"
        :key="'c' + i"
        :points="pts(s.points)"
        fill="none"
        :stroke="s.color"
        :stroke-width="line"
        :stroke-dasharray="s.dashed ? dash : undefined"
        stroke-linejoin="round"
        stroke-linecap="round"
      />
      <!-- 原地不动的路线（首领）：标一枚点 -->
      <circle
        v-for="(m, i) in payload.markers"
        :key="'m' + i"
        :cx="project(m.x, m.y)[0]"
        :cy="project(m.x, m.y)[1]"
        :r="dot"
        :fill="m.color"
        stroke="#0b0d12"
        :stroke-width="line"
      />
    </svg>
    <div v-if="overlay.shop.length" class="shop-overlay">
      <span v-if="overlay.shop[0].kind === 'preview'" class="shop-preview-label">商店预览</span>
      <span v-for="item in overlay.shop" :key="item.slot ?? item.name" class="shop-target" :class="item.kind">
        <small v-if="item.equipment" class="shop-item-label">装</small>
        <small v-if="item.golden" class="shop-golden">{{ item.equipment ? "金色" : "精锐" }}</small>
        <span>{{ item.name }}<small v-if="item.count > 1"> ×{{ item.count }}</small></span>
        <small v-if="item.frozen" class="shop-frozen">冻</small>
        <span class="shop-price">
          {{ item.price === 0 ? (item.count > 1 ? "含免费" : "免费") : `${item.price} 金${item.count > 1 ? "起" : ""}` }}
        </span>
      </span>
    </div>
  </div>
</template>

<style scoped>
/* 整窗透明，仅显示路线和抓卡目标 */
:global(html[data-window="hud-overlay"]),
:global(html[data-window="hud-overlay"] body) {
  background: transparent;
}

.ov {
  position: fixed;
  inset: 0;
  pointer-events: none;
}

.ov svg {
  display: block;
  width: 100%;
  height: 100%;
  overflow: visible;
}

.shop-overlay {
  position: absolute;
  inset: 2.4vh 0 auto;
  width: max-content;
  max-width: 94%;
  margin: auto;
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 0.45em 1.2em;
  padding: 0.5em 0.85em;
  background: rgba(13, 18, 26, 0.94);
  border: 1px solid rgba(255, 255, 255, 0.2);
  border-radius: 8px;
  box-shadow: 0 3px 12px rgba(0, 0, 0, 0.35);
  font-size: clamp(14px, min(1vw, 1.9vh), 24px);
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  line-height: 1.3;
}
.shop-target {
  display: inline-flex;
  gap: 0.5em;
  align-items: baseline;
  white-space: nowrap;
  color: #1be0b0;
  padding-left: 0.45em;
  border-left: 0.16em solid;
}
.shop-preview-label,
.shop-target.preview {
  color: #e0e7f2;
}
.shop-golden,
.shop-target.required {
  color: #ffc345;
}
.shop-frozen,
.shop-target.transit {
  color: #62b5ff;
}
.shop-item-label {
  padding: 0 0.18em;
  border: 1px solid;
  border-radius: 3px;
  font-size: 0.75em;
}
.shop-price {
  font-size: 0.85em;
  color: #f0f3f8;
}
</style>
