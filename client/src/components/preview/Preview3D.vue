<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import {
  DOMINO_COL_SPACING_M,
  DOMINO_HEIGHT_M,
  DOMINO_ROW_SPACING_M,
  DOMINO_THICKNESS_M,
  DOMINO_WIDTH_M,
  FT_PER_M,
  computeFieldFit,
  dominoBalanceAngleRad,
  type Color,
  type FieldProjectData,
  type FieldVariant,
  type ToppleDirection,
} from '@domino-art/shared';

const props = defineProps<{
  projectData: FieldProjectData;
  colors: Color[];
}>();

/**
 * Real-world trigger patterns (Hevesh5 / Domino-Tim techniques):
 * - 'serpentine': the chain topples through a line, turns 180° at its end
 *   (curve or tape-trick zipper), and comes back through the next line.
 *   One push, one line at a time.
 * - 'topplingLine': an edge line passes the start of every line, firing each
 *   with a slight stagger — the classic diagonal cascade.
 * - 'fieldStarter': a clear plastic bar laid across all line starts; one hit
 *   fires every line at the same instant.
 */
type TriggerPattern = 'serpentine' | 'topplingLine' | 'fieldStarter';

/**
 * 180° turn construction for serpentine:
 * - 'curve': regular curved line (teardrop loop, ~26 mm radius, ≥8 dominos).
 * - 'zipper': the tape trick — dominos hinged with tape flip over each other,
 *   turning 180° in minimal space (tape permits much tighter curvature).
 */
type TurnStyle = 'curve' | 'zipper';

const container = ref<HTMLDivElement | null>(null);
const slowMo = ref(false);
const status = ref('Ready');
/** Room-fit warning shown under the status line. */
const fitWarning = ref('');
const triggerPattern = ref<TriggerPattern>('serpentine');
const turnStyle = ref<TurnStyle>('curve');

type SlotKind = 'field' | 'curve' | 'zipper';

interface DominoSlot {
  /** Grid cell, or -1/-1 for connector dominos. */
  row: number;
  col: number;
  kind: SlotKind;
  baseX: number;
  baseZ: number;
  /** Yaw of the fall direction in the XZ plane (rotation about Y). */
  heading: number;
  /** Tilt about the bottom pivot edge, 0 = standing. */
  angle: number;
  omega: number;
  /** 0 = standing, 1 = falling, 2 = at rest (fallen or stalled). */
  state: 0 | 1 | 2;
  /** Length of the leaning train pushing this domino (caps the sustained push). */
  trainDepth: number;
  /** Tilt this domino comes to rest at: π/2 flat, or leaning on what it struck. */
  restAngle: number;
  stalled: boolean;
}

function createSlot(
  row: number,
  col: number,
  kind: SlotKind,
  baseX: number,
  baseZ: number,
  heading: number,
): DominoSlot {
  return {
    row,
    col,
    kind,
    baseX,
    baseZ,
    heading,
    angle: 0,
    omega: 0,
    state: 0,
    trainDepth: 0,
    restAngle: Math.PI / 2,
    stalled: false,
  };
}

/**
 * One geometric strike relation: when the source domino tilts past
 * `strikeAngle`, its face reaches the target and knocks it over.
 */
interface StrikeEdge {
  target: number;
  strikeAngle: number;
  /** Generalized stacking angle the striker rests at against this target. */
  restAngle: number;
  /** Momentum transfer efficiency (cos of the yaw mismatch). */
  transfer: number;
}

interface LineInfo {
  /** Actual grid line number (row or column index, or ring index). */
  line: number;
  /** First domino of the line in topple order. */
  startIndex: number;
  /** Last domino of the line in topple order. */
  endIndex: number;
}

let renderer: THREE.WebGLRenderer | null = null;
let scene: THREE.Scene | null = null;
let camera: THREE.PerspectiveCamera | null = null;
let controls: OrbitControls | null = null;
let instancedMesh: THREE.InstancedMesh | null = null;
let starterBar: THREE.Mesh | null = null;
let animationId = 0;
let resizeObserver: ResizeObserver | null = null;
let dominoSlots: DominoSlot[] = [];
/** Strike graph: successors[i] = dominos that domino i can knock over. */
let successors: StrikeEdge[][] = [];
/** Indices of dominos currently falling. */
let active: number[] = [];
let lines: LineInfo[] = [];
/** Dominos scheduled to be pushed once the sim clock reaches their time. */
let pendingStarts: { index: number; time: number }[] = [];
let simClock = 0;
let toppleDir: ToppleDirection = 'horizontal';
let fieldVariant: FieldVariant = 'standard';
/** Effective pitches — defaults, or compressed to fit the configured room. */
let colSpacingM = DOMINO_COL_SPACING_M;
let rowSpacingM = DOMINO_ROW_SPACING_M;
let roomGroup: THREE.Group | null = null;
/** Cones marking the domino(s) that get pushed to start the topple. */
let markerGroup: THREE.Group | null = null;
/** Field-starter bar animation state. */
let barAngle = 0;
let barFalling = false;
let barPivot: THREE.Group | null = null;

