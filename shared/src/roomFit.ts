import {
  DOMINO_COL_SPACING_M,
  DOMINO_ROW_SPACING_M,
  DOMINO_THICKNESS_M,
  DOMINO_WIDTH_M,
  FT_PER_M,
} from './dominoDimensions.js';
import type { FieldProjectData, RoomSpec } from './types.js';

/** Tightest column gap that still chains reliably (dense field packing). */
export const MIN_COL_GAP_M = 0.004;
/** Rows can nearly touch; keep a sliver so faces don't rub. */
export const MIN_ROW_GAP_M = 0.001;
/** Clearance kept at the line ends for serpentine turn loops / triggering. */
export const TURN_MARGIN_M = 0.08;

export interface FieldFitResult {
  /** Whether a room constraint is set at all. */
  hasRoom: boolean;
  /** Field fits the room, possibly after compressing spacing. */
  fits: boolean;
  /** Spacing had to be reduced below the comfortable default. */
  compressed: boolean;
  /** Chosen gaps (m) after fitting; defaults when unconstrained or roomy. */
  colGapM: number;
  rowGapM: number;
  /** Field footprint (m) at the chosen spacing, including turn margins: X × Z. */
  fieldWidthM: number;
  fieldDepthM: number;
  /** Smallest floor (m) the field can squeeze into at the tightest spacing. */
  minWidthM: number;
  minDepthM: number;
  /** Labels/ids of obstacles the centered footprint overlaps. */
  overlappingObstacles: string[];
}

function intervalsOverlap(a0: number, a1: number, b0: number, b1: number): boolean {
  return a0 < b1 && b0 < a1;
}

/**
 * Fit the field into the available room: footprint at the default spacing if
 * it fits, otherwise compress the gaps down to the physical minimums. The
 * field is assumed centered in the room; obstacles overlapping the footprint
 * are reported so the planner can warn.
 */
export function computeFieldFit(
  data: Pick<FieldProjectData, 'rows' | 'cols' | 'toppleDirection'>,
  room: RoomSpec | null | undefined,
): FieldFitResult {
  const horizontal = (data.toppleDirection ?? 'horizontal') === 'horizontal';
  // Count of dominos along the topple axis vs across the lines.
  const alongCount = horizontal ? data.cols : data.rows;
  const acrossCount = horizontal ? data.rows : data.cols;

  const footprint = (colSpacing: number, rowSpacing: number) => {
    const along = alongCount * colSpacing + 2 * TURN_MARGIN_M;
    const across = acrossCount * rowSpacing;
    return horizontal ? { x: along, z: across } : { x: across, z: along };
  };

  const minSpacingCol = DOMINO_THICKNESS_M + MIN_COL_GAP_M;
  const minSpacingRow = DOMINO_WIDTH_M + MIN_ROW_GAP_M;
  const min = footprint(minSpacingCol, minSpacingRow);

  if (!room) {
    const size = footprint(DOMINO_COL_SPACING_M, DOMINO_ROW_SPACING_M);
    return {
      hasRoom: false,
      fits: true,
      compressed: false,
      colGapM: DOMINO_COL_SPACING_M - DOMINO_THICKNESS_M,
      rowGapM: DOMINO_ROW_SPACING_M - DOMINO_WIDTH_M,
      fieldWidthM: size.x,
      fieldDepthM: size.z,
      minWidthM: min.x,
      minDepthM: min.z,
      overlappingObstacles: [],
    };
  }

  const roomW = room.widthFt / FT_PER_M;
  const roomD = room.depthFt / FT_PER_M;
  const availAlong = (horizontal ? roomW : roomD) - 2 * TURN_MARGIN_M;
  const availAcross = horizontal ? roomD : roomW;

  const wantedCol = Math.min(DOMINO_COL_SPACING_M, availAlong / alongCount);
  const wantedRow = Math.min(DOMINO_ROW_SPACING_M, availAcross / acrossCount);
  const fits = wantedCol >= minSpacingCol && wantedRow >= minSpacingRow;
  const colSpacing = Math.max(wantedCol, minSpacingCol);
  const rowSpacing = Math.max(wantedRow, minSpacingRow);
  const size = footprint(colSpacing, rowSpacing);

  // Centered footprint vs obstacles (room origin = top-left corner, feet).
  const overlapping: string[] = [];
  for (const obstacle of room.obstacles) {
    const ox = -roomW / 2 + obstacle.xFt / FT_PER_M;
    const oz = -roomD / 2 + obstacle.zFt / FT_PER_M;
    const ow = obstacle.widthFt / FT_PER_M;
    const od = obstacle.depthFt / FT_PER_M;
    if (
      intervalsOverlap(ox, ox + ow, -size.x / 2, size.x / 2) &&
      intervalsOverlap(oz, oz + od, -size.z / 2, size.z / 2)
    ) {
      overlapping.push(obstacle.label || 'obstacle');
    }
  }

  return {
    hasRoom: true,
    fits,
    compressed:
      colSpacing < DOMINO_COL_SPACING_M - 1e-9 || rowSpacing < DOMINO_ROW_SPACING_M - 1e-9,
    colGapM: colSpacing - DOMINO_THICKNESS_M,
    rowGapM: rowSpacing - DOMINO_WIDTH_M,
    fieldWidthM: size.x,
    fieldDepthM: size.z,
    minWidthM: min.x,
    minDepthM: min.z,
    overlappingObstacles: overlapping,
  };
}
