<script setup lang="ts">
import { computed, ref } from 'vue';
import type {
  CellVariant,
  Color,
  FieldProjectData,
  FieldVariant,
  RoomObstacle,
  ToppleDirection,
} from '@domino-art/shared';
import { FT_PER_M, computeFieldFit, countFieldColors, totalDominoCount } from '@domino-art/shared';
import SetupListPanel from '@/components/field/SetupListPanel.vue';
import BuildInstructionsPanel from '@/components/field/BuildInstructionsPanel.vue';
import { generateGridInWorker, loadImageData } from '@/workers/imageEngine';

const props = defineProps<{
  projectData: FieldProjectData;
  colors: Color[];
  imageDataUrl?: string | null;
  readonly?: boolean;
}>();

const emit = defineEmits<{
  update: [FieldProjectData];
  generate: [string[]];
}>();

const rows = ref(props.projectData.rows);
const cols = ref(props.projectData.cols);
const toppleDirection = ref<ToppleDirection>(props.projectData.toppleDirection ?? 'horizontal');
const fieldVariant = ref<FieldVariant>(props.projectData.fieldVariant ?? 'standard');
const activeColorId = ref(props.colors[0]?.id ?? null);
const tool = ref<'paint' | 'fill' | 'select' | 'variant'>('paint');
const blockSize = ref(0);
const generating = ref(false);
const selectedForReplace = ref<string | null>(null);
const fileInput = ref<HTMLInputElement | null>(null);
const variantChoice = ref<CellVariant | 'clear'>('diagonal');
const variantSelection = ref<Set<number>>(new Set());
const dragAnchor = ref<number | null>(null);

const colorMap = computed(() => new Map(props.colors.map((color) => [color.id, color])));
const room = computed(() => props.projectData.room ?? null);
const fit = computed(() => computeFieldFit(props.projectData, room.value));
const fieldWFt = computed(() => fit.value.fieldWidthM * FT_PER_M);
const fieldDFt = computed(() => fit.value.fieldDepthM * FT_PER_M);
const activePalette = computed(() =>
  props.colors.filter((color) => props.projectData.selectedColorIds.includes(color.id)),
);
const setupList = computed(() => countFieldColors(props.projectData, props.colors));
const total = computed(() => totalDominoCount(props.projectData.cells));

function emitUpdate(cells: (string | null)[]) {
  emit('update', { ...props.projectData, rows: rows.value, cols: cols.value, cells });
}

function setToppleDirection(value: ToppleDirection) {
  toppleDirection.value = value;
  emit('update', { ...props.projectData, toppleDirection: value });
}

function setFieldVariant(value: FieldVariant) {
  fieldVariant.value = value;
  emit('update', { ...props.projectData, fieldVariant: value });
}

function resizeGrid() {
  const oldCells = props.projectData.cells;
  const oldVariants = props.projectData.cellVariants;
  const oldRows = props.projectData.rows;
  const oldCols = props.projectData.cols;
  const remap = <T,>(source: (T | null)[] | undefined, index: number): T | null => {
    if (!source) return null;
    const row = Math.floor(index / cols.value);
    const col = index % cols.value;
    if (row < oldRows && col < oldCols) return source[row * oldCols + col] ?? null;
    return null;
  };
  const length = rows.value * cols.value;
  const cells = Array.from({ length }, (_, index) => remap(oldCells, index));
  const cellVariants = oldVariants ? Array.from({ length }, (_, index) => remap(oldVariants, index)) : undefined;
  variantSelection.value = new Set();
  emit('update', { ...props.projectData, rows: rows.value, cols: cols.value, cells, cellVariants });
}

function onCellClick(index: number) {
  if (props.readonly || tool.value === 'variant') return;
  const cells = [...props.projectData.cells];
  if (tool.value === 'fill') {
    floodFill(cells, index, activeColorId.value);
  } else if (tool.value === 'select') {
    selectedForReplace.value = cells[index];
  } else {
    cells[index] = activeColorId.value;
  }
  emitUpdate(cells);
}

function rectIndices(a: number, b: number): Set<number> {
  const rowA = Math.floor(a / cols.value);
  const colA = a % cols.value;
  const rowB = Math.floor(b / cols.value);
  const colB = b % cols.value;
  const indices = new Set<number>();
  for (let row = Math.min(rowA, rowB); row <= Math.max(rowA, rowB); row += 1) {
    for (let col = Math.min(colA, colB); col <= Math.max(colA, colB); col += 1) {
      indices.add(row * cols.value + col);
    }
  }
  return indices;
}