const BALANCE_ANGLE = dominoBalanceAngleRad();
const GRAVITY = 9.81;
const H = DOMINO_HEIGHT_M;
const D = DOMINO_THICKNESS_M;
// Rigid box pivoting on its bottom edge: I = m(h² + d²)/3,
// torque = mg/2 · (h·sinθ − d·cosθ)  →  α = 1.5g(h·sinθ − d·cosθ)/(h² + d²)
const ALPHA_FACTOR = (1.5 * GRAVITY) / (H * H + D * D);
/** Sustained push (rad/s²) from the leaning train behind the head (capped depth). */
const TRAIN_PUSH = 100;
const TRAIN_PUSH_DEPTH = 4;
const COLLISION_TRANSFER = 0.9;
const INITIAL_OMEGA = 5;
/** Floor angular velocity handed to a struck domino (the strike always jolts it). */
const MIN_STRUCK_OMEGA = 1.5;
/** Gaps wider than this fraction of domino height cannot be struck across. */
const MAX_REACH_FRACTION = 0.98;
/** Yaw mismatch beyond which a strike glances off instead of toppling the target. */
const MAX_STRIKE_YAW = (75 * Math.PI) / 180;
/**
 * Regular curve: 26 mm radius (~one domino width) at 10 mm pitch gives ~22° of
 * yaw per domino — within the "≥4 dominos per 90°, ≤30° per step" rule.
 */
const CURVE_RADIUS_M = 0.026;
const CURVE_PITCH_M = 0.01;
/**
 * Zipper (tape trick): tape hinges let the line reverse 180° in minimal space,
 * so far tighter curvature is allowed than free-standing curve dominos.
 */
const ZIPPER_RADIUS_M = 0.01;
const ZIPPER_PITCH_M = 0.0075;
/** Edge toppling-line speed used to stagger lines in toppling-line mode (m/s). */
const EDGE_WAVE_SPEED = 1.0;
/** Field-starter bar dimensions (clear plastic, e.g. 35 mm tall, 5 mm thick). */
const BAR_HEIGHT_M = 0.035;
const BAR_THICKNESS_M = 0.005;
const CONNECTOR_COLOR = '#9ca3af';
const ZIPPER_COLOR = '#fbbf24';

const tempMatrix = new THREE.Matrix4();
const stepMatrix = new THREE.Matrix4();
const tempQuaternion = new THREE.Quaternion();
const tempEuler = new THREE.Euler(0, 0, 0, 'XYZ');

onMounted(() => {
  if (!container.value) return;
  initScene(container.value);
  buildDominoes();
  animate();
  resizeObserver = new ResizeObserver(() => resizeScene());
  resizeObserver.observe(container.value);
});

watch(
  () => props.projectData,
  () => {
    buildDominoes();
  },
  { deep: true },
);

// Pattern/turn changes alter the physical layout; rebuild.
watch([triggerPattern, turnStyle], () => {
  buildDominoes();
});

onBeforeUnmount(() => {
  cancelAnimationFrame(animationId);
  resizeObserver?.disconnect();
  controls?.dispose();
  disposeBuiltMeshes();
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
  camera.position.set(0.35, 0.45, 0.55);

  controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.target.set(0, DOMINO_HEIGHT_M * 0.35, 0);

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

function disposeBuiltMeshes() {
  if (instancedMesh) {
    scene?.remove(instancedMesh);
    instancedMesh.geometry.dispose();
    (instancedMesh.material as THREE.Material).dispose();
    instancedMesh = null;
  }
  if (barPivot) {
    scene?.remove(barPivot);
    starterBar?.geometry.dispose();
    (starterBar?.material as THREE.Material | undefined)?.dispose();
    starterBar = null;
    barPivot = null;
  }
  if (roomGroup) {
    scene?.remove(roomGroup);
    roomGroup.traverse((obj) => {
      if (obj instanceof THREE.Mesh || obj instanceof THREE.LineLoop) {
        obj.geometry.dispose();
        (obj.material as THREE.Material).dispose();
      }
    });
    roomGroup = null;
  }
  if (markerGroup) {
    scene?.remove(markerGroup);
    markerGroup.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        obj.geometry.dispose();
        (obj.material as THREE.Material).dispose();
      }
    });
    markerGroup = null;
  }
}

interface Vec2 {
  x: number;
  z: number;
}

/** Unit XZ direction vector for a heading (rotation about Y applied to +X). */
function headingVector(heading: number): Vec2 {
  return { x: Math.cos(heading), z: -Math.sin(heading) };
}

/** Perpendicular of the heading: s=+1 right side, s=-1 left side. */
function sideVector(heading: number, s: number): Vec2 {
  return { x: s * Math.sin(heading), z: s * Math.cos(heading) };
}

function vAdd(a: Vec2, b: Vec2, k = 1): Vec2 {
  return { x: a.x + k * b.x, z: a.z + k * b.z };
}
function vSub(a: Vec2, b: Vec2): Vec2 {
  return { x: a.x - b.x, z: a.z - b.z };
}
function vDot(a: Vec2, b: Vec2): number {
  return a.x * b.x + a.z * b.z;
}
function vLen(a: Vec2): number {
  return Math.hypot(a.x, a.z);
}
function vUnit(a: Vec2): Vec2 {
  const n = vLen(a);
  return { x: a.x / n, z: a.z / n };
}

/** Heading at a point on a turning circle (center C, chirality c: +1 cw, -1 ccw). */
function headingOnCircle(center: Vec2, point: Vec2, c: number): number {
  const u = vUnit(vSub(center, point));
  return c > 0 ? Math.atan2(u.x, u.z) : Math.atan2(-u.x, -u.z);
}

