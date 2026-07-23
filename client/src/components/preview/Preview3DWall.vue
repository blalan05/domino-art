<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import {
  DOMINO_HEIGHT_M,
  DOMINO_THICKNESS_M,
  DOMINO_WIDTH_M,
  type Color,
  type WallProjectData,
} from '@domino-art/shared';

const props = defineProps<{
  projectData: WallProjectData;
  colors: Color[];
}>();

const container = ref<HTMLDivElement | null>(null);
const slowMo = ref(false);
const status = ref('Ready');

interface WallSlot {
  baseX: number;
  baseY: number;
  angle: number;
  omega: number;
  /** Sim time at which this domino is struck by the collapse wave. */
  startTime: number;
  falling: boolean;
  fallen: boolean;
}

let renderer: THREE.WebGLRenderer | null = null;
let scene: THREE.Scene | null = null;
let camera: THREE.PerspectiveCamera | null = null;
let controls: OrbitControls | null = null;
let instancedMesh: THREE.InstancedMesh | null = null;
let animationId = 0;
let resizeObserver: ResizeObserver | null = null;
let slots: WallSlot[] = [];
let simClock = 0;
let running = false;

const H = DOMINO_HEIGHT_M;
const D = DOMINO_THICKNESS_M;
const GRAVITY = 9.81;
const ALPHA_FACTOR = (1.5 * GRAVITY) / (H * H + D * D);
/** Wall column pitch: thickness + 32 mm wall gap (shared planner constant). */
const WALL_PITCH_M = DOMINO_THICKNESS_M + 0.032;
/** Collapse wave travel time per column and per layer (peel effect). */
const COLUMN_DELAY_S = 0.03;
const LAYER_DELAY_S = 0.012;

const tempMatrix = new THREE.Matrix4();
const stepMatrix = new THREE.Matrix4();

onMounted(() => {
  if (!container.value) return;
  initScene(container.value);
  buildWall();
  animate();
  resizeObserver = new ResizeObserver(() => resizeScene());
  resizeObserver.observe(container.value);
});

watch(
  () => props.projectData,
  () => {
    buildWall();
  },
  { deep: true },
);

onBeforeUnmount(() => {
  cancelAnimationFrame(animationId);
  resizeObserver?.disconnect();
  controls?.dispose();
  disposeWallMesh();
  renderer?.dispose();
});

function initScene(el: HTMLDivElement) {
  const width = el.clientWidth;
  const height = el.clientHeight;
  renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setSize(width, height);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  el.appendChild(renderer.domElement);

  scene = new THREE.Scene();
  scene.background = new THREE.Color('#111827');

  camera = new THREE.PerspectiveCamera(55, width / height, 0.001, 20);

  controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;

  const light = new THREE.DirectionalLight(0xffffff, 1.2);
  light.position.set(2, 4, 3);
  scene.add(light);
  scene.add(new THREE.AmbientLight(0xffffff, 0.35));

  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(6, 6),
    new THREE.MeshStandardMaterial({ color: '#1f2937' }),
  );
  ground.rotation.x = -Math.PI / 2;
  ground.position.y = -0.0005;
  scene.add(ground);
}

function resizeScene() {
  if (!container.value || !renderer || !camera) return;
  const width = container.value.clientWidth;
  const height = container.value.clientHeight;
  if (width === 0 || height === 0) return;
  camera.aspect = width / height;
  camera.updateProjectionMatrix();
  renderer.setSize(width, height);
}

function disposeWallMesh() {
  if (!instancedMesh) return;
  scene?.remove(instancedMesh);
  instancedMesh.geometry.dispose();
  (instancedMesh.material as THREE.Material).dispose();
  instancedMesh = null;
}

/**
 * Column-technique wall: vertical stacks of standing dominos, `width` columns
 * by `layers` levels (Hevesh5 wall tutorial, part 2). Collapse peels along the
 * wall from the trigger end, upper layers lagging slightly behind.
 */
