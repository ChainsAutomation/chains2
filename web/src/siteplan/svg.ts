/**
 * Architectural SVG styling, wall/opening geometry, shared base-map renderer,
 * and standalone SVG exporter.
 * Zero framework dependencies — shared by cq_siteplan, cq_homenet (Svelte 5),
 * and chains-automation (SolidJS 2).
 */
import type { Building, Fixture, Level, Opening, PlacedItem, Point2D, SitePlan, Wall, Zone, ZoneKind } from './schema.ts';
import { effectiveLevelFootprint, floorLabel } from './schema.ts';
import { buildingBounds, clusterPlacedItems, distanceM, formatLengthM, localToSite, polygonAreaM2, polygonCentroid } from './geometry.ts';
import {
  collectZoneTints,
  renderLevelHeatmapSvg,
  renderLevelPointEffectsSvg,
  renderLevelRadiusSvg,
  renderLevelZoneBadgesSvg,
  renderLinksOverlaySvg,
  type HeatmapOverlay,
  type LinkOverlay,
  type PointEffectOverlay,
  type RadiusOverlay,
  type SitePlanOverlay,
  type ZoneBadgeOverlay,
} from './overlays.ts';

export type ZoneStyle = { fill: string; stroke: string; label: string; dash?: string };

export const ZONE_STYLES: Record<ZoneKind, ZoneStyle> = {
  living: { fill: '#f6f2e8', stroke: '#d6cbb4', label: '#5d5342' },
  bedroom: { fill: '#eef2f7', stroke: '#c7d2e0', label: '#455466' },
  kitchen: { fill: '#f4efe6', stroke: '#d5c7b2', label: '#60523f' },
  bath: { fill: '#e8f3f4', stroke: '#bdd7da', label: '#385d63' },
  utility: { fill: '#eceff1', stroke: '#c5ced3', label: '#4a5a63' },
  office: { fill: '#eef4ef', stroke: '#c4d6c7', label: '#3d5943' },
  garage: { fill: '#eaedee', stroke: '#c2cacd', label: '#46545a' },
  hallway: { fill: '#f3f2ef', stroke: '#d7d4cc', label: '#5b5850' },
  storage: { fill: '#efece8', stroke: '#cfc8bf', label: '#5a5248' },
  furniture: { fill: '#e7ded0', stroke: '#b8a890', label: '#5c4d3a', dash: '0.08 0.06' },
  rack: { fill: '#dde9ec', stroke: '#7fa4af', label: '#254e5a', dash: '0.08 0.06' },
  lawn: { fill: '#e8f0e2', stroke: '#b9cca9', label: '#4d6640' },
  garden: { fill: '#dfead6', stroke: '#a9c296', label: '#3f5a33' },
  patio: { fill: '#ede0ce', stroke: '#cbb496', label: '#68533a' },
  driveway: { fill: '#e5e3dc', stroke: '#c2beb2', label: '#5c584e' },
  deck: { fill: '#e9d9c2', stroke: '#c4aa87', label: '#634d34' },
  outdoor: { fill: '#edf2ea', stroke: '#c0cfb9', label: '#4b6144', dash: '0.18 0.12' },
  custom: { fill: '#eaf0f4', stroke: '#8daab8', label: '#375361', dash: '0.16 0.1' },
};

export const ROLE_COLORS: Record<string, string> = {
  router: '#1f5f8b',
  switch: '#20635c',
  ap: '#2b8a9b',
  panel: '#6b5b95',
  jack: '#b5651d',
  port: '#6b7e86',
  host: '#4c7c48',
  sensor: '#c45d3a',
  light: '#d18b17',
  climate: '#257a9c',
  lock: '#7b4f9d',
  camera: '#3c5a72',
  binary_sensor: '#b84b39',
  media: '#4b6b8a',
  device: '#2f7d6e',
};

export type WallSegmentPiece = { a: Point2D; b: Point2D };
export type RenderedOpening = {
  opening: Opening;
  p1: Point2D;
  p2: Point2D;
  nx: number;
  ny: number;
  ux: number;
  uy: number;
  thickness: number;
  doorLeafEnd?: Point2D;
  doorArcPath?: string;
};

/**
 * Splits a wall into solid masonry pieces and geometric door/window openings.
 */
export function decomposeWall(wall: Wall): { segments: WallSegmentPiece[]; openings: RenderedOpening[] } {
  const len = distanceM(wall.a, wall.b);
  if (len <= 1e-6) return { segments: [], openings: [] };
  const ux = (wall.b[0] - wall.a[0]) / len;
  const uy = (wall.b[1] - wall.a[1]) / len;
  const nx = -uy;
  const ny = ux;
  const ptAt = (d: number): Point2D => [wall.a[0] + ux * d, wall.a[1] + uy * d];

  const sorted = [...wall.openings].sort((a, b) => a.offset_m - b.offset_m);
  const segments: WallSegmentPiece[] = [];
  const openings: RenderedOpening[] = [];
  let cursor = 0;

  for (const op of sorted) {
    const start = Math.max(cursor, Math.min(len, op.offset_m));
    const end = Math.max(start, Math.min(len, op.offset_m + op.width_m));
    if (start - cursor > 1e-3) {
      segments.push({ a: ptAt(cursor), b: ptAt(start) });
    }
    const p1 = ptAt(start);
    const p2 = ptAt(end);
    const w = end - start;
    const item: RenderedOpening = { opening: op, p1, p2, nx, ny, ux, uy, thickness: wall.thickness_m };
    if (op.kind === 'door' && w > 0.05 && op.swing !== 'none' && op.swing !== 'sliding') {
      const inward = op.swing.startsWith('in') ? 1 : -1;
      const fromRight = op.swing.endsWith('right');
      const hinge = fromRight ? p2 : p1;
      const latch = fromRight ? p1 : p2;
      const openEnd: Point2D = [hinge[0] + nx * inward * w, hinge[1] + ny * inward * w];
      const sweep = (inward === 1) !== fromRight ? 1 : 0;
      item.doorLeafEnd = openEnd;
      item.doorArcPath = `M ${latch[0].toFixed(3)} ${latch[1].toFixed(3)} A ${w.toFixed(3)} ${w.toFixed(3)} 0 0 ${sweep} ${openEnd[0].toFixed(3)} ${openEnd[1].toFixed(3)}`;
    }
    openings.push(item);
    cursor = end;
  }
  if (len - cursor > 1e-3) {
    segments.push({ a: ptAt(cursor), b: ptAt(len) });
  }
  return { segments, openings };
}