/** Append arc samples (~1 mm resolution) from Ps to Pe around `center`. */
function sampleArc(center: Vec2, radius: number, c: number, Ps: Vec2, Pe: Vec2, out: Vec2[]) {
  const h1 = headingOnCircle(center, Ps, c);
  const h2 = headingOnCircle(center, Pe, c);
  let sweep = h2 - h1;
  if (c > 0) while (sweep > 0) sweep -= 2 * Math.PI;
  else while (sweep < 0) sweep += 2 * Math.PI;
  const steps = Math.max(2, Math.ceil((Math.abs(sweep) * radius) / 0.001));
  for (let i = 1; i <= steps; i += 1) {
    const h = h1 + (sweep * i) / steps;
    out.push(vAdd(center, sideVector(h, c), -radius));
  }
}

function sampleStraight(a: Vec2, b: Vec2, out: Vec2[]) {
  const steps = Math.max(2, Math.ceil(vLen(vSub(b, a)) / 0.001));
  for (let i = 1; i <= steps; i += 1) {
    out.push(vAdd(a, vSub(b, a), i / steps));
  }
}

/**
 * Plan a 180° turn path from the end of one line (pose A, heading hA) to the
 * start of the next (pose B, heading hB ≈ hA + 180°), using bounded-curvature
 * arcs of `R` — the geometry real builders use:
 * - Lines closer than 2R: smooth 180° can't fit in the gap, so the line loops
 *   outward in a teardrop (arc-arc-arc).
 * - Lines ≥2R apart: two arcs and a straight (arc-straight-arc).
 * - Lines of different lengths get a straight lead-in/lead-out so the turn
 *   itself stays at the field edge.
 */
function planUturnPath(A: Vec2, hA: number, B: Vec2, hB: number, R: number): Vec2[] {
  const dirA = headingVector(hA);
  const points: Vec2[] = [{ ...A }];

  let from = { ...A };
  let to = { ...B };
  let tail: [Vec2, Vec2] | null = null;

  const lateral0 = Math.abs(vDot(vSub(B, A), sideVector(hA, 1)));
  if (lateral0 < 2 * R) {
    // Keep the teardrop at the field edge; bridge length differences with straights.
    const overshoot = -vDot(vSub(B, A), dirA);
    if (overshoot > 0.001) {
      to = vAdd(B, dirA, overshoot);
      tail = [to, B];
    } else if (overshoot < -0.001) {
      const extended = vAdd(A, dirA, -overshoot);
      sampleStraight(A, extended, points);
      from = extended;
    }
  }

  const s = vDot(vSub(to, from), sideVector(hA, 1)) >= 0 ? 1 : -1;
  const lateral = Math.abs(vDot(vSub(to, from), sideVector(hA, 1)));

  if (lateral >= 2 * R) {
    // Arc - straight - arc.
    const c1 = vAdd(from, sideVector(hA, s), R);
    const c3 = vAdd(to, sideVector(hB, s), R);
    const u = vUnit(vSub(c3, c1));
    const hStraight = Math.atan2(-u.z, u.x);
    const p1 = vAdd(c1, sideVector(hStraight, s), -R);
    const p2 = vAdd(c3, sideVector(hStraight, s), -R);
    sampleArc(c1, R, s, from, p1, points);
    sampleStraight(p1, p2, points);
    sampleArc(c3, R, s, p2, to, points);
  } else {
    // Teardrop: outer arcs away from the next line, middle arc bulging outward.
    const c1 = vAdd(from, sideVector(hA, -s), R);
    const c3 = vAdd(to, sideVector(hB, -s), R);
    const d = vSub(c3, c1);
    const mid = vAdd(c1, d, 0.5);
    const offset = Math.sqrt(Math.max(0, 4 * R * R - (vLen(d) / 2) ** 2));
    let perp = vUnit({ x: -d.z, z: d.x });
    if (vDot(perp, dirA) < 0) perp = { x: -perp.x, z: -perp.z };
    const c2 = vAdd(mid, perp, offset);
    const t1 = vAdd(c1, vSub(c2, c1), 0.5);
    const t2 = vAdd(c2, vSub(c3, c2), 0.5);
    sampleArc(c1, R, -s, from, t1, points);
    sampleArc(c2, R, s, t1, t2, points);
    sampleArc(c3, R, -s, t2, to, points);
  }

  if (tail) sampleStraight(tail[0], tail[1], points);
  return points;
}

/**
 * Place connector dominos along a planned turn path, evenly spaced, each yawed
 * to the local tangent. Regular curves obey the ≥4-dominos-per-90° rule; the
 * zipper (tape trick) uses a much tighter radius since tape hinges, not strike
 * geometry, carry the motion.
 */
function buildTurnSlots(
  from: Vec2,
  fromHeading: number,
  to: Vec2,
  toHeading: number,
  style: TurnStyle,
): DominoSlot[] {
  const radius = style === 'zipper' ? ZIPPER_RADIUS_M : CURVE_RADIUS_M;
  const pitch = style === 'zipper' ? ZIPPER_PITCH_M : CURVE_PITCH_M;
  const path = planUturnPath(from, fromHeading, to, toHeading, radius);

  let arcLength = 0;
  const points: { x: number; z: number; s: number }[] = [{ ...path[0], s: 0 }];
  for (let i = 1; i < path.length; i += 1) {
    arcLength += vLen(vSub(path[i], path[i - 1]));
    points.push({ ...path[i], s: arcLength });
  }

  // Distribute dominos evenly along the path (endpoints are the row dominos).
  const count = Math.max(1, Math.round(arcLength / pitch));
  const spacing = arcLength / count;

  const slots: DominoSlot[] = [];
  let k = 1;
  let target = spacing;
  for (let i = 1; i < points.length && k < count; i += 1) {
    if (points[i].s < target) continue;
    const dx = points[i].x - points[i - 1].x;
    const dz = points[i].z - points[i - 1].z;
    slots.push(createSlot(-1, -1, style, points[i].x, points[i].z, Math.atan2(-dz, dx)));
    k += 1;
    target = k * spacing;
  }
  return slots;
}

