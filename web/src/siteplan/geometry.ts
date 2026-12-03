/**
 * Pure 2D metric geometry, snapping, overlapping-zone resolution, and stack clustering.
 * Zero framework dependencies.
 */
import type { Building, PlacedItem, Point2D, SitePlan, Wall } from './schema.ts';
import { polygonAreaM2Raw, resolveZonePaths } from './schema.ts';

export function distanceM(a: Point2D, b: Point2D): number {
  return Math.hypot(b[0] - a[0], b[1] - a[1]);
}

export function roundM(value: number, step = 0.01): number {
  const decimals = Math.max(0, Math.min(6, Math.ceil(-Math.log10(step)) + 1));
  return Number((Math.round(value / step) * step).toFixed(decimals));
}

export function formatLengthM(meters: number): string {
  return `${meters.toFixed(2).replace(/\.00$/, '')} m`;
}

export function polygonAreaM2(points: Point2D[]): number {
  return polygonAreaM2Raw(points);
}

export function polygonCentroid(points: Point2D[]): Point2D {
  if (!points.length) return [0, 0];
  let signedArea = 0;
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < points.length; i++) {
    const [x0, y0] = points[i];
    const [x1, y1] = points[(i + 1) % points.length];
    const cross = x0 * y1 - x1 * y0;
    signedArea += cross;
    cx += (x0 + x1) * cross;
    cy += (y0 + y1) * cross;
  }
  if (Math.abs(signedArea) < 1e-6) {
    const sum = points.reduce(([ax, ay], [x, y]) => [ax + x, ay + y], [0, 0]);
    return [sum[0] / points.length, sum[1] / points.length];
  }
  const factor = 1 / (3 * signedArea);
  return [cx * factor, cy * factor];
}

export function pointInPolygon(point: Point2D, polygon: Point2D[]): boolean {
  const [px, py] = point;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, yi] = polygon[i];
    const [xj, yj] = polygon[j];
    const intersects = ((yi > py) !== (yj > py))
      && (px < ((xj - xi) * (py - yi)) / (yj - yi) + xi);
    if (intersects) inside = !inside;
  }
  return inside;
}