function onCellMouseDown(index: number) {
  if (props.readonly || tool.value !== 'variant') return;
  dragAnchor.value = index;
  variantSelection.value = rectIndices(index, index);
}

function onCellMouseEnter(index: number) {
  if (dragAnchor.value === null) return;
  variantSelection.value = rectIndices(dragAnchor.value, index);
}

function endVariantDrag() {
  dragAnchor.value = null;
}

function setRoomEnabled(on: boolean) {
  emit('update', {
    ...props.projectData,
    room: on ? { widthFt: 12, depthFt: 10, obstacles: [] } : null,
  });
}

function setRoomDim(key: 'widthFt' | 'depthFt', value: number) {
  if (!room.value || !Number.isFinite(value)) return;
  emit('update', {
    ...props.projectData,
    room: { ...room.value, [key]: Math.max(1, value) },
  });
}

const roomSvg = ref<SVGSVGElement | null>(null);
const draftObstacle = ref<{ x: number; z: number; w: number; d: number } | null>(null);
let drawStart: { x: number; z: number } | null = null;

function roomPoint(event: PointerEvent): { x: number; z: number } | null {
  const svg = roomSvg.value;
  if (!svg || !room.value) return null;
  const rect = svg.getBoundingClientRect();
  return {
    x: Math.min(Math.max(((event.clientX - rect.left) / rect.width) * room.value.widthFt, 0), room.value.widthFt),
    z: Math.min(Math.max(((event.clientY - rect.top) / rect.height) * room.value.depthFt, 0), room.value.depthFt),
  };
}

function onRoomPointerDown(event: PointerEvent) {
  if (props.readonly) return;
  drawStart = roomPoint(event);
  draftObstacle.value = null;
}

function onRoomPointerMove(event: PointerEvent) {
  if (!drawStart) return;
  const p = roomPoint(event);
  if (!p) return;
  draftObstacle.value = {
    x: Math.min(drawStart.x, p.x),
    z: Math.min(drawStart.z, p.z),
    w: Math.abs(p.x - drawStart.x),
    d: Math.abs(p.z - drawStart.z),
  };
}

function onRoomPointerUp() {
  const draft = draftObstacle.value;
  if (room.value && draft && draft.w > 0.2 && draft.d > 0.2) {
    const obstacle: RoomObstacle = {
      id: crypto.randomUUID(),
      xFt: draft.x,
      zFt: draft.z,
      widthFt: draft.w,
      depthFt: draft.d,
      label: `Obstacle ${room.value.obstacles.length + 1}`,
    };
    emit('update', {
      ...props.projectData,
      room: { ...room.value, obstacles: [...room.value.obstacles, obstacle] },
    });
  }
  drawStart = null;
  draftObstacle.value = null;
}

function removeObstacle(id: string) {
  if (!room.value) return;
  emit('update', {
    ...props.projectData,
    room: { ...room.value, obstacles: room.value.obstacles.filter((o) => o.id !== id) },
  });
}

function applyVariantToSelection() {
  if (!variantSelection.value.size) return;
  const length = props.projectData.rows * props.projectData.cols;
  const cellVariants: (CellVariant | null)[] = props.projectData.cellVariants
    ? [...props.projectData.cellVariants]
    : Array.from({ length }, () => null);
  const value = variantChoice.value === 'clear' ? null : variantChoice.value;
  for (const index of variantSelection.value) cellVariants[index] = value;
  emit('update', { ...props.projectData, cellVariants });
}

function floodFill(cells: (string | null)[], startIndex: number, colorId: string | null) {
  const target = cells[startIndex];
  if (target === colorId) return;
  const stack = [startIndex];
  while (stack.length) {
    const index = stack.pop()!;
    if (cells[index] !== target) continue;
    cells[index] = colorId;
    const row = Math.floor(index / cols.value);
    const col = index % cols.value;
    if (col > 0) stack.push(index - 1);
    if (col < cols.value - 1) stack.push(index + 1);
    if (row > 0) stack.push(index - cols.value);
    if (row < rows.value - 1) stack.push(index + cols.value);
  }
}

function replaceSelectedColor() {
  if (!selectedForReplace.value || !activeColorId.value) return;
  const cells = props.projectData.cells.map((cell) =>
    cell === selectedForReplace.value ? activeColorId.value : cell,
  );
  selectedForReplace.value = null;
  emitUpdate(cells);
}

function togglePaletteColor(colorId: string) {
  const selected = new Set(props.projectData.selectedColorIds);
  if (selected.has(colorId)) selected.delete(colorId);
  else selected.add(colorId);
  emit('update', { ...props.projectData, selectedColorIds: [...selected] });
}