export function polygonPointsAttr(points: Point2D[]): string {
  return points.map(([x, y]) => `${x.toFixed(3)},${y.toFixed(3)}`).join(' ');
}

export function wallColor(kind: Wall['kind']): string {
  switch (kind) {
    case 'exterior': return '#23373f';
    case 'interior': return '#4b636d';
    case 'fence': return '#7d8e7a';
    case 'retaining': return '#6f6b63';
  }
}

export function pinColor(item: Pick<PlacedItem, 'role' | 'kind'>): string {
  return ROLE_COLORS[item.role.toLowerCase()] ?? ROLE_COLORS[item.kind.toLowerCase()] ?? '#20635c';
}

function escapeXml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function buildingMissingFloorSummary(plan: SitePlan, bld: Building): string {
  const bLevels = plan.levels
    .filter(l => l.building_id === bld.id)
    .sort((a, b) => a.ordinal - b.ordinal);
  if (!bLevels.length) return 'No floors';
  if (bLevels.length === 1) return `${floorLabel(bLevels[0].ordinal)} only`;
  return `${floorLabel(bLevels[0].ordinal)}–${floorLabel(bLevels[bLevels.length - 1].ordinal)}`;
}

/**
 * Shared architectural SVG <defs> (metric grid, roof hatch, building & pin shadows).
 */
export function renderArchitecturalDefs(prefix = 'sp'): string {
  return `
    <pattern id="${prefix}-grid-sm" width="1" height="1" patternUnits="userSpaceOnUse">
      <path d="M 1 0 L 0 0 0 1" fill="none" stroke="#e9efee" stroke-width="0.022" />
    </pattern>
    <pattern id="${prefix}-grid-lg" width="5" height="5" patternUnits="userSpaceOnUse">
      <rect width="5" height="5" fill="url(#${prefix}-grid-sm)" />
      <path d="M 5 0 L 0 0 0 5" fill="none" stroke="#d9e3e5" stroke-width="0.036" />
    </pattern>
    <pattern id="${prefix}-roof-hatch" width="0.7" height="0.7" patternUnits="userSpaceOnUse" patternTransform="rotate(35)">
      <rect width="0.7" height="0.7" fill="#e9eff0" />
      <line x1="0" y1="0" x2="0" y2="0.7" stroke="#cfdadd" stroke-width="0.09" />
    </pattern>
    <filter id="${prefix}-building-shadow" x="-10%" y="-10%" width="125%" height="125%">
      <feDropShadow dx="0.22" dy="0.28" stdDeviation="0.26" flood-color="#19333d" flood-opacity="0.16" />
    </filter>
    <filter id="${prefix}-pin-shadow" x="-30%" y="-30%" width="160%" height="160%">
      <feDropShadow dx="0" dy="0.06" stdDeviation="0.07" flood-color="#14282f" flood-opacity="0.26" />
    </filter>
    <filter id="${prefix}-heat-blur" x="-20%" y="-20%" width="140%" height="140%">
      <feGaussianBlur stdDeviation="0.58" />
    </filter>
  `;
}