function buildWall() {
  if (!scene) return;
  disposeWallMesh();

  const { layers, width, cells } = props.projectData;
  const gridWidth = width * 5 - 4;
  const colorMap = new Map(props.colors.map((color) => [color.id, color]));

  slots = [];
  simClock = 0;
  running = false;

  const positions: { layer: number; col: number }[] = [];
  for (let layer = 0; layer < layers; layer += 1) {
    for (let col = 0; col < width; col += 1) {
      positions.push({ layer, col });
    }
  }

  if (positions.length === 0) {
    status.value = 'Empty wall';
    return;
  }

  const geometry = new THREE.BoxGeometry(DOMINO_WIDTH_M, DOMINO_HEIGHT_M, DOMINO_THICKNESS_M);
  const material = new THREE.MeshStandardMaterial({ color: 0xffffff });
  instancedMesh = new THREE.InstancedMesh(geometry, material, positions.length);
  instancedMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);

  const color = new THREE.Color();
  for (let i = 0; i < positions.length; i += 1) {
    const { layer, col } = positions[i];
    // Planner stores wall rows top-down; layer 0 here is the bottom.
    const cellColor = cells[(layers - 1 - layer) * gridWidth + col * 5];
    color.set(cellColor ? colorMap.get(cellColor)?.hex ?? '#888888' : '#888888');
    instancedMesh.setColorAt(i, color);

    slots.push({
      baseX: (col - (width - 1) / 2) * WALL_PITCH_M,
      baseY: layer * DOMINO_HEIGHT_M,
      angle: 0,
      omega: 0,
      startTime: col * COLUMN_DELAY_S + layer * LAYER_DELAY_S,
      falling: false,
      fallen: false,
    });
    writeMatrix(i);
  }

  instancedMesh.instanceMatrix.needsUpdate = true;
  if (instancedMesh.instanceColor) instancedMesh.instanceColor.needsUpdate = true;
  scene.add(instancedMesh);

  status.value = `${positions.length} dominos · ${layers} layers × ${width} columns`;

  const span = Math.max(width * WALL_PITCH_M, layers * DOMINO_HEIGHT_M, 0.2);
  camera?.position.set(span * 0.4, (layers * DOMINO_HEIGHT_M) / 2 + span * 0.3, span * 1.3);
  controls?.target.set(0, (layers * DOMINO_HEIGHT_M) / 2, 0);
}

function writeMatrix(index: number) {
  if (!instancedMesh) return;
  const slot = slots[index];
  // Tip forward (+Z) about the bottom front edge of each domino.
  tempMatrix.makeTranslation(slot.baseX, slot.baseY, D / 2);
  stepMatrix.makeRotationX(slot.angle);
  tempMatrix.multiply(stepMatrix);
  stepMatrix.makeTranslation(0, DOMINO_HEIGHT_M / 2, -D / 2);
  tempMatrix.multiply(stepMatrix);
  instancedMesh.setMatrixAt(index, tempMatrix);
}

function topple() {
  resetStates();
  running = true;
  status.value = 'Collapsing...';
}

function resetStates() {
  simClock = 0;
  running = false;
  for (let i = 0; i < slots.length; i += 1) {
    slots[i].angle = 0;
    slots[i].omega = 0;
    slots[i].falling = false;
    slots[i].fallen = false;
    writeMatrix(i);
  }
  if (instancedMesh) instancedMesh.instanceMatrix.needsUpdate = true;
}

function resetWall() {
  buildWall();
}

function stepSimulation(dt: number) {
  if (!instancedMesh || !running) return;

  simClock += dt;
  let active = false;

  for (let i = 0; i < slots.length; i += 1) {
    const slot = slots[i];
    if (slot.fallen) continue;
    if (!slot.falling) {
      if (simClock >= slot.startTime) {
        slot.falling = true;
        slot.omega = 1.5;
      } else {
        active = true;
        continue;
      }
    }

    active = true;
    slot.omega += ALPHA_FACTOR * (H * Math.sin(slot.angle) - D * Math.cos(slot.angle) + 0.01) * dt;
    slot.angle += slot.omega * dt;
    if (slot.angle >= Math.PI / 2) {
      slot.angle = Math.PI / 2;
      slot.omega = 0;
      slot.fallen = true;
    }
    writeMatrix(i);
  }

  instancedMesh.instanceMatrix.needsUpdate = true;

  if (!active) {
    running = false;
    status.value = 'Collapse complete';
  }
}

function animate() {
  animationId = requestAnimationFrame(animate);
  if (!renderer || !scene || !camera) return;

  const dt = slowMo.value ? 0.004 : 0.016;
  stepSimulation(dt);
  controls?.update();
  renderer.render(scene, camera);
}
</script>

<template>
  <v-card>
    <v-card-title class="d-flex justify-space-between align-center flex-wrap ga-2">
      <span>3D Wall Preview</span>
      <div class="d-flex ga-2">
        <v-btn size="small" @click="topple">Topple</v-btn>
        <v-btn size="small" @click="resetWall">Reset</v-btn>
        <v-btn size="small" :color="slowMo ? 'primary' : undefined" @click="slowMo = !slowMo">Slow-mo</v-btn>
      </div>
    </v-card-title>
    <v-card-subtitle>{{ status }}</v-card-subtitle>
    <div ref="container" class="preview-canvas" />
  </v-card>
</template>

<style scoped>
.preview-canvas {
  width: 100%;
  height: 420px;
}
</style>