async function generateFromImage() {
  const imageUrl = props.imageDataUrl ?? props.projectData.sourceImageId;
  if (!imageUrl) return;
  generating.value = true;
  try {
    const image = await loadImageData(imageUrl);
    const palette = activePalette.value.map((color) => ({
      id: color.id,
      name: color.name,
      hex: color.hex,
      code: color.code,
    }));
    const result = await generateGridInWorker({
      imageData: image.data,
      width: image.width,
      height: image.height,
      rows: rows.value,
      cols: cols.value,
      palette,
      mode: props.projectData.matchMode,
    });
    emit('generate', result.cells);
  } finally {
    generating.value = false;
  }
}

function onImageSelected(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    const dataUrl = reader.result as string;
    emit('update', { ...props.projectData, sourceImageId: dataUrl });
  };
  reader.readAsDataURL(file);
}

function exportCsv() {
  const lines = ['Color,Needed,Owned,Status'];
  for (const entry of setupList.value) {
    lines.push(`${entry.colorName},${entry.needed},${entry.owned},${entry.notEnough ? 'NOT ENOUGH' : 'OK'}`);
  }
  downloadText('setup-list.csv', lines.join('\n'));
}

function downloadText(filename: string, content: string) {
  const blob = new Blob([content], { type: 'text/plain' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}
</script>

<template>
  <v-container fluid class="pa-4">
    <v-row>
      <v-col cols="12" lg="8">
        <v-card class="pa-4 mb-4 no-print">
          <v-row dense align="center">
            <v-col cols="6" md="2">
              <v-text-field v-model.number="rows" type="number" label="Rows" min="1" @change="resizeGrid" />
            </v-col>
            <v-col cols="6" md="2">
              <v-text-field v-model.number="cols" type="number" label="Columns" min="1" @change="resizeGrid" />
            </v-col>
            <v-col cols="6" md="2">
              <v-select
                :model-value="toppleDirection"
                :items="[
                  { title: 'Horizontal \u2192', value: 'horizontal' },
                  { title: 'Vertical \u2193', value: 'vertical' },
                ]"
                label="Topple direction"
                :disabled="readonly"
                @update:model-value="setToppleDirection"
              />
            </v-col>
            <v-col cols="6" md="2">
              <v-select
                :model-value="fieldVariant"
                :items="[
                  { title: 'Standard', value: 'standard' },
                  { title: 'Crossover', value: 'crossover' },
                  { title: 'Diagonal', value: 'diagonal' },
                  { title: 'Circle', value: 'circle' },
                ]"
                label="Field type"
                :disabled="readonly"
                @update:model-value="setFieldVariant"
              />
            </v-col>
            <v-col cols="6" md="2">
              <v-select
                v-model="tool"
                :items="[
                  { title: 'Paint', value: 'paint' },
                  { title: 'Fill', value: 'fill' },
                  { title: 'Select color', value: 'select' },
                  { title: 'Variant', value: 'variant' },
                ]"
                label="Tool"
              />
            </v-col>
            <v-col cols="12" md="2">
              <v-btn prepend-icon="mdi-image" @click="fileInput?.click()">Upload image</v-btn>
              <input ref="fileInput" type="file" accept="image/*" hidden @change="onImageSelected" />
            </v-col>
            <v-col cols="12" md="2">
              <v-btn color="primary" :loading="generating" @click="generateFromImage">Generate field</v-btn>
            </v-col>
          </v-row>
          <v-row dense class="mt-2">
            <v-col cols="12">
              <div class="d-flex flex-wrap ga-2">
                <v-chip
                  v-for="color in colors"
                  :key="color.id"
                  :color="projectData.selectedColorIds.includes(color.id) ? 'primary' : undefined"
                  variant="outlined"
                  @click="togglePaletteColor(color.id)"
                >
                  <span class="swatch mr-2" :style="{ background: color.hex }" />
                  {{ color.name }}
                </v-chip>
              </div>
            </v-col>
          </v-row>
          <v-row dense class="mt-2">
            <v-col cols="12">
              <div class="d-flex flex-wrap ga-2">
                <v-btn
                  v-for="color in activePalette"
                  :key="`active-${color.id}`"
                  size="small"
                  :variant="activeColorId === color.id ? 'flat' : 'outlined'"
                  :color="activeColorId === color.id ? 'primary' : undefined"
                  @click="activeColorId = color.id"
                >
                  <span class="swatch mr-2" :style="{ background: color.hex }" />
                  {{ color.code || color.name }}
                </v-btn>
                <v-btn v-if="selectedForReplace" size="small" color="secondary" @click="replaceSelectedColor">
                  Replace selected color
                </v-btn>
              </div>
            </v-col>
          </v-row>
          <v-row v-if="tool === 'variant'" dense class="mt-2" align="center">
            <v-col cols="6" md="3">
              <v-select
                v-model="variantChoice"
                :items="[
                  { title: 'Diagonal (45\u00B0)', value: 'diagonal' },
                  { title: 'Crossover', value: 'crossover' },
                  { title: 'Clear variant', value: 'clear' },
                ]"
                label="Variant"
                density="compact"
                hide-details
              />
            </v-col>
            <v-col cols="6" md="5">
              <v-btn
                size="small"
                color="primary"
                :disabled="!variantSelection.size"
                @click="applyVariantToSelection"
              >
                Apply to {{ variantSelection.size }} cell{{ variantSelection.size === 1 ? '' : 's' }}
              </v-btn>
              <span class="text-caption ml-3">Drag on the grid to select a region</span>
            </v-col>
          </v-row>
        </v-card>

        <v-card class="pa-4 mb-4 no-print">
          <div class="d-flex justify-space-between align-center flex-wrap ga-2">
            <strong>Available space</strong>
            <v-switch
              :model-value="!!room"
              label="Plan my space"
              color="primary"
              density="compact"
              hide-details
              :disabled="readonly"
              @update:model-value="setRoomEnabled(!!$event)"
            />
          </div>
          <template v-if="room">
            <v-row dense align="center" class="mt-1">
              <v-col cols="6" md="3">
                <v-text-field
                  :model-value="room.widthFt"
                  type="number"
                  label="Room width (ft)"
                  min="1"
                  density="compact"
                  hide-details
                  :disabled="readonly"
                  @update:model-value="setRoomDim('widthFt', Number($event))"
                />
              </v-col>
              <v-col cols="6" md="3">
                <v-text-field
                  :model-value="room.depthFt"
                  type="number"
                  label="Room depth (ft)"
                  min="1"
                  density="compact"
                  hide-details
                  :disabled="readonly"
                  @update:model-value="setRoomDim('depthFt', Number($event))"
                />
              </v-col>
              <v-col cols="12" md="6">
                <div class="d-flex flex-wrap ga-1">
                  <v-chip size="small" variant="outlined">
                    Field {{ fieldWFt.toFixed(1) }} × {{ fieldDFt.toFixed(1) }} ft
                  </v-chip>
                  <v-chip v-if="!fit.fits" size="small" color="error">
                    Doesn't fit — needs {{ (fit.minWidthM * FT_PER_M).toFixed(1) }} ×
                    {{ (fit.minDepthM * FT_PER_M).toFixed(1) }} ft minimum
                  </v-chip>
                  <v-chip v-else-if="fit.overlappingObstacles.length" size="small" color="warning">
                    Overlaps {{ fit.overlappingObstacles.join(', ') }}
                  </v-chip>
                  <v-chip v-else-if="fit.compressed" size="small" color="warning">
                    Compressed spacing ({{ (fit.colGapM * 1000).toFixed(1) }} mm gaps)
                  </v-chip>
                  <v-chip v-else size="small" color="success">Fits</v-chip>
                </div>
              </v-col>
            </v-row>
            <div class="room-sketch-wrapper mt-3">
              <svg
                ref="roomSvg"
                class="room-sketch"
                :viewBox="`0 0 ${room.widthFt} ${room.depthFt}`"
                preserveAspectRatio="xMidYMid meet"
                :style="{ aspectRatio: `${room.widthFt} / ${room.depthFt}` }"
                @pointerdown.prevent="onRoomPointerDown"
                @pointermove="onRoomPointerMove"
                @pointerup="onRoomPointerUp"
                @pointerleave="onRoomPointerUp"
              >
                <rect
                  x="0"
                  y="0"
                  :width="room.widthFt"
                  :height="room.depthFt"
                  fill="#1f2937"
                  stroke="#4b5563"
                  vector-effect="non-scaling-stroke"
                />
                <!-- Field footprint, centered -->
                <rect
                  :x="(room.widthFt - fieldWFt) / 2"
                  :y="(room.depthFt - fieldDFt) / 2"
                  :width="fieldWFt"
                  :height="fieldDFt"
                  :fill="!fit.fits ? '#ef4444' : fit.overlappingObstacles.length ? '#f59e0b' : '#22c55e'"
                  fill-opacity="0.25"
                  :stroke="!fit.fits ? '#ef4444' : fit.overlappingObstacles.length ? '#f59e0b' : '#22c55e'"
                  vector-effect="non-scaling-stroke"
                />
                <g v-for="obstacle in room.obstacles" :key="obstacle.id">
                  <rect
                    :x="obstacle.xFt"
                    :y="obstacle.zFt"
                    :width="obstacle.widthFt"
                    :height="obstacle.depthFt"
                    fill="#6b7280"
                    fill-opacity="0.7"
                    stroke="#9ca3af"
                    vector-effect="non-scaling-stroke"
                    style="cursor: pointer"
                    @pointerdown.stop="removeObstacle(obstacle.id)"
                  >
                    <title>{{ obstacle.label }} — click to remove</title>
                  </rect>
                </g>
                <rect
                  v-if="draftObstacle"
                  :x="draftObstacle.x"
                  :y="draftObstacle.z"
                  :width="draftObstacle.w"
                  :height="draftObstacle.d"
                  fill="#9ca3af"
                  fill-opacity="0.4"
                  stroke="#d1d5db"
                  stroke-dasharray="4 3"
                  vector-effect="non-scaling-stroke"
                />
              </svg>
              <p class="text-caption mt-1 mb-0">
                Drag to draw obstacles (furniture, columns); click an obstacle to remove it.
              </p>
            </div>
          </template>
        </v-card>

        <v-card class="pa-3">
          <div class="d-flex justify-space-between mb-2">
            <strong>Field grid</strong>
            <span>{{ total }} dominoes</span>
          </div>
          <div
            class="grid-wrapper"
            :style="{
              display: 'grid',
              gridTemplateColumns: `repeat(${cols}, minmax(12px, 1fr))`,
              gap: '1px',
              maxWidth: '100%',
              overflow: 'auto',
            }"
            @mouseup="endVariantDrag"
            @mouseleave="endVariantDrag"
          >
            <button
              v-for="(cell, index) in projectData.cells"
              :key="index"
              type="button"
              class="grid-cell"
              :class="{
                'cell-selected': tool === 'variant' && variantSelection.has(index),
                'cell-diagonal': projectData.cellVariants?.[index] === 'diagonal',
                'cell-crossover': projectData.cellVariants?.[index] === 'crossover',
              }"
              :style="{
                background: cell ? colorMap.get(cell)?.hex ?? '#333' : '#222',
                aspectRatio: '1',
                minWidth: '12px',
              }"
              @click="onCellClick(index)"
              @mousedown.prevent="onCellMouseDown(index)"
              @mouseenter="onCellMouseEnter(index)"
            >
              <span v-if="cell && colorMap.get(cell)?.code" class="mono" style="font-size: 8px">
                {{ colorMap.get(cell)?.code }}
              </span>
            </button>
          </div>
        </v-card>
      </v-col>

      <v-col cols="12" lg="4">
        <SetupListPanel :entries="setupList" @export-csv="exportCsv" />
        <BuildInstructionsPanel
          class="mt-4"
          :project-data="projectData"
          :colors="colors"
          :block-size="blockSize"
          @update:block-size="blockSize = $event"
        />
      </v-col>
    </v-row>
  </v-container>
</template>

<style scoped>
.swatch {
  display: inline-block;
  width: 14px;
  height: 14px;
  border-radius: 3px;
  border: 1px solid rgba(255, 255, 255, 0.2);
}
.grid-wrapper {
  border: 1px solid rgba(255, 255, 255, 0.1);
}
.room-sketch {
  display: block;
  width: 100%;
  max-height: 320px;
  touch-action: none;
  user-select: none;
}
.grid-cell {
  position: relative;
}
.cell-selected {
  outline: 2px solid #60a5fa;
  outline-offset: -2px;
  z-index: 1;
}
.cell-diagonal::after,
.cell-crossover::after {
  content: '';
  position: absolute;
  inset: 0;
  pointer-events: none;
}
.cell-diagonal::after {
  background-image: repeating-linear-gradient(
    45deg,
    rgba(255, 255, 255, 0.35) 0,
    rgba(255, 255, 255, 0.35) 1px,
    transparent 1px,
    transparent 5px
  );
}
.cell-crossover::after {
  background-image: repeating-linear-gradient(
    90deg,
    rgba(255, 255, 255, 0.35) 0,
    rgba(255, 255, 255, 0.35) 1px,
    transparent 1px,
    transparent 5px
  );
}
</style>