function renderWallSvg(
  wall: Wall,
  showDimensions: boolean,
  isOverview: boolean,
  boundsCenter: Point2D | null,
  ghost: boolean,
): string {
  const { segments, openings } = decomposeWall(wall);
  const stroke = wallColor(wall.kind);
  const dash = wall.kind === 'fence' ? ' stroke-dasharray="0.26 0.15"' : '';
  const parts: string[] = [];

  for (const seg of segments) {
    parts.push(`<line x1="${seg.a[0].toFixed(3)}" y1="${seg.a[1].toFixed(3)}" x2="${seg.b[0].toFixed(3)}" y2="${seg.b[1].toFixed(3)}" stroke="${stroke}" stroke-width="${wall.thickness_m}" stroke-linecap="square"${dash} />`);
  }
  for (const op of openings) {
    if (op.opening.kind === 'window') {
      const half = op.thickness * 0.48;
      parts.push(`<line x1="${op.p1[0].toFixed(3)}" y1="${op.p1[1].toFixed(3)}" x2="${op.p2[0].toFixed(3)}" y2="${op.p2[1].toFixed(3)}" stroke="#ffffff" stroke-width="${(op.thickness * 0.92).toFixed(3)}" />`);
      parts.push(`<line x1="${op.p1[0].toFixed(3)}" y1="${op.p1[1].toFixed(3)}" x2="${op.p2[0].toFixed(3)}" y2="${op.p2[1].toFixed(3)}" stroke="#5e96a8" stroke-width="${Math.max(0.04, op.thickness * 0.25).toFixed(3)}" />`);
      parts.push(`<line x1="${(op.p1[0] - op.nx * half).toFixed(3)}" y1="${(op.p1[1] - op.ny * half).toFixed(3)}" x2="${(op.p1[0] + op.nx * half).toFixed(3)}" y2="${(op.p1[1] + op.ny * half).toFixed(3)}" stroke="${stroke}" stroke-width="0.04" />`);
      parts.push(`<line x1="${(op.p2[0] - op.nx * half).toFixed(3)}" y1="${(op.p2[1] - op.ny * half).toFixed(3)}" x2="${(op.p2[0] + op.nx * half).toFixed(3)}" y2="${(op.p2[1] + op.ny * half).toFixed(3)}" stroke="${stroke}" stroke-width="0.04" />`);
    } else if (op.opening.kind === 'door') {
      const fromRight = op.opening.swing.endsWith('right');
      const hinge = fromRight ? op.p2 : op.p1;
      if (op.doorArcPath && op.doorLeafEnd) {
        parts.push(`<path d="${op.doorArcPath}" fill="none" stroke="#8aa0a8" stroke-width="0.032" stroke-dasharray="0.09 0.07" />`);
        parts.push(`<line x1="${hinge[0].toFixed(3)}" y1="${hinge[1].toFixed(3)}" x2="${op.doorLeafEnd[0].toFixed(3)}" y2="${op.doorLeafEnd[1].toFixed(3)}" stroke="#634f3d" stroke-width="0.068" stroke-linecap="round" />`);
      } else {
        parts.push(`<line x1="${op.p1[0].toFixed(3)}" y1="${op.p1[1].toFixed(3)}" x2="${op.p2[0].toFixed(3)}" y2="${op.p2[1].toFixed(3)}" stroke="#8aa0a8" stroke-width="0.05" stroke-dasharray="0.14 0.1" />`);
      }
    } else {
      parts.push(`<line x1="${op.p1[0].toFixed(3)}" y1="${op.p1[1].toFixed(3)}" x2="${op.p2[0].toFixed(3)}" y2="${op.p2[1].toFixed(3)}" stroke="#a1b4ba" stroke-width="0.045" stroke-dasharray="0.12 0.1" />`);
    }
  }
  const len = distanceM(wall.a, wall.b);
  if (showDimensions && !ghost && (wall.kind === 'exterior' || (!isOverview && len >= 2.6))) {
    const mx = (wall.a[0] + wall.b[0]) / 2;
    const my = (wall.a[1] + wall.b[1]) / 2;
    const ux = (wall.b[0] - wall.a[0]) / len;
    const uy = (wall.b[1] - wall.a[1]) / len;
    const nx = -uy;
    const ny = ux;
    const outwardSign = (wall.kind === 'exterior' && boundsCenter)
      ? ((mx - boundsCenter[0]) * nx + (my - boundsCenter[1]) * ny >= 0 ? 1 : -1)
      : 1;
    const off = (wall.kind === 'exterior' ? 0.56 : 0.28) * outwardSign;
    const tx = mx + nx * off;
    const ty = my + ny * off;
    const isVert = Math.abs(uy) > Math.abs(ux);
    const rot = isVert ? ` transform="rotate(-90 ${tx.toFixed(3)} ${ty.toFixed(3)})"` : '';
    const fs = wall.kind === 'exterior' ? '0.28' : '0.21';
    const fw = wall.kind === 'exterior' ? '600' : '500';
    const fill = wall.kind === 'exterior' ? '#36505a' : '#657d87';
    parts.push(`<text x="${tx.toFixed(3)}" y="${ty.toFixed(3)}" text-anchor="middle" dominant-baseline="middle"${rot} font-size="${fs}" font-weight="${fw}" font-family="ui-monospace,monospace" fill="${fill}" paint-order="stroke" stroke="#f9f9f5" stroke-width="0.11" stroke-linejoin="round" pointer-events="none">${escapeXml(formatLengthM(len))}</text>`);
  }
  return parts.join('\n');
}