export function localToSite(pt: Point2D, building: Building): Point2D {
  const rad = (building.rotation_deg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return [
    building.origin_m[0] + pt[0] * cos - pt[1] * sin,
    building.origin_m[1] + pt[0] * sin + pt[1] * cos,
  ];
}

export function siteToLocal(pt: Point2D, building: Building): Point2D {
  const dx = pt[0] - building.origin_m[0];
  const dy = pt[1] - building.origin_m[1];
  const rad = (-building.rotation_deg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return [dx * cos - dy * sin, dx * sin + dy * cos];
}

export function snapPoint(
  raw: Point2D,
  options: {
    gridM?: number;
    endpoints?: Point2D[];
    endpointRadiusM?: number;
    anchor?: Point2D | null;
    ortho?: boolean;
  } = {},
): Point2D {
  const radius = options.endpointRadiusM ?? 0.25;
  if (options.endpoints) {
    let best: Point2D | null = null;
    let bestDist = radius;
    for (const ep of options.endpoints) {
      const d = distanceM(raw, ep);
      if (d < bestDist) {
        bestDist = d;
        best = ep;
      }
    }
    if (best) return [best[0], best[1]];
  }

  let [x, y] = raw;
  if (options.anchor && options.ortho) {
    const dx = x - options.anchor[0];
    const dy = y - options.anchor[1];
    const angle = Math.atan2(dy, dx);
    const snappedAngle = Math.round(angle / (Math.PI / 4)) * (Math.PI / 4);
    const len = Math.hypot(dx, dy);
    x = options.anchor[0] + Math.cos(snappedAngle) * len;
    y = options.anchor[1] + Math.sin(snappedAngle) * len;
  }
  const grid = options.gridM ?? 0.25;
  if (grid > 0) {
    x = Math.round(x / grid) * grid;
    y = Math.round(y / grid) * grid;
  }
  return [roundM(x, 0.001), roundM(y, 0.001)];
}

export function resizeWallToLength(wall: Wall, newLengthM: number): Wall {
  const len = distanceM(wall.a, wall.b);
  if (len <= 1e-6 || newLengthM <= 0) return wall;
  const ux = (wall.b[0] - wall.a[0]) / len;
  const uy = (wall.b[1] - wall.a[1]) / len;
  const b: Point2D = [roundM(wall.a[0] + ux * newLengthM, 0.001), roundM(wall.a[1] + uy * newLengthM, 0.001)];
  const openings = wall.openings.filter(op => op.offset_m + op.width_m <= newLengthM + 1e-3);
  return { ...wall, b, openings };
}

export function projectPointOnWall(pt: Point2D, wall: Wall): { offsetM: number; distanceM: number; projected: Point2D } {
  const vx = wall.b[0] - wall.a[0];
  const vy = wall.b[1] - wall.a[1];
  const lenSq = vx * vx + vy * vy;
  if (lenSq <= 1e-8) return { offsetM: 0, distanceM: distanceM(pt, wall.a), projected: wall.a };
  const t = Math.max(0, Math.min(1, ((pt[0] - wall.a[0]) * vx + (pt[1] - wall.a[1]) * vy) / lenSq));
  const projected: Point2D = [wall.a[0] + t * vx, wall.a[1] + t * vy];
  return {
    offsetM: roundM(t * Math.sqrt(lenSq), 0.01),
    distanceM: distanceM(pt, projected),
    projected,
  };
}

export type ZoneCandidate = {
  zoneId: string;
  name: string;
  kind: string;
  segments: string[];
  dotted: string;
  depth: number;
  areaM2: number;
};

/**
 * Finds ALL zones on levelId containing (xM, yM) — supporting overlapping zones —
 * ordered most-specific first (deepest path, then smallest area).
 */
export function resolveOverlappingZones(
  plan: SitePlan,
  levelId: string,
  xM: number,
  yM: number,
): ZoneCandidate[] {
  const resolved = resolveZonePaths(plan);
  const candidates: ZoneCandidate[] = [];
  for (const zone of plan.zones) {
    if (zone.level_id !== levelId) continue;
    if (!pointInPolygon([xM, yM], zone.polygon)) continue;
    const path = resolved.get(zone.id);
    if (!path) continue;
    candidates.push({
      zoneId: zone.id,
      name: zone.name,
      kind: zone.kind,
      segments: path.segments,
      dotted: path.dotted,
      depth: path.depth,
      areaM2: path.areaM2,
    });
  }
  candidates.sort((a, b) => b.depth - a.depth || a.areaM2 - b.areaM2 || a.dotted.localeCompare(b.dotted));
  return candidates;
}

export type PlacementCluster = {
  id: string;
  level_id: string;
  x_m: number;
  y_m: number;
  items: PlacedItem[];
};

/**
 * Groups co-located devices (e.g., on the same shelf or rack) within radiusM
 * into a single visual cluster sorted top-to-bottom by z_m.
 */
export function clusterPlacedItems(items: PlacedItem[], radiusM = 0.35): PlacementCluster[] {
  const clusters: PlacementCluster[] = [];
  for (const item of items) {
    const match = clusters.find(
      c => c.level_id === item.level_id && distanceM([c.x_m, c.y_m], [item.x_m, item.y_m]) <= radiusM,
    );
    if (match) {
      match.items.push(item);
      const n = match.items.length;
      match.x_m = match.items.reduce((s, it) => s + it.x_m, 0) / n;
      match.y_m = match.items.reduce((s, it) => s + it.y_m, 0) / n;
    } else {
      clusters.push({
        id: `cluster:${item.level_id}:${item.id}`,
        level_id: item.level_id,
        x_m: item.x_m,
        y_m: item.y_m,
        items: [item],
      });
    }
  }
  for (const c of clusters) {
    c.items.sort((a, b) => (b.z_m ?? -1) - (a.z_m ?? -1) || a.label.localeCompare(b.label));
  }
  return clusters;
}

export function buildingBounds(building: Building): { minX: number; minY: number; maxX: number; maxY: number; width: number; height: number } {
  const xs = building.footprint.map(p => p[0]);
  const ys = building.footprint.map(p => p[1]);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  return { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY };
}