function buildDominoes() {
  if (!scene) return;
  disposeBuiltMeshes();

  const { rows, cols, cells } = props.projectData;
  toppleDir = props.projectData.toppleDirection ?? 'horizontal';
  fieldVariant = props.projectData.fieldVariant ?? 'standard';
  const colorMap = new Map(props.colors.map((color) => [color.id, color]));

  // Fit the field into the configured room: compress spacing if needed, warn if hopeless.
  const fit = computeFieldFit(props.projectData, props.projectData.room ?? null);
  colSpacingM = DOMINO_THICKNESS_M + fit.colGapM;
  rowSpacingM = DOMINO_WIDTH_M + fit.rowGapM;
  if (!fit.fits) {
    fitWarning.value = `Doesn't fit: needs ${(fit.minWidthM * FT_PER_M).toFixed(1)} × ${(
      fit.minDepthM * FT_PER_M
    ).toFixed(1)} ft even at the tightest spacing`;
  } else if (fit.overlappingObstacles.length) {
    fitWarning.value = `Field footprint overlaps: ${fit.overlappingObstacles.join(', ')}`;
  } else if (fit.compressed) {
    fitWarning.value = `Spacing compressed to fit the room (${(fit.colGapM * 1000).toFixed(1)} mm gaps)`;
  } else {
    fitWarning.value = '';
  }

  dominoSlots = [];
  successors = [];
  active = [];
  lines = [];
  pendingStarts = [];
  barAngle = 0;
  barFalling = false;

  const fieldCount =
    fieldVariant === 'circle' ? buildCircleField(rows, cols, cells) : buildGridField(rows, cols, cells);

  if (fieldCount === 0) {
    status.value = 'No dominos in field';
    return;
  }

  buildStrikeGraph();

  if (triggerPattern.value === 'fieldStarter' && fieldVariant !== 'circle') {
    buildStarterBar();
  }

  if (props.projectData.room) buildRoom(props.projectData.room);
  buildTriggerMarkers();

  const geometry = new THREE.BoxGeometry(DOMINO_THICKNESS_M, DOMINO_HEIGHT_M, DOMINO_WIDTH_M);
  const material = new THREE.MeshStandardMaterial({ color: 0xffffff });
  instancedMesh = new THREE.InstancedMesh(geometry, material, dominoSlots.length);
  instancedMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);

  const color = new THREE.Color();
  for (let i = 0; i < dominoSlots.length; i += 1) {
    const slot = dominoSlots[i];
    if (slot.kind === 'curve') color.set(CONNECTOR_COLOR);
    else if (slot.kind === 'zipper') color.set(ZIPPER_COLOR);
    else {
      const cellColor = cells[slot.row * cols + slot.col];
      color.set(cellColor ? colorMap.get(cellColor)?.hex ?? '#888888' : '#888888');
    }
    instancedMesh.setColorAt(i, color);
    writeDominoMatrix(i);
  }

  instancedMesh.instanceMatrix.needsUpdate = true;
  if (instancedMesh.instanceColor) instancedMesh.instanceColor.needsUpdate = true;
  scene.add(instancedMesh);

  const connectorCount = dominoSlots.length - fieldCount;
  status.value = connectorCount
    ? `${fieldCount} field dominos + ${connectorCount} turn dominos`
    : `${fieldCount} field dominos`;

  const spanAlong = (toppleDir === 'horizontal' ? cols : rows) * colSpacingM;
  const spanAcross = (toppleDir === 'horizontal' ? rows : cols) * rowSpacingM;
  const roomSpanX = props.projectData.room ? props.projectData.room.widthFt / FT_PER_M : 0;
  const roomSpanZ = props.projectData.room ? props.projectData.room.depthFt / FT_PER_M : 0;
  const spanX = Math.max(toppleDir === 'horizontal' ? spanAlong : spanAcross, roomSpanX);
  const spanZ = Math.max(toppleDir === 'horizontal' ? spanAcross : spanAlong, roomSpanZ);
  const viewDistance = Math.max(spanX, spanZ, 0.2) * 1.4;
  camera?.position.set(viewDistance * 0.65, viewDistance * 0.75, viewDistance);
  if (controls) controls.target.set(0, DOMINO_HEIGHT_M * 0.35, 0);
}