function renderFixtureSvg(fix: Fixture, ghost: boolean): string {
  const cx = fix.x_m + fix.width_m / 2;
  const cy = fix.y_m + fix.height_m / 2;
  const transform = fix.rotation_deg ? ` transform="rotate(${fix.rotation_deg} ${cx.toFixed(3)} ${cy.toFixed(3)})"` : '';
  if (fix.kind === 'tree') {
    const r = Math.min(fix.width_m, fix.height_m) / 2;
    return `<g${transform}><circle cx="${(cx + 0.12).toFixed(3)}" cy="${(cy + 0.14).toFixed(3)}" r="${r.toFixed(3)}" fill="#263b2a" fill-opacity="0.08" /><circle cx="${cx.toFixed(3)}" cy="${cy.toFixed(3)}" r="${r.toFixed(3)}" fill="#c4dbb4" fill-opacity="0.76" stroke="#7ca269" stroke-width="0.05" /><circle cx="${(cx - r * 0.18).toFixed(3)}" cy="${(cy - r * 0.16).toFixed(3)}" r="${(r * 0.56).toFixed(3)}" fill="#d7e8ca" fill-opacity="0.55" /><circle cx="${cx.toFixed(3)}" cy="${cy.toFixed(3)}" r="${(r * 0.14).toFixed(3)}" fill="#6d5640" /></g>`;
  }
  if (fix.kind === 'stairs') {
    const treads = Math.max(4, Math.round(fix.height_m / 0.28));
    const lines: string[] = [
      `<rect x="${fix.x_m.toFixed(3)}" y="${fix.y_m.toFixed(3)}" width="${fix.width_m.toFixed(3)}" height="${fix.height_m.toFixed(3)}" rx="0.05" fill="#f5f1e8" stroke="#7a8c94" stroke-width="0.05" />`,
    ];
    for (let i = 1; i < treads; i++) {
      const y = fix.y_m + (fix.height_m * i) / treads;
      lines.push(`<line x1="${fix.x_m.toFixed(3)}" y1="${y.toFixed(3)}" x2="${(fix.x_m + fix.width_m).toFixed(3)}" y2="${y.toFixed(3)}" stroke="#9aa8ae" stroke-width="0.032" />`);
    }
    lines.push(`<line x1="${cx.toFixed(3)}" y1="${(fix.y_m + fix.height_m * 0.8).toFixed(3)}" x2="${cx.toFixed(3)}" y2="${(fix.y_m + fix.height_m * 0.2).toFixed(3)}" stroke="#5a6e77" stroke-width="0.045" />`);
    lines.push(`<polyline points="${(cx - 0.16).toFixed(3)},${(fix.y_m + fix.height_m * 0.34).toFixed(3)} ${cx.toFixed(3)},${(fix.y_m + fix.height_m * 0.18).toFixed(3)} ${(cx + 0.16).toFixed(3)},${(fix.y_m + fix.height_m * 0.34).toFixed(3)}" fill="none" stroke="#5a6e77" stroke-width="0.045" />`);
    if (!ghost && fix.label) {
      lines.push(`<rect x="${(cx - 0.52).toFixed(3)}" y="${(cy - 0.18).toFixed(3)}" width="1.04" height="0.36" rx="0.1" fill="#ffffff" fill-opacity="0.88" stroke="#c3d0d5" stroke-width="0.025" />`);
      lines.push(`<text x="${cx.toFixed(3)}" y="${(cy + 0.01).toFixed(3)}" text-anchor="middle" dominant-baseline="middle" font-size="0.21" font-weight="700" fill="#324a54">${escapeXml(fix.label)}</text>`);
    }
    return `<g${transform}>${lines.join('')}</g>`;
  }
  const isTech = fix.kind === 'rack' || fix.kind === 'panel';
  const fill = isTech ? '#d6e6ea' : '#e9e0d3';
  const stroke = isTech ? '#4c7b8a' : '#ad9d86';
  const techLines = isTech
    ? `<line x1="${(fix.x_m + 0.1).toFixed(3)}" y1="${(fix.y_m + fix.height_m * 0.3).toFixed(3)}" x2="${(fix.x_m + fix.width_m - 0.1).toFixed(3)}" y2="${(fix.y_m + fix.height_m * 0.3).toFixed(3)}" stroke="#7aa3b0" stroke-width="0.025" /><line x1="${(fix.x_m + 0.1).toFixed(3)}" y1="${(fix.y_m + fix.height_m * 0.7).toFixed(3)}" x2="${(fix.x_m + fix.width_m - 0.1).toFixed(3)}" y2="${(fix.y_m + fix.height_m * 0.7).toFixed(3)}" stroke="#7aa3b0" stroke-width="0.025" />`
    : '';
  const label = !ghost && fix.label
    ? `<text x="${cx.toFixed(3)}" y="${cy.toFixed(3)}" text-anchor="middle" dominant-baseline="middle" font-size="0.21" font-weight="600" fill="${isTech ? '#234a57' : '#594b39'}" pointer-events="none">${escapeXml(fix.label)}</text>`
    : '';
  return `<g${transform}><rect x="${fix.x_m.toFixed(3)}" y="${fix.y_m.toFixed(3)}" width="${fix.width_m.toFixed(3)}" height="${fix.height_m.toFixed(3)}" rx="0.07" fill="${fill}" stroke="${stroke}" stroke-width="0.045" />${techLines}${label}</g>`;
}

function safeDomId(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_-]/g, '_');
}

function renderZonePolygonSvg(
  zone: Zone,
  highlightedZoneId: string | null,
  ghost: boolean,
  tint?: { fill: string; opacity?: number; stroke?: string } | null,
): string {
  const st = ZONE_STYLES[zone.kind] ?? ZONE_STYLES.custom;
  const isNested = Boolean(zone.parent_id);
  const isOverlay = !isNested && (zone.kind === 'custom' || zone.kind === 'outdoor');
  const isHi = !ghost && highlightedZoneId === zone.id;
  const fill = tint?.fill || zone.color || st.fill;
  const opacity = tint?.opacity != null
    ? tint.opacity.toFixed(2)
    : (isOverlay ? '0.18' : isNested ? '0.52' : '0.92');
  const stroke = isHi ? '#20635c' : (tint?.stroke || st.stroke);
  const sw = isHi ? '0.11' : (isOverlay ? '0.065' : isNested ? '0.048' : '0.038');
  const dash = (isNested || isOverlay || st.dash) ? ` stroke-dasharray="${st.dash ?? '0.14 0.09'}"` : '';
  return `<g class="fp-zone-g" data-zone-id="${escapeXml(zone.id)}"><polygon points="${polygonPointsAttr(zone.polygon)}" fill="${fill}" fill-opacity="${opacity}" stroke="${stroke}" stroke-width="${sw}"${dash} /></g>`;
}

function renderZoneLabelSvg(
  zone: Zone,
  ghost: boolean,
  tint?: { fill: string; opacity?: number; stroke?: string } | null,
): string {
  if (ghost) return '';
  const st = ZONE_STYLES[zone.kind] ?? ZONE_STYLES.custom;
  const isNested = Boolean(zone.parent_id);
  const isOverlay = !isNested && (zone.kind === 'custom' || zone.kind === 'outdoor');
  const [cx, cy] = polygonCentroid(zone.polygon);
  const area = polygonAreaM2(zone.polygon);
  const minY = Math.min(...zone.polygon.map(p => p[1]));
  const maxY = Math.max(...zone.polygon.map(p => p[1]));
  const minX = Math.min(...zone.polygon.map(p => p[0]));
  const halo = tint?.fill || zone.color || st.fill;
  const parts: string[] = [];
  if (isOverlay) {
    parts.push(`<text x="${(minX + 0.35).toFixed(3)}" y="${(minY + 0.42).toFixed(3)}" text-anchor="start" dominant-baseline="middle" font-size="0.25" font-weight="700" letter-spacing="0.01" fill="${st.label}" paint-order="stroke" stroke="#ffffff" stroke-width="0.1" stroke-linejoin="round" pointer-events="none">${escapeXml(zone.name)} · ${area.toFixed(0)} m²</text>`);
  } else {
    const labelY = isNested ? (maxY - minY < 1.2 ? minY - 0.18 : minY + 0.24) : (area >= 3 ? cy - 0.14 : cy);
    const fs = isNested ? '0.22' : (area >= 8 ? '0.35' : '0.28');
    parts.push(`<text x="${cx.toFixed(3)}" y="${labelY.toFixed(3)}" text-anchor="middle" dominant-baseline="middle" font-size="${fs}" font-weight="600" letter-spacing="-0.01" fill="${st.label}" paint-order="stroke" stroke="${halo}" stroke-width="0.09" stroke-linejoin="round" pointer-events="none">${escapeXml(zone.name)}</text>`);
    if (area >= 3 && !isNested) {
      parts.push(`<text x="${cx.toFixed(3)}" y="${(cy + 0.24).toFixed(3)}" text-anchor="middle" dominant-baseline="middle" font-size="0.21" fill="${st.label}" opacity="0.78" paint-order="stroke" stroke="${halo}" stroke-width="0.06" stroke-linejoin="round" pointer-events="none">${area.toFixed(1)} m²</text>`);
    }
  }
  return parts.join('');
}

export function renderLevelGeometrySvg(
  plan: SitePlan,
  lvl: Level,
  options: {
    ghost?: boolean;
    showZones?: boolean;
    showDimensions?: boolean;
    isOverview?: boolean;
    boundsCenter?: Point2D | null;
    highlightedZoneId?: string | null;
    zoneTints?: Record<string, string>;
    overlays?: SitePlanOverlay[];
    defsPrefix?: string;
    clipPathId?: string | null;
  } = {},
): string {
  const ghost = options.ghost ?? false;
  const showZones = options.showZones ?? true;
  const showDimensions = options.showDimensions ?? true;
  const isOverview = options.isOverview ?? false;
  const boundsCenter = options.boundsCenter ?? null;
  const hiZone = options.highlightedZoneId ?? null;
  const prefix = options.defsPrefix ?? 'sp';
  const overlays = ghost ? [] : (options.overlays ?? []);
  const tintMap = collectZoneTints(overlays, options.zoneTints);

  const zones = plan.zones.filter(z => z.level_id === lvl.id);
  const walls = plan.walls.filter(w => w.level_id === lvl.id);
  const fixtures = plan.fixtures.filter(f => f.level_id === lvl.id);
  const baseZones = zones.filter(z => !z.parent_id && z.kind !== 'custom' && z.kind !== 'outdoor');
  const overlayZones = zones.filter(z => !z.parent_id && (z.kind === 'custom' || z.kind === 'outdoor'));
  const nestedZones = zones.filter(z => Boolean(z.parent_id));
  const orderedZones = [...baseZones, ...nestedZones, ...overlayZones];

  const heatmaps = overlays.filter((o): o is HeatmapOverlay => o.kind === 'heatmap');
  const radii = overlays.filter((o): o is RadiusOverlay => o.kind === 'radius');
  const zoneBadges = overlays.filter((o): o is ZoneBadgeOverlay => o.kind === 'zone_badge');
  const pointEffects = overlays.filter((o): o is PointEffectOverlay => o.kind === 'point_effect');

  const out: string[] = [];
  // 1. Zone base polygons (+ zone_tint fills)
  if (showZones) {
    for (const z of orderedZones) {
      out.push(renderZonePolygonSvg(z, hiZone, ghost, tintMap[z.id]));
    }
  }
  // 2. Under-wall spatial overlays (clipped heatmaps & coverage/glow radii)
  for (const hm of heatmaps) {
    const svg = renderLevelHeatmapSvg(plan, lvl, hm, prefix, options.clipPathId);
    if (svg) out.push(svg);
  }
  for (const rad of radii) {
    const svg = renderLevelRadiusSvg(lvl, rad, options.clipPathId);
    if (svg) out.push(svg);
  }
  // 3. Architectural fixtures & walls/openings/dimensions
  for (const f of fixtures) out.push(renderFixtureSvg(f, ghost));
  for (const w of walls) out.push(renderWallSvg(w, showDimensions, isOverview, boundsCenter, ghost));
  // 4. Crisp zone labels on top of heatmaps & radii
  if (showZones && !ghost) {
    for (const z of orderedZones) {
      out.push(renderZoneLabelSvg(z, ghost, tintMap[z.id]));
    }
  }
  // 5. Mid-layer level-local overlays (zone badges & point effects)
  if (zoneBadges.length) {
    const svg = renderLevelZoneBadgesSvg(plan, lvl, zoneBadges, isOverview);
    if (svg) out.push(svg);
  }
  if (pointEffects.length) {
    const svg = renderLevelPointEffectsSvg(lvl, pointEffects, isOverview);
    if (svg) out.push(svg);
  }
  return `<g${ghost ? ' opacity="0.16" pointer-events="none"' : ''}>${out.join('\n')}</g>`;
}