/** Standard / crossover / diagonal grid placement. Returns field domino count. */
function buildGridField(rows: number, cols: number, cells: (string | null)[]): number {
  // Heading of a line that falls in the +axis direction, and its reverse.
  const forwardHeading = toppleDir === 'horizontal' ? 0 : -Math.PI / 2;
  const reverseHeading = toppleDir === 'horizontal' ? Math.PI : Math.PI / 2;
  const cellVariants = props.projectData.cellVariants;
  // Effective variant per cell: a painted cell variant overrides the field default.
  const variantAt = (row: number, col: number): 'crossover' | 'diagonal' | null => {
    const painted = cellVariants?.[row * cols + col] ?? null;
    if (painted) return painted;
    if (fieldVariant === 'crossover' || fieldVariant === 'diagonal') return fieldVariant;
    return null;
  };
  // Diagonal: dominos yawed 45° to the grid (DominoPlanner structure type).
  const yawOffsetAt = (row: number, col: number) =>
    variantAt(row, col) === 'diagonal' ? Math.PI / 4 : 0;

  const instanceByCell = new Map<number, number>();
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      if (!cells[row * cols + col]) continue;
      const alongIdx = toppleDir === 'horizontal' ? col : row;
      const acrossIdx = toppleDir === 'horizontal' ? row : col;
      // Crossover: every other line shifted half a pitch along the line.
      const crossoverShift =
        variantAt(row, col) === 'crossover' && acrossIdx % 2 === 1 ? colSpacingM / 2 : 0;
      const along =
        (alongIdx - ((toppleDir === 'horizontal' ? cols : rows) - 1) / 2) * colSpacingM +
        crossoverShift;
      const across =
        (acrossIdx - ((toppleDir === 'horizontal' ? rows : cols) - 1) / 2) * rowSpacingM;
      instanceByCell.set(row * cols + col, dominoSlots.length);
      dominoSlots.push(
        createSlot(
          row,
          col,
          'field',
          toppleDir === 'horizontal' ? along : across,
          toppleDir === 'horizontal' ? across : along,
          forwardHeading + yawOffsetAt(row, col),
        ),
      );
    }
  }

  const fieldCount = dominoSlots.length;
  if (fieldCount === 0) return 0;

  // Order each line's dominos along the topple axis and assign headings.
  const lineCount = toppleDir === 'horizontal' ? rows : cols;
  const lineLength = toppleDir === 'horizontal' ? cols : rows;

  for (let line = 0; line < lineCount; line += 1) {
    const ordered: number[] = [];
    for (let pos = 0; pos < lineLength; pos += 1) {
      const row = toppleDir === 'horizontal' ? line : pos;
      const col = toppleDir === 'horizontal' ? pos : line;
      const instance = instanceByCell.get(row * cols + col);
      if (instance !== undefined) ordered.push(instance);
    }
    if (ordered.length === 0) continue;

    // Serpentine: every other non-empty line topples in the reverse direction.
    const reversed = triggerPattern.value === 'serpentine' && lines.length % 2 === 1;
    if (reversed) ordered.reverse();
    const baseHeading = reversed ? reverseHeading : forwardHeading;
    for (const idx of ordered) {
      const slot = dominoSlots[idx];
      slot.heading = baseHeading + yawOffsetAt(slot.row, slot.col);
    }
    lines.push({ line, startIndex: ordered[0], endIndex: ordered[ordered.length - 1] });
  }

  // Serpentine: physical 180° turns (curve or zipper) between consecutive lines.
  // Propagation through them is purely geometric via the strike graph.
  if (triggerPattern.value === 'serpentine') {
    for (let k = 0; k < lines.length - 1; k += 1) {
      const fromSlot = dominoSlots[lines[k].endIndex];
      const toSlot = dominoSlots[lines[k + 1].startIndex];
      const turnSlots = buildTurnSlots(
        { x: fromSlot.baseX, z: fromSlot.baseZ },
        fromSlot.heading,
        { x: toSlot.baseX, z: toSlot.baseZ },
        toSlot.heading,
        turnStyle.value,
      );
      dominoSlots.push(...turnSlots);
    }
  }

  return fieldCount;
}

/** Wrap an angle difference to [-π, π]. */
function angleDiff(a: number, b: number): number {
  let d = a - b;
  while (d > Math.PI) d -= 2 * Math.PI;
  while (d < -Math.PI) d += 2 * Math.PI;
  return d;
}

/**
 * Build the strike graph from pure geometry: domino i can knock over domino j
 * if j stands inside the swept arc of i's falling face — close enough ahead
 * along i's heading (face gap < ~h), laterally overlapping i's face width, and
 * yawed less than the glancing limit. This is what makes variant boundaries
 * physical: a 45° patch redirects the wave to diagonal neighbors, too-sharp
 * yaw steps glance off, and too-wide gaps simply have no edge.
 */
function buildStrikeGraph() {
  const n = dominoSlots.length;
  successors = Array.from({ length: n }, () => []);

  // Spatial hash; cell side > max strike distance so ±1 cell covers all targets.
  const cellSize = DOMINO_HEIGHT_M * 1.2;
  const grid = new Map<string, number[]>();
  for (let i = 0; i < n; i += 1) {
    const key = `${Math.floor(dominoSlots[i].baseX / cellSize)},${Math.floor(dominoSlots[i].baseZ / cellSize)}`;
    const bucket = grid.get(key);
    if (bucket) bucket.push(i);
    else grid.set(key, [i]);
  }

  interface Candidate extends StrikeEdge {
    forward: number;
    lat: number;
  }

  for (let i = 0; i < n; i += 1) {
    const slot = dominoSlots[i];
    const dir = headingVector(slot.heading);
    const side = sideVector(slot.heading, 1);
    const cx = Math.floor(slot.baseX / cellSize);
    const cz = Math.floor(slot.baseZ / cellSize);

    const candidates: Candidate[] = [];
    for (let gx = cx - 1; gx <= cx + 1; gx += 1) {
      for (let gz = cz - 1; gz <= cz + 1; gz += 1) {
        for (const j of grid.get(`${gx},${gz}`) ?? []) {
          if (j === i) continue;
          const other = dominoSlots[j];
          const rel = { x: other.baseX - slot.baseX, z: other.baseZ - slot.baseZ };
          const forward = vDot(rel, dir);
          if (forward < D * 0.75) continue; // behind or co-located

          const yaw = Math.abs(angleDiff(other.heading, slot.heading));
          if (yaw > MAX_STRIKE_YAW) continue; // glancing / opposing line

          // Target's footprint extents projected onto the striker's axes.
          const cosY = Math.abs(Math.cos(yaw));
          const sinY = Math.abs(Math.sin(yaw));
          const lat = vDot(rel, side);
          const targetHalfWidth = (DOMINO_WIDTH_M * cosY + D * sinY) / 2;
          if (Math.abs(lat) > (DOMINO_WIDTH_M / 2 + targetHalfWidth) * 0.9) continue;

          // Face-to-face gap along the strike direction (slab approximation).
          const faceGap = Math.max(0, forward - D);
          if (faceGap > H * MAX_REACH_FRACTION) continue;

          const strikeAngle = Math.max(Math.asin(Math.min(1, faceGap / H)), 0.02);
          // Generalized stacking angle: cos θ∞ = d / (gap + d). Zipper dominos
          // are tape-hinged and flip onto each other, so they always fall well past it.
          let restAngle = Math.min(
            Math.PI / 2,
            Math.max(Math.acos(Math.min(1, D / (faceGap + D))), strikeAngle + 0.05),
          );
          if (slot.kind === 'zipper') restAngle = Math.max(restAngle, Math.PI / 3);
          candidates.push({
            target: j,
            strikeAngle,
            restAngle,
            transfer: Math.max(Math.cos(yaw), 0.25),
            forward,
            lat,
          });
        }
      }
    }

    // Shadow filter: a nearer target on the same lateral track blocks the far one.
    candidates.sort((a, b) => a.forward - b.forward);
    const kept: Candidate[] = [];
    for (const c of candidates) {
      if (
        kept.some(
          (k) => c.forward - k.forward > 0.001 && Math.abs(c.lat - k.lat) < DOMINO_WIDTH_M * 0.5,
        )
      ) {
        continue;
      }
      kept.push(c);
    }
    successors[i] = kept.map(({ target, strikeAngle, restAngle, transfer }) => ({
      target,
      strikeAngle,
      restAngle,
      transfer,
    }));
  }
}

/**
 * Circle field: each grid row becomes a concentric ring (innermost = row 0),
 * with that row's dominos spread around it. Toppled from the center outward —
 * each ring is fired as the radial wave reaches it.
 */
function buildCircleField(rows: number, cols: number, cells: (string | null)[]): number {
  const baseRadius = Math.max((cols * colSpacingM) / (2 * Math.PI), 0.06);

  for (let row = 0; row < rows; row += 1) {
    const radius = baseRadius + row * rowSpacingM;
    const indices: number[] = [];
    for (let col = 0; col < cols; col += 1) {
      if (!cells[row * cols + col]) continue;
      const theta = (col / cols) * 2 * Math.PI;
      // Tangential heading: dominos topple around the ring (ccw).
      const heading = -theta - Math.PI / 2;
      indices.push(dominoSlots.length);
      dominoSlots.push(
        createSlot(row, col, 'field', radius * Math.cos(theta), radius * Math.sin(theta), heading),
      );
    }
    if (indices.length) {
      lines.push({ line: row, startIndex: indices[0], endIndex: indices[indices.length - 1] });
    }
  }
  return dominoSlots.length;
}

/**
 * Green cones above the domino(s) that get pushed: serpentine starts from a
 * single domino; the other patterns fire the start of every line.
 */
function buildTriggerMarkers() {
  if (!scene || !lines.length) return;
  const startIndices =
    triggerPattern.value === 'serpentine' && fieldVariant !== 'circle'
      ? [lines[0].startIndex]
      : lines.map((l) => l.startIndex);

  markerGroup = new THREE.Group();
  const geometry = new THREE.ConeGeometry(DOMINO_THICKNESS_M, DOMINO_THICKNESS_M * 2, 12);
  const material = new THREE.MeshStandardMaterial({
    color: '#22c55e',
    emissive: '#16a34a',
    emissiveIntensity: 0.6,
  });
  for (const index of startIndices) {
    const slot = dominoSlots[index];
    const cone = new THREE.Mesh(geometry, material);
    // Point down at the start domino, hovering just above it.
    cone.rotation.z = Math.PI;
    cone.position.set(slot.baseX, DOMINO_HEIGHT_M + DOMINO_THICKNESS_M * 2.2, slot.baseZ);
    markerGroup.add(cone);
  }
  scene.add(markerGroup);
}

/** Available-space outline and obstacle blocks, centered like the field. */
function buildRoom(room: NonNullable<FieldProjectData['room']>) {
  if (!scene) return;
  roomGroup = new THREE.Group();

  const roomW = room.widthFt / FT_PER_M;
  const roomD = room.depthFt / FT_PER_M;

  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(roomW, roomD),
    new THREE.MeshStandardMaterial({ color: '#273244' }),
  );
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = -0.0003;
  roomGroup.add(floor);

  const outline = new THREE.LineLoop(
    new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(-roomW / 2, 0.0002, -roomD / 2),
      new THREE.Vector3(roomW / 2, 0.0002, -roomD / 2),
      new THREE.Vector3(roomW / 2, 0.0002, roomD / 2),
      new THREE.Vector3(-roomW / 2, 0.0002, roomD / 2),
    ]),
    new THREE.LineBasicMaterial({ color: '#60a5fa' }),
  );
  roomGroup.add(outline);

  const obstacleHeight = 0.3;
  for (const obstacle of room.obstacles) {
    const w = obstacle.widthFt / FT_PER_M;
    const d = obstacle.depthFt / FT_PER_M;
    const box = new THREE.Mesh(
      new THREE.BoxGeometry(w, obstacleHeight, d),
      new THREE.MeshStandardMaterial({ color: '#6b7280', transparent: true, opacity: 0.75 }),
    );
    box.position.set(
      -roomW / 2 + obstacle.xFt / FT_PER_M + w / 2,
      obstacleHeight / 2,
      -roomD / 2 + obstacle.zFt / FT_PER_M + d / 2,
    );
    roomGroup.add(box);
  }

  scene.add(roomGroup);
}