export type BaseRenderOptions = {
  /** 'overview' or a specific building.id */
  scope?: string;
  /** Active story ordinal when scope === 'overview' (0 = 1st floor, 1 = 2nd floor, -1 = Basement) */
  ordinal?: number;
  /** Specific level ID when viewing a single building/level */
  levelId?: string | null;
  showDimensions?: boolean;
  showZones?: boolean;
  showOnionSkin?: boolean;
  highlightedZoneId?: string | null;
  /** Optional map of zoneId -> hex fill tint (legacy shorthand; prefer overlays with kind: 'zone_tint') */
  zoneTints?: Record<string, string>;
  /** Composable domain-agnostic overlays (heatmaps, radii, zone tints, links, zone badges, point effects) */
  overlays?: SitePlanOverlay[];
  /** Prefix matching renderArchitecturalDefs(prefix) */
  defsPrefix?: string;
};

/**
 * Renders the shared architectural base layer (lot, outdoor, buildings, lower-roof hatches,
 * roof silhouettes, rooms/zones, fixtures, walls/doors/windows, dimensions) as pure SVG <g> markup.
 * Consumer apps embed this inside their own interactive <svg> and layer reactive device pins/controls on top.
 */
export function renderArchitecturalBaseSvg(plan: SitePlan, options: BaseRenderOptions = {}): string {
  const scope = options.scope ?? (options.levelId ? 'level' : 'overview');
  const ordinal = options.ordinal ?? 0;
  const showDimensions = options.showDimensions ?? true;
  const showZones = options.showZones ?? true;
  const showOnionSkin = options.showOnionSkin ?? false;
  const hiZone = options.highlightedZoneId ?? null;
  const zoneTints = options.zoneTints ?? {};
  const overlays = options.overlays ?? [];
  const linkOverlays = overlays.filter((o): o is LinkOverlay => o.kind === 'link');
  const prefix = options.defsPrefix ?? 'sp';

  const buildingById = new Map(plan.buildings.map(b => [b.id, b]));
  const parts: string[] = [];
  let activeRenderedLevelId: string | null = options.levelId ?? null;

  if (scope === 'overview') {
    const lotClipId = `${prefix}-clip-lot`;
    parts.push(`<clipPath id="${lotClipId}"><rect x="0" y="0" width="${plan.site.width_m}" height="${plan.site.height_m}" /></clipPath>`);
    parts.push(`<rect x="0" y="0" width="${plan.site.width_m}" height="${plan.site.height_m}" fill="#f1f5ec" stroke="#9db296" stroke-width="0.09" stroke-dasharray="0.4 0.22" />`);
    if (showDimensions) {
      parts.push(`<text x="${(plan.site.width_m / 2).toFixed(3)}" y="-0.65" text-anchor="middle" font-size="0.44" font-weight="600" font-family="ui-monospace,monospace" fill="#546c5c">${escapeXml(formatLengthM(plan.site.width_m))}</text>`);
      parts.push(`<text x="-0.75" y="${(plan.site.height_m / 2).toFixed(3)}" text-anchor="middle" font-size="0.44" font-weight="600" font-family="ui-monospace,monospace" fill="#546c5c" transform="rotate(-90 -0.75 ${(plan.site.height_m / 2).toFixed(3)})">${escapeXml(formatLengthM(plan.site.height_m))}</text>`);
    }
    const outdoorLevel = plan.levels.find(l => !l.building_id);
    if (outdoorLevel) {
      parts.push(renderLevelGeometrySvg(plan, outdoorLevel, {
        showZones, showDimensions: false, isOverview: true, highlightedZoneId: hiZone, zoneTints, overlays, defsPrefix: prefix, clipPathId: lotClipId,
      }));
    }
    for (const bld of plan.buildings) {
      const bLvl = plan.levels.find(l => l.building_id === bld.id && l.ordinal === ordinal);
      const bounds = buildingBounds(bld);
      const pillLabel = bLvl
        ? `${bld.name} · ${floorLabel(bLvl.ordinal)}`
        : `${bld.name} · ${buildingMissingFloorSummary(plan, bld)}`;
      const pillW = Math.max(3.6, pillLabel.length * 0.22 + 0.85);
      const inner: string[] = [];
      if (bLvl) {
        const lvlFp = effectiveLevelFootprint(bLvl, bld) ?? bld.footprint;
        const lvlCenter = polygonCentroid(lvlFp);
        const clipId = `${prefix}-clip-${safeDomId(bLvl.id)}`;
        inner.push(`<clipPath id="${clipId}"><polygon points="${polygonPointsAttr(lvlFp)}" /></clipPath>`);
        if (bLvl.footprint && bLvl.footprint.length >= 3) {
          inner.push(`<polygon points="${polygonPointsAttr(bld.footprint)}" fill="url(#${prefix}-roof-hatch)" fill-opacity="0.72" stroke="#98abb3" stroke-width="0.06" stroke-dasharray="0.24 0.14" />`);
        }
        inner.push(`<polygon points="${polygonPointsAttr(lvlFp)}" fill="#ffffff" stroke="#9eb2ba" stroke-width="0.06" filter="url(#${prefix}-building-shadow)" />`);
        inner.push(renderLevelGeometrySvg(plan, bLvl, {
          showZones, showDimensions, isOverview: true, boundsCenter: lvlCenter, highlightedZoneId: hiZone, zoneTints, overlays, defsPrefix: prefix, clipPathId: clipId,
        }));
      } else {
        const roofCenter = polygonCentroid(bld.footprint);
        inner.push(`<g class="fp-roof-silhouette" data-open-building="${escapeXml(bld.id)}" role="button" tabindex="0" aria-label="Open ${escapeXml(bld.name)}">
          <polygon points="${polygonPointsAttr(bld.footprint)}" fill="url(#${prefix}-roof-hatch)" fill-opacity="0.82" stroke="#92a6ae" stroke-width="0.08" stroke-dasharray="0.28 0.16" />
          <text x="${roofCenter[0].toFixed(3)}" y="${(roofCenter[1] - 0.22).toFixed(3)}" text-anchor="middle" dominant-baseline="middle" font-size="0.42" font-weight="650" fill="#455d66" paint-order="stroke" stroke="#eef3f4" stroke-width="0.16">${escapeXml(bld.name)}</text>
          <text x="${roofCenter[0].toFixed(3)}" y="${(roofCenter[1] + 0.34).toFixed(3)}" text-anchor="middle" dominant-baseline="middle" font-size="0.28" fill="#5f7680" paint-order="stroke" stroke="#eef3f4" stroke-width="0.14">No ${escapeXml(floorLabel(ordinal))} (${escapeXml(buildingMissingFloorSummary(plan, bld))})</text>
        </g>`);
      }
      inner.push(`<g class="fp-bld-pill" data-open-building="${escapeXml(bld.id)}" role="button" tabindex="0" aria-label="Open ${escapeXml(bld.name)}">
        <rect x="${bounds.minX.toFixed(3)}" y="${(bounds.minY - 1.32).toFixed(3)}" width="${pillW.toFixed(3)}" height="0.64" rx="0.24" fill="${bLvl ? '#14282f' : '#5a7079'}" fill-opacity="0.92" />
        <text x="${(bounds.minX + 0.38).toFixed(3)}" y="${(bounds.minY - 0.99).toFixed(3)}" dominant-baseline="middle" font-size="0.34" font-weight="700" fill="#e6faf6">${escapeXml(pillLabel)}</text>
      </g>`);
      parts.push(`<g transform="translate(${bld.origin_m[0]}, ${bld.origin_m[1]}) rotate(${bld.rotation_deg})">${inner.join('\n')}</g>`);
    }
  } else {
    const lvl = options.levelId
      ? plan.levels.find(l => l.id === options.levelId)
      : plan.levels.find(l => l.building_id === scope && l.ordinal === ordinal)
        ?? plan.levels.find(l => l.building_id === scope);
    if (lvl) {
      activeRenderedLevelId = lvl.id;
      const bld = lvl.building_id ? buildingById.get(lvl.building_id) : undefined;
      const curFp = bld ? (effectiveLevelFootprint(lvl, bld) ?? bld.footprint) : null;
      const curCenter = curFp ? polygonCentroid(curFp) : null;
      let clipId: string | null = null;
      if (bld && curFp) {
        clipId = `${prefix}-clip-${safeDomId(lvl.id)}`;
        parts.push(`<clipPath id="${clipId}"><polygon points="${polygonPointsAttr(curFp)}" /></clipPath>`);
        if (lvl.footprint && lvl.footprint.length >= 3) {
          parts.push(`<polygon points="${polygonPointsAttr(bld.footprint)}" fill="url(#${prefix}-roof-hatch)" fill-opacity="0.72" stroke="#98abb3" stroke-width="0.06" stroke-dasharray="0.24 0.14" />`);
        }
        parts.push(`<polygon points="${polygonPointsAttr(curFp)}" fill="#ffffff" stroke="#b9c8ce" stroke-width="0.06" filter="url(#${prefix}-building-shadow)" />`);
      }
      if (showOnionSkin && lvl.building_id) {
        const below = plan.levels
          .filter(l => l.building_id === lvl.building_id && l.ordinal < lvl.ordinal)
          .sort((a, b) => b.ordinal - a.ordinal)[0];
        if (below) {
          parts.push(renderLevelGeometrySvg(plan, below, {
            ghost: true, showZones, showDimensions: false, isOverview: false, boundsCenter: curCenter, defsPrefix: prefix,
          }));
        }
      }
      parts.push(renderLevelGeometrySvg(plan, lvl, {
        showZones, showDimensions, isOverview: false, boundsCenter: curCenter, highlightedZoneId: hiZone, zoneTints, overlays, defsPrefix: prefix, clipPathId: clipId,
      }));
    }
  }

  // Vector links (cables/uplinks/connections) rendered in view space across walls/buildings
  if (linkOverlays.length) {
    const linksSvg = renderLinksOverlaySvg(plan, linkOverlays, scope, ordinal, activeRenderedLevelId);
    if (linksSvg) parts.push(linksSvg);
  }

  return parts.join('\n');
}