/** Clear plastic field-starter bar laid across the start of every line. */
function buildStarterBar() {
  if (!scene || !lines.length) return;

  // Find the start-edge extent across all lines.
  const starts = lines.map((l) => dominoSlots[l.startIndex]);
  const acrossMin = Math.min(...starts.map((s) => (toppleDir === 'horizontal' ? s.baseZ : s.baseX)));
  const acrossMax = Math.max(...starts.map((s) => (toppleDir === 'horizontal' ? s.baseZ : s.baseX)));
  const alongStart =
    toppleDir === 'horizontal'
      ? Math.min(...starts.map((s) => s.baseX))
      : Math.min(...starts.map((s) => s.baseZ));

  const length = acrossMax - acrossMin + DOMINO_WIDTH_M * 2;
  const barOffset = alongStart - D / 2 - 0.004;

  const geometry =
    toppleDir === 'horizontal'
      ? new THREE.BoxGeometry(BAR_THICKNESS_M, BAR_HEIGHT_M, length)
      : new THREE.BoxGeometry(length, BAR_HEIGHT_M, BAR_THICKNESS_M);
  const material = new THREE.MeshPhysicalMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0.35,
    roughness: 0.1,
  });
  starterBar = new THREE.Mesh(geometry, material);
  starterBar.position.y = BAR_HEIGHT_M / 2;

  barPivot = new THREE.Group();
  if (toppleDir === 'horizontal') {
    barPivot.position.set(barOffset, 0, (acrossMin + acrossMax) / 2);
  } else {
    barPivot.position.set((acrossMin + acrossMax) / 2, 0, barOffset);
  }
  barPivot.add(starterBar);
  scene.add(barPivot);
}

/**
 * Compose the instance matrix: yaw the domino to its heading, then tilt it
 * about the bottom edge facing the fall direction. Local +X is the fall
 * direction; geometry is (thickness, height, width) in local axes.
 */
function writeDominoMatrix(index: number) {
  if (!instancedMesh) return;
  const slot = dominoSlots[index];

  tempMatrix.makeTranslation(slot.baseX, 0, slot.baseZ);
  tempEuler.set(0, slot.heading, 0);
  tempQuaternion.setFromEuler(tempEuler);
  stepMatrix.makeRotationFromQuaternion(tempQuaternion);
  tempMatrix.multiply(stepMatrix);
  stepMatrix.makeTranslation(D / 2, 0, 0);
  tempMatrix.multiply(stepMatrix);
  stepMatrix.makeRotationZ(-slot.angle);
  tempMatrix.multiply(stepMatrix);
  stepMatrix.makeTranslation(-D / 2, H / 2, 0);
  tempMatrix.multiply(stepMatrix);
  instancedMesh.setMatrixAt(index, tempMatrix);
}

function triggerDomino(index: number, omega: number, trainDepth: number) {
  const slot = dominoSlots[index];
  if (slot.state !== 0) return;
  slot.state = 1;
  slot.omega = omega;
  slot.trainDepth = trainDepth;
  active.push(index);
}

function startChainReaction() {
  if (!dominoSlots.length || !lines.length) return;
  resetDominoStates();
  status.value = 'Toppling...';

  if (fieldVariant === 'circle') {
    // Radial wave from the center outward fires each ring in turn.
    const innerLine = lines[0].line;
    pendingStarts = lines.map(({ line, startIndex }) => ({
      index: startIndex,
      time: ((line - innerLine) * rowSpacingM) / EDGE_WAVE_SPEED,
    }));
    return;
  }

  switch (triggerPattern.value) {
    case 'serpentine':
      // One pushed domino; geometry carries the wave through the turns.
      triggerDomino(lines[0].startIndex, INITIAL_OMEGA, 0);
      break;
    case 'topplingLine': {
      // An edge line passes each line start in sequence.
      const firstLine = lines[0].line;
      pendingStarts = lines.map(({ line, startIndex }) => ({
        index: startIndex,
        time: ((line - firstLine) * rowSpacingM) / EDGE_WAVE_SPEED,
      }));
      break;
    }
    case 'fieldStarter':
      // The bar transfers one impulse to every line at the same instant.
      barFalling = true;
      break;
  }
}

function resetDominoStates() {
  pendingStarts = [];
  active = [];
  simClock = 0;
  barAngle = 0;
  barFalling = false;
  if (barPivot) barPivot.rotation.set(0, 0, 0);
  for (let i = 0; i < dominoSlots.length; i += 1) {
    const slot = dominoSlots[i];
    slot.angle = 0;
    slot.omega = 0;
    slot.state = 0;
    slot.trainDepth = 0;
    slot.restAngle = Math.PI / 2;
    slot.stalled = false;
    writeDominoMatrix(i);
  }
  if (instancedMesh) instancedMesh.instanceMatrix.needsUpdate = true;
}

function resetDominoes() {
  buildDominoes();
}