/**
 * Exports a clean, standalone architectural SVG for either a single level
 * or the entire property overview (outdoor + all buildings at a given story ordinal).
 */
export function exportSitePlanSvg(
  plan: SitePlan,
  items: PlacedItem[],
  options: { levelId?: string | null; ordinal?: number; showDimensions?: boolean; overlays?: SitePlanOverlay[] } = {},
): string {
  const showDimensions = options.showDimensions ?? true;
  const singleLevel: Level | undefined = options.levelId
    ? plan.levels.find(l => l.id === options.levelId)
    : undefined;
  const buildingById = new Map(plan.buildings.map(b => [b.id, b]));

  let vbX = -1.6;
  let vbY = -1.8;
  let vbW = plan.site.width_m + 3.2;
  let vbH = plan.site.height_m + 3.4;

  if (singleLevel) {
    const bld = singleLevel.building_id ? buildingById.get(singleLevel.building_id) : undefined;
    if (bld) {
      const b = buildingBounds(bld);
      vbX = b.minX - 1.4;
      vbY = b.minY - 1.4;
      vbW = b.width + 2.8;
      vbH = b.height + 2.8;
    }
  }

  const baseSvg = renderArchitecturalBaseSvg(plan, {
    scope: singleLevel ? (singleLevel.building_id ?? 'level') : 'overview',
    levelId: singleLevel?.id ?? null,
    ordinal: options.ordinal ?? 0,
    showDimensions,
    showZones: true,
    overlays: options.overlays,
    defsPrefix: 'exp',
  });

  const pinParts: string[] = [];
  if (singleLevel) {
    for (const c of clusterPlacedItems(items.filter(i => i.level_id === singleLevel.id))) {
      const color = pinColor(c.items[0]);
      const label = c.items.length > 1 ? String(c.items.length) : c.items[0].label.slice(0, 1).toUpperCase();
      pinParts.push(`<g><circle cx="${c.x_m.toFixed(3)}" cy="${c.y_m.toFixed(3)}" r="0.28" fill="${color}" stroke="#ffffff" stroke-width="0.06" filter="url(#exp-pin-shadow)" /><text x="${c.x_m.toFixed(3)}" y="${c.y_m.toFixed(3)}" text-anchor="middle" dominant-baseline="middle" font-size="0.24" font-weight="700" fill="#ffffff">${escapeXml(label)}</text></g>`);
    }
  } else {
    const ordinal = options.ordinal ?? 0;
    const outdoor = plan.levels.find(l => !l.building_id);
    if (outdoor) {
      for (const c of clusterPlacedItems(items.filter(i => i.level_id === outdoor.id), 0.5)) {
        const color = pinColor(c.items[0]);
        const label = c.items.length > 1 ? String(c.items.length) : c.items[0].label.slice(0, 1).toUpperCase();
        pinParts.push(`<g><circle cx="${c.x_m.toFixed(3)}" cy="${c.y_m.toFixed(3)}" r="0.34" fill="${color}" stroke="#ffffff" stroke-width="0.07" filter="url(#exp-pin-shadow)" /><text x="${c.x_m.toFixed(3)}" y="${c.y_m.toFixed(3)}" text-anchor="middle" dominant-baseline="middle" font-size="0.28" font-weight="700" fill="#ffffff">${escapeXml(label)}</text></g>`);
      }
    }
    for (const bld of plan.buildings) {
      const lvl = plan.levels.find(l => l.building_id === bld.id && l.ordinal === ordinal);
      if (!lvl) continue;
      for (const c of clusterPlacedItems(items.filter(i => i.level_id === lvl.id), 0.45)) {
        const [wx, wy] = localToSite([c.x_m, c.y_m], bld);
        const color = pinColor(c.items[0]);
        const label = c.items.length > 1 ? String(c.items.length) : c.items[0].label.slice(0, 1).toUpperCase();
        pinParts.push(`<g><circle cx="${wx.toFixed(3)}" cy="${wy.toFixed(3)}" r="0.34" fill="${color}" stroke="#ffffff" stroke-width="0.07" filter="url(#exp-pin-shadow)" /><text x="${wx.toFixed(3)}" y="${wy.toFixed(3)}" text-anchor="middle" dominant-baseline="middle" font-size="0.28" font-weight="700" fill="#ffffff">${escapeXml(label)}</text></g>`);
      }
    }
  }

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vbX.toFixed(2)} ${vbY.toFixed(2)} ${vbW.toFixed(2)} ${vbH.toFixed(2)}" font-family="Inter, system-ui, sans-serif">
  <defs>${renderArchitecturalDefs('exp')}</defs>
  <rect x="${vbX.toFixed(2)}" y="${vbY.toFixed(2)}" width="${vbW.toFixed(2)}" height="${vbH.toFixed(2)}" fill="#f9f9f5" />
  <rect x="${vbX.toFixed(2)}" y="${vbY.toFixed(2)}" width="${vbW.toFixed(2)}" height="${vbH.toFixed(2)}" fill="url(#exp-grid-lg)" />
  ${baseSvg}
  ${pinParts.join('\n  ')}
</svg>
`;
}