function stepStarterBar(dt: number) {
  if (!barFalling || !barPivot) return;
  // The bar tips like a tall thin domino and strikes every line together.
  barAngle += 4 * dt + barAngle * 6 * dt;
  const strikeAngle = Math.asin(Math.min(1, 0.012 / BAR_HEIGHT_M));
  if (barAngle >= strikeAngle) {
    for (const { startIndex } of lines) triggerDomino(startIndex, INITIAL_OMEGA, 0);
  }
  if (barAngle >= Math.PI / 2) {
    barAngle = Math.PI / 2;
    barFalling = false;
  }
  if (toppleDir === 'horizontal') barPivot.rotation.z = -barAngle;
  else barPivot.rotation.x = barAngle;
}

function stepSimulation(dt: number) {
  if (!instancedMesh || !dominoSlots.length) return;

  simClock += dt;
  stepStarterBar(dt);

  if (pendingStarts.length) {
    const due = pendingStarts.filter((entry) => entry.time <= simClock);
    if (due.length) {
      for (const entry of due) triggerDomino(entry.index, INITIAL_OMEGA, 0);
      pendingStarts = pendingStarts.filter((entry) => entry.time > simClock);
    }
  }

  const wasActive = active.length > 0;
  const stillActive: number[] = [];

  // Note: triggerDomino appends to `active` during this loop; for..of picks the
  // new entries up, so freshly struck dominos integrate from the same frame.
  for (const i of active) {
    const slot = dominoSlots[i];
    if (slot.state !== 1) continue;

    // Gravity torque about the pivot edge, plus the sustained push of the
    // leaning train behind (the mechanism that keeps the soliton moving).
    let alpha = ALPHA_FACTOR * (H * Math.sin(slot.angle) - D * Math.cos(slot.angle));
    if (slot.trainDepth > 0) {
      alpha += (TRAIN_PUSH * Math.min(slot.trainDepth, TRAIN_PUSH_DEPTH)) / TRAIN_PUSH_DEPTH;
    }
    slot.omega += alpha * dt;
    slot.angle += slot.omega * dt;

    // Stall: the strike wasn't enough to carry it past its balance angle.
    if (slot.omega <= 0 && slot.angle < BALANCE_ANGLE) {
      slot.angle = Math.max(slot.angle, 0);
      slot.omega = 0;
      slot.state = 2;
      slot.stalled = true;
      writeDominoMatrix(i);
      continue;
    }

    // Strike everything within reach of the falling face.
    for (const edge of successors[i]) {
      if (slot.angle < edge.strikeAngle) continue;
      // Whether or not the target still stands, the striker now leans on it.
      slot.restAngle = Math.min(slot.restAngle, edge.restAngle);
      if (dominoSlots[edge.target].state === 0) {
        triggerDomino(
          edge.target,
          Math.max(slot.omega * COLLISION_TRANSFER * edge.transfer, MIN_STRUCK_OMEGA),
          Math.min(slot.trainDepth + 1, TRAIN_PUSH_DEPTH),
        );
      }
    }

    if (slot.angle >= slot.restAngle) {
      slot.angle = slot.restAngle;
      slot.omega = 0;
      slot.state = 2;
    } else {
      stillActive.push(i);
    }
    writeDominoMatrix(i);
  }
  active = stillActive;

  instancedMesh.instanceMatrix.needsUpdate = true;

  const anyPending = pendingStarts.length > 0 || barFalling;
  if (status.value === 'Toppling...' && wasActive && active.length === 0 && !anyPending) {
    const standing = dominoSlots.reduce((acc, slot) => acc + (slot.state === 0 ? 1 : 0), 0);
    const stalledCount = dominoSlots.reduce((acc, slot) => acc + (slot.stalled ? 1 : 0), 0);
    if (standing === 0) status.value = 'Chain complete';
    else if (stalledCount > 0)
      status.value = `Chain stalled - ${standing} of ${dominoSlots.length} left standing`;
    else status.value = `Chain stopped - ${standing} of ${dominoSlots.length} out of reach`;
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
      <span>3D Preview</span>
      <div class="d-flex ga-2 align-center flex-wrap">
        <v-select
          v-model="triggerPattern"
          :items="[
            { title: 'Toppling line (row by row)', value: 'serpentine' },
            { title: 'Edge line (staggered rows)', value: 'topplingLine' },
            { title: 'Fieldstarter (all rows at once)', value: 'fieldStarter' },
          ]"
          label="Trigger"
          density="compact"
          hide-details
          style="min-width: 230px"
        />
        <v-select
          v-if="triggerPattern === 'serpentine'"
          v-model="turnStyle"
          :items="[
            { title: 'Curved turn', value: 'curve' },
            { title: 'Zipper (tape trick)', value: 'zipper' },
          ]"
          label="Turn"
          density="compact"
          hide-details
          style="min-width: 160px"
        />
        <v-btn size="small" @click="startChainReaction">Topple</v-btn>
        <v-btn size="small" @click="resetDominoes">Reset</v-btn>
        <v-btn size="small" :color="slowMo ? 'primary' : undefined" @click="slowMo = !slowMo">Slow-mo</v-btn>
      </div>
    </v-card-title>
    <v-card-subtitle>{{ status }}</v-card-subtitle>
    <v-card-subtitle v-if="fitWarning" class="text-warning">{{ fitWarning }}</v-card-subtitle>
    <div ref="container" class="preview-canvas" />
  </v-card>
</template>

<style scoped>
.preview-canvas {
  width: 100%;
  height: 520px;
}
</style>
