/**
 * Domain-agnostic, composable overlay primitives and SVG layer renderers for siteplan.v1.
 * Zero framework dependencies — shared by cq_siteplan, cq_homenet (Svelte 5),
 * chains-automation (SolidJS 2, strict CSP-safe), and cq_storage (Svelte 5).
 */
import type { Building, Level, Point2D, SitePlan, Zone } from './schema.ts';
import { effectiveLevelFootprint, floorLabel } from './schema.ts';
import { buildingBounds, localToSite, pointInPolygon, polygonCentroid } from './geometry.ts';

export type OverlayIcon =
  | 'person'
  | 'motion'
  | 'temp'
  | 'humidity'
  | 'wifi'
  | 'box'
  | 'light'
  | 'camera'
  | 'lock'
  | 'alert';

export type HeatmapPalette = 'temperature' | 'humidity' | 'signal' | 'density';

export type OverlayPointRef = {
  level_id: string;
  x_m: number;
  y_m: number;
  label?: string;
};

export type ZoneTintOverlay = {
  kind: 'zone_tint';
  id?: string;
  zone_id: string;
  fill: string;
  opacity?: number;
  stroke?: string;
};

export type HeatmapSample = {
  level_id: string;
  x_m: number;
  y_m: number;
  value: number;
  /** Influence radius in meters (default 5.5m) */
  radius_m?: number;
};

export type HeatmapOverlay = {
  kind: 'heatmap';
  id: string;
  samples: HeatmapSample[];
  palette?: HeatmapPalette;
  min?: number;
  max?: number;
  opacity?: number;
  /** Interpolation grid cell size in meters (default 0.5m) */
  cell_m?: number;
  /** Clip heatmap smoothly to building/level footprint (default true) */
  clipToFootprint?: boolean;
};

export type RadiusOverlay = {
  kind: 'radius';
  id: string;
  level_id: string;
  x_m: number;
  y_m: number;
  radius_m: number;
  /** Concentric ring fractions from inner to outer, e.g. [0.45, 0.78, 1.0] */
  rings?: number[];
  color: string;
  opacity?: number;
  dashed?: boolean;
  /** Optional directional field-of-view cone angle in degrees (< 360) */
  fov_deg?: number;
  /** Cone center heading in degrees (0 = east/+X, 90 = south/+Y) */
  heading_deg?: number;
  label?: string;
  /** Clip radius/glow to building/level footprint (default false for RF, true for light glow) */
  clipToFootprint?: boolean;
};

export type LinkOverlay = {
  kind: 'link';
  id: string;
  from: OverlayPointRef;
  to: OverlayPointRef;
  color?: string;
  width?: number;
  dashed?: boolean;
  /** Perpendicular quadratic curve offset in meters (0 = straight) */
  curve?: number;
  label?: string;
  /** Render a short arrow badge if only one endpoint is on the currently viewed floor */
  showCrossLevelStub?: boolean;
};

export type ZoneBadgeOverlay = {
  kind: 'zone_badge';
  id: string;
  zone_id: string;
  icon: OverlayIcon;
  label?: string;
  color?: string;
  bg?: string;
  pulse?: boolean;
};

export type PointEffectOverlay = {
  kind: 'point_effect';
  id: string;
  level_id: string;
  x_m: number;
  y_m: number;
  effect: 'pulse_ring' | 'glow' | 'icon';
  icon?: OverlayIcon;
  color: string;
  radius_m?: number;
  label?: string;
};

export type SitePlanOverlay =
  | ZoneTintOverlay
  | HeatmapOverlay
  | RadiusOverlay
  | LinkOverlay
  | ZoneBadgeOverlay
  | PointEffectOverlay;

export type PaletteStop = { t: number; rgb: [number, number, number]; hex: string };

const PALETTES: Record<HeatmapPalette, PaletteStop[]> = {
  temperature: [
    { t: 0.0, rgb: [37, 99, 235], hex: '#2563eb' },
    { t: 0.28, rgb: [6, 182, 212], hex: '#06b6d4' },
    { t: 0.52, rgb: [34, 197, 94], hex: '#22c55e' },
    { t: 0.78, rgb: [245, 158, 11], hex: '#f59e0b' },
    { t: 1.0, rgb: [239, 68, 68], hex: '#ef4444' },
  ],
  humidity: [
    { t: 0.0, rgb: [245, 158, 11], hex: '#f59e0b' },
    { t: 0.45, rgb: [20, 184, 166], hex: '#14b8a6' },
    { t: 1.0, rgb: [59, 130, 246], hex: '#3b82f6' },
  ],
  signal: [
    { t: 0.0, rgb: [239, 68, 68], hex: '#ef4444' },
    { t: 0.5, rgb: [245, 158, 11], hex: '#f59e0b' },
    { t: 1.0, rgb: [16, 185, 129], hex: '#10b981' },
  ],
  density: [
    { t: 0.0, rgb: [204, 251, 241], hex: '#ccfbf1' },
    { t: 0.55, rgb: [20, 184, 166], hex: '#14b8a6' },
    { t: 1.0, rgb: [15, 118, 110], hex: '#0f766e' },
  ],
};

function escapeXml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

export function samplePaletteHex(palette: HeatmapPalette, tRaw: number): string {
  const stops = PALETTES[palette] ?? PALETTES.temperature;
  const t = Math.max(0, Math.min(1, tRaw));
  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    if (t >= a.t && t <= b.t) {
      const f = b.t === a.t ? 0 : (t - a.t) / (b.t - a.t);
      const r = Math.round(a.rgb[0] + (b.rgb[0] - a.rgb[0]) * f);
      const g = Math.round(a.rgb[1] + (b.rgb[1] - a.rgb[1]) * f);
      const bl = Math.round(a.rgb[2] + (b.rgb[2] - a.rgb[2]) * f);
      return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${bl.toString(16).padStart(2, '0')}`;
    }
  }
  return stops[stops.length - 1].hex;
}

export function getHeatmapLegend(
  palette: HeatmapPalette = 'temperature',
  min = 16,
  max = 26,
  unit = '°C',
): { stops: Array<{ pct: number; hex: string }>; ticks: string[] } {
  const raw = PALETTES[palette] ?? PALETTES.temperature;
  const mid = (min + max) / 2;
  const fmt = (v: number) => `${Number.isInteger(v) ? v : v.toFixed(1)}${unit}`;
  return {
    stops: raw.map(s => ({ pct: Math.round(s.t * 100), hex: s.hex })),
    ticks: [fmt(min), fmt(mid), fmt(max)],
  };
}

/**
 * Renders a crisp 24x24-viewBox icon scaled and centered at (cx, cy) in SVG metric units.
 * Pure SVG attributes only (strict CSP-safe, zero inline style="").
 */
export function renderOverlayIconSvg(icon: OverlayIcon, cx: number, cy: number, size: number, color: string): string {
  const s = size / 24;
  const tx = cx - size / 2;
  const ty = cy - size / 2;
  const c = escapeXml(color);
  let body = '';
  switch (icon) {
    case 'person':
      body = `<circle cx="12" cy="6.2" r="3.2" fill="${c}" /><path d="M5.5 20.5c0-3.8 2.9-6.5 6.5-6.5s6.5 2.7 6.5 6.5" fill="${c}" />`;
      break;
    case 'motion':
      body = `<circle cx="13.5" cy="5.5" r="2.4" fill="${c}" /><path d="M9.5 11.2l3.2-1.8 2.8 2.2 2.5-.9M12.5 11l-1.5 4.2 3.2 2.4-1.1 3.4M9.4 16.5L6.5 19" fill="none" stroke="${c}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" />`;
      break;
    case 'temp':
      body = `<path d="M14 14.76V5a2 2 0 0 0-4 0v9.76a4 4 0 1 0 4 0z" fill="none" stroke="${c}" stroke-width="2.1" /><circle cx="12" cy="17.5" r="1.8" fill="${c}" />`;
      break;
    case 'humidity':
      body = `<path d="M12 3.2C8.4 8.2 6 11.2 6 14.4a6 6 0 0 0 12 0c0-3.2-2.4-6.2-6-11.2z" fill="${c}" />`;
      break;
    case 'wifi':
      body = `<path d="M3.5 9.5a12.5 12.5 0 0 1 17 0M6.8 13a8 8 0 0 1 10.4 0M10.1 16.4a3.5 3.5 0 0 1 3.8 0" fill="none" stroke="${c}" stroke-width="2.2" stroke-linecap="round" /><circle cx="12" cy="19.5" r="1.5" fill="${c}" />`;
      break;
    case 'box':
      body = `<path d="M3.5 7.5L12 3.5l8.5 4v9L12 20.5l-8.5-4z" fill="none" stroke="${c}" stroke-width="2" stroke-linejoin="round" /><path d="M3.5 7.5L12 11.5l8.5-4M12 11.5v9" fill="none" stroke="${c}" stroke-width="1.9" stroke-linejoin="round" />`;
      break;
    case 'light':
      body = `<path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-3.8 10.6c.7.6 1.3 1.5 1.3 2.4h5c0-.9.6-1.8 1.3-2.4A6 6 0 0 0 12 3z" fill="none" stroke="${c}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />`;
      break;
    case 'camera':
      body = `<rect x="3.5" y="7" width="13" height="10" rx="2" fill="none" stroke="${c}" stroke-width="2" /><path d="M16.5 10.2l4-2.2v8l-4-2.2z" fill="${c}" />`;
      break;
    case 'lock':
      body = `<rect x="5" y="11" width="14" height="9.5" rx="2" fill="none" stroke="${c}" stroke-width="2" /><path d="M8.5 11V7.8a3.5 3.5 0 0 1 7 0V11" fill="none" stroke="${c}" stroke-width="2" />`;
      break;
    case 'alert':
      body = `<path d="M12 3.5L21 19.5H3z" fill="none" stroke="${c}" stroke-width="2" stroke-linejoin="round" /><line x1="12" y1="9.5" x2="12" y2="14" stroke="${c}" stroke-width="2.1" stroke-linecap="round" /><circle cx="12" cy="17" r="1.2" fill="${c}" />`;
      break;
  }
  return `<g transform="translate(${tx.toFixed(3)} ${ty.toFixed(3)}) scale(${s.toFixed(4)})" pointer-events="none">${body}</g>`;
}

/**
 * Projects a point in a level's coordinate space into the active SVG view space.
 * Returns null if the level is not visible in the current scope/ordinal.
 */
export function projectOverlayPoint(
  plan: SitePlan,
  pt: { level_id: string; x_m: number; y_m: number },
  scope: string,
  ordinal: number,
  activeLevelId?: string | null,
): Point2D | null {
  const lvl = plan.levels.find(l => l.id === pt.level_id);
  if (!lvl) return null;
  if (scope === 'overview') {
    if (!lvl.building_id) return [pt.x_m, pt.y_m];
    if (lvl.ordinal !== ordinal) return null;
    const bld = plan.buildings.find(b => b.id === lvl.building_id);
    if (!bld) return null;
    return localToSite([pt.x_m, pt.y_m], bld);
  }
  const targetId = activeLevelId
    ?? plan.levels.find(l => l.building_id === scope && l.ordinal === ordinal)?.id
    ?? plan.levels.find(l => l.building_id === scope)?.id
    ?? null;
  if (!targetId || lvl.id !== targetId) return null;
  return [pt.x_m, pt.y_m];
}

/**
 * Computes a smooth IDW spatial heatmap field for a single level in local coordinates.
 * Rendered inside a Gaussian-blurred group clipped to the level's footprint so walls stay crisp.
 */
export function renderLevelHeatmapSvg(
  plan: SitePlan,
  lvl: Level,
  overlay: HeatmapOverlay,
  defsPrefix: string,
  clipPathId?: string | null,
): string {
  const samples = overlay.samples.filter(s => s.level_id === lvl.id && Number.isFinite(s.value));
  if (!samples.length) return '';

  const palette = overlay.palette ?? 'temperature';
  const minVal = overlay.min ?? Math.min(...samples.map(s => s.value));
  const maxVal = overlay.max ?? Math.max(...samples.map(s => s.value));
  const span = Math.max(0.001, maxVal - minVal);
  const opacity = overlay.opacity ?? 0.56;

  let bounds = { minX: 0, minY: 0, maxX: plan.site.width_m, maxY: plan.site.height_m };
  let footprint: Point2D[] | null = null;
  if (lvl.building_id) {
    const bld = plan.buildings.find(b => b.id === lvl.building_id);
    if (bld) {
      footprint = effectiveLevelFootprint(lvl, bld) ?? bld.footprint;
      const xs = footprint.map(p => p[0]);
      const ys = footprint.map(p => p[1]);
      bounds = {
        minX: Math.min(...xs),
        minY: Math.min(...ys),
        maxX: Math.max(...xs),
        maxY: Math.max(...ys),
      };
    }
  } else {
    // Outdoor level: restrict grid around sample bounding box to avoid excessive cells
    const pad = Math.max(...samples.map(s => s.radius_m ?? 6));
    bounds = {
      minX: Math.max(0, Math.min(...samples.map(s => s.x_m)) - pad),
      minY: Math.max(0, Math.min(...samples.map(s => s.y_m)) - pad),
      maxX: Math.min(plan.site.width_m, Math.max(...samples.map(s => s.x_m)) + pad),
      maxY: Math.min(plan.site.height_m, Math.max(...samples.map(s => s.y_m)) + pad),
    };
  }

  const width = Math.max(0.5, bounds.maxX - bounds.minX);
  const height = Math.max(0.5, bounds.maxY - bounds.minY);
  // Adaptive cell size keeps SVG DOM light (<~1000 cells) while smooth under feGaussianBlur
  const baseCell = overlay.cell_m ?? 0.55;
  const cell = Math.max(baseCell, Math.sqrt((width * height) / 900));
  const cols = Math.max(1, Math.ceil(width / cell));
  const rows = Math.max(1, Math.ceil(height / cell));

  const rects: string[] = [];
  for (let r = 0; r < rows; r++) {
    const cy = bounds.minY + (r + 0.5) * cell;
    for (let c = 0; c < cols; c++) {
      const cx = bounds.minX + (c + 0.5) * cell;
      if (footprint && overlay.clipToFootprint !== false && !pointInPolygon([cx, cy], footprint)) {
        // Check a slight outward margin (0.5 * cell) so blurred edge reaches full wall line cleanly
        const nearInside = pointInPolygon([cx - cell * 0.45, cy], footprint)
          || pointInPolygon([cx + cell * 0.45, cy], footprint)
          || pointInPolygon([cx, cy - cell * 0.45], footprint)
          || pointInPolygon([cx, cy + cell * 0.45], footprint);
        if (!nearInside) continue;
      }

      let wSum = 0;
      let vSum = 0;
      let maxInfluence = 0;
      for (const s of samples) {
        const dx = cx - s.x_m;
        const dy = cy - s.y_m;
        const d2 = dx * dx + dy * dy;
        const rad = s.radius_m ?? 5.5;
        const d = Math.sqrt(d2);
        // Smooth inverse-distance weight with gentle falloff beyond radius_m
        const w = 1 / (d2 + 0.35);
        wSum += w;
        vSum += w * s.value;
        const inf = d >= rad * 1.45 ? 0 : Math.max(0, 1 - Math.pow(d / (rad * 1.45), 2));
        if (inf > maxInfluence) maxInfluence = inf;
      }
      if (wSum <= 0 || maxInfluence <= 0.04) continue;
      const val = vSum / wSum;
      const t = (val - minVal) / span;
      const hex = samplePaletteHex(palette, t);
      const cellOpacity = Math.min(1, 0.32 + maxInfluence * 0.68);
      rects.push(
        `<rect x="${(bounds.minX + c * cell).toFixed(2)}" y="${(bounds.minY + r * cell).toFixed(2)}" width="${(cell + 0.03).toFixed(2)}" height="${(cell + 0.03).toFixed(2)}" fill="${hex}" fill-opacity="${cellOpacity.toFixed(2)}" />`,
      );
    }
  }

  if (!rects.length) return '';
  const clipAttr = (clipPathId && overlay.clipToFootprint !== false) ? ` clip-path="url(#${escapeXml(clipPathId)})"` : '';
  return `<g class="sp-overlay-heatmap" data-overlay-id="${escapeXml(overlay.id)}"${clipAttr} opacity="${opacity.toFixed(2)}" pointer-events="none"><g filter="url(#${escapeXml(defsPrefix)}-heat-blur)">${rects.join('')}</g></g>`;
}

/**
 * Renders concentric coverage rings, soft glows, or directional FOV cones for a single level.
 */
export function renderLevelRadiusSvg(
  lvl: Level,
  overlay: RadiusOverlay,
  clipPathId?: string | null,
): string {
  if (overlay.level_id !== lvl.id || !(overlay.radius_m > 0)) return '';
  const color = escapeXml(overlay.color);
  const baseOpacity = overlay.opacity ?? 0.2;
  const cx = overlay.x_m;
  const cy = overlay.y_m;
  const clipAttr = (clipPathId && overlay.clipToFootprint) ? ` clip-path="url(#${escapeXml(clipPathId)})"` : '';
  const dashAttr = overlay.dashed ? ' stroke-dasharray="0.22 0.14"' : '';
  const parts: string[] = [];

  if (overlay.fov_deg && overlay.fov_deg > 0 && overlay.fov_deg < 360) {
    const headingRad = ((overlay.heading_deg ?? 0) * Math.PI) / 180;
    const halfRad = ((overlay.fov_deg / 2) * Math.PI) / 180;
    const r = overlay.radius_m;
    const x1 = cx + Math.cos(headingRad - halfRad) * r;
    const y1 = cy + Math.sin(headingRad - halfRad) * r;
    const x2 = cx + Math.cos(headingRad + halfRad) * r;
    const y2 = cy + Math.sin(headingRad + halfRad) * r;
    const largeArc = overlay.fov_deg > 180 ? 1 : 0;
    const d = `M ${cx.toFixed(3)} ${cy.toFixed(3)} L ${x1.toFixed(3)} ${y1.toFixed(3)} A ${r.toFixed(3)} ${r.toFixed(3)} 0 ${largeArc} 1 ${x2.toFixed(3)} ${y2.toFixed(3)} Z`;
    parts.push(`<path d="${d}" fill="${color}" fill-opacity="${baseOpacity.toFixed(2)}" stroke="${color}" stroke-opacity="${Math.min(0.65, baseOpacity * 2.2).toFixed(2)}" stroke-width="0.05"${dashAttr} />`);
  } else {
    const rings = (overlay.rings && overlay.rings.length ? overlay.rings : [0.45, 0.78, 1.0])
      .filter(f => f > 0)
      .sort((a, b) => b - a);
    for (let i = 0; i < rings.length; i++) {
      const frac = rings[i];
      const r = overlay.radius_m * frac;
      // Inner rings get slightly richer fill opacity while outer ring is lighter
      const ringFillOp = baseOpacity * (0.55 + (i / Math.max(1, rings.length)) * 0.7);
      const ringStrokeOp = Math.min(0.55, baseOpacity * 1.9);
      parts.push(
        `<circle cx="${cx.toFixed(3)}" cy="${cy.toFixed(3)}" r="${r.toFixed(3)}" fill="${color}" fill-opacity="${ringFillOp.toFixed(3)}" stroke="${color}" stroke-opacity="${ringStrokeOp.toFixed(3)}" stroke-width="0.045"${dashAttr} />`,
      );
    }
  }

  if (overlay.label) {
    parts.push(
      `<text x="${cx.toFixed(3)}" y="${(cy - overlay.radius_m - 0.14).toFixed(3)}" text-anchor="middle" font-size="0.21" font-weight="600" fill="${color}" opacity="0.85">${escapeXml(overlay.label)}</text>`,
    );
  }
  return `<g class="sp-overlay-radius" data-overlay-id="${escapeXml(overlay.id)}"${clipAttr} pointer-events="none">${parts.join('')}</g>`;
}

/**
 * Renders room/zone icon badges (e.g. pulsing person icon on motion, box counts) in local level space.
 */
export function renderLevelZoneBadgesSvg(
  plan: SitePlan,
  lvl: Level,
  overlays: ZoneBadgeOverlay[],
  isOverview: boolean,
): string {
  const zoneById = new Map<string, Zone>(plan.zones.filter(z => z.level_id === lvl.id).map(z => [z.id, z]));
  if (!zoneById.size) return '';
  const parts: string[] = [];

  // Group multiple badges targeting the same zone so they sit side by side cleanly
  const byZone = new Map<string, ZoneBadgeOverlay[]>();
  for (const ov of overlays) {
    if (!zoneById.has(ov.zone_id)) continue;
    const arr = byZone.get(ov.zone_id) ?? [];
    arr.push(ov);
    byZone.set(ov.zone_id, arr);
  }

  const r = isOverview ? 0.42 : 0.34;
  const fs = isOverview ? 0.25 : 0.21;

  for (const [zoneId, list] of byZone) {
    const zone = zoneById.get(zoneId)!;
    const [cx, cy] = polygonCentroid(zone.polygon);
    // Position cleanly above the room name & area label so badge + pill never cover room text
    const hasLabel = list.some(o => Boolean(o.label));
    const lift = hasLabel ? (isOverview ? 0.98 : 0.95) : (isOverview ? 0.72 : 0.68);
    const baseY = cy - lift;
    const spacing = r * 2.5;
    const startX = cx - ((list.length - 1) * spacing) / 2;

    list.forEach((ov, idx) => {
      const bx = startX + idx * spacing;
      const color = ov.color ?? '#0f766e';
      const bg = ov.bg ?? '#ffffff';
      const pulseRing = ov.pulse
        ? `<circle class="sp-pulse" cx="${bx.toFixed(3)}" cy="${baseY.toFixed(3)}" r="${(r * 1.45).toFixed(3)}" fill="${escapeXml(color)}" fill-opacity="0.22" stroke="${escapeXml(color)}" stroke-width="0.05" stroke-opacity="0.65" />`
        : '';
      const badgeCircle = `<circle cx="${bx.toFixed(3)}" cy="${baseY.toFixed(3)}" r="${r.toFixed(3)}" fill="${escapeXml(bg)}" stroke="${escapeXml(color)}" stroke-width="0.065" />`;
      const iconSvg = renderOverlayIconSvg(ov.icon, bx, baseY, r * 1.25, color);
      let labelSvg = '';
      if (ov.label) {
        const pw = Math.max(0.95, ov.label.length * fs * 0.58 + 0.34);
        const ph = fs * 1.5;
        const py = baseY + r + 0.08;
        labelSvg = `<rect x="${(bx - pw / 2).toFixed(3)}" y="${py.toFixed(3)}" width="${pw.toFixed(3)}" height="${ph.toFixed(3)}" rx="${(ph / 2).toFixed(3)}" fill="${escapeXml(bg)}" fill-opacity="0.95" stroke="${escapeXml(color)}" stroke-width="0.038" /><text x="${bx.toFixed(3)}" y="${(py + ph * 0.68).toFixed(3)}" text-anchor="middle" font-size="${fs.toFixed(2)}" font-weight="700" fill="${escapeXml(color)}">${escapeXml(ov.label)}</text>`;
      }
      parts.push(`<g class="sp-overlay-zone-badge" data-overlay-id="${escapeXml(ov.id)}" pointer-events="none">${pulseRing}${badgeCircle}${iconSvg}${labelSvg}</g>`);
    });
  }

  return parts.join('\n');
}

/**
 * Renders point-anchored visual effects (pulsing motion ripple, glow, or glyph) in local level space.
 */
export function renderLevelPointEffectsSvg(
  lvl: Level,
  overlays: PointEffectOverlay[],
  isOverview: boolean,
): string {
  const matching = overlays.filter(o => o.level_id === lvl.id);
  if (!matching.length) return '';
  const parts: string[] = [];

  for (const ov of matching) {
    const color = escapeXml(ov.color);
    const r = ov.radius_m ?? (isOverview ? 0.62 : 0.48);
    if (ov.effect === 'pulse_ring') {
      parts.push(
        `<g class="sp-overlay-point-effect" data-overlay-id="${escapeXml(ov.id)}" pointer-events="none"><circle class="sp-pulse" cx="${ov.x_m.toFixed(3)}" cy="${ov.y_m.toFixed(3)}" r="${r.toFixed(3)}" fill="${color}" fill-opacity="0.16" stroke="${color}" stroke-width="0.06" stroke-opacity="0.78" /><circle cx="${ov.x_m.toFixed(3)}" cy="${ov.y_m.toFixed(3)}" r="${(r * 0.62).toFixed(3)}" fill="none" stroke="${color}" stroke-width="0.045" stroke-opacity="0.55" stroke-dasharray="0.12 0.08" /></g>`,
      );
    } else if (ov.effect === 'glow') {
      parts.push(
        `<g class="sp-overlay-point-effect" data-overlay-id="${escapeXml(ov.id)}" pointer-events="none"><circle cx="${ov.x_m.toFixed(3)}" cy="${ov.y_m.toFixed(3)}" r="${r.toFixed(3)}" fill="${color}" fill-opacity="0.24" /><circle cx="${ov.x_m.toFixed(3)}" cy="${ov.y_m.toFixed(3)}" r="${(r * 0.55).toFixed(3)}" fill="${color}" fill-opacity="0.28" /></g>`,
      );
    } else if (ov.effect === 'icon' && ov.icon) {
      const iconSvg = renderOverlayIconSvg(ov.icon, ov.x_m, ov.y_m, r * 1.1, ov.color);
      parts.push(
        `<g class="sp-overlay-point-effect" data-overlay-id="${escapeXml(ov.id)}" pointer-events="none"><circle cx="${ov.x_m.toFixed(3)}" cy="${ov.y_m.toFixed(3)}" r="${(r * 0.72).toFixed(3)}" fill="#ffffff" stroke="${color}" stroke-width="0.055" />${iconSvg}</g>`,
      );
    }
  }
  return parts.join('\n');
}

function crossLevelDirectionTag(plan: SitePlan, localLevelId: string, remoteLevelId: string): string {
  const localLvl = plan.levels.find(l => l.id === localLevelId);
  const remoteLvl = plan.levels.find(l => l.id === remoteLevelId);
  if (!remoteLvl) return '↕';
  if (localLvl && localLvl.building_id && localLvl.building_id === remoteLvl.building_id) {
    const arrow = remoteLvl.ordinal > localLvl.ordinal ? '↑' : '↓';
    return `${arrow} ${floorLabel(remoteLvl.ordinal)}`;
  }
  const bld = remoteLvl.building_id ? plan.buildings.find(b => b.id === remoteLvl.building_id) : null;
  return `↗ ${bld ? bld.name : remoteLvl.name}`;
}

/**
 * Renders vector link overlays (cables, uplinks, automation connections) in the active view space.
 * Automatically projects building-local endpoints in overview mode and renders cross-floor stubs.
 */
export function renderLinksOverlaySvg(
  plan: SitePlan,
  links: LinkOverlay[],
  scope: string,
  ordinal: number,
  activeLevelId?: string | null,
): string {
  if (!links.length) return '';
  const isOverview = scope === 'overview';
  const parts: string[] = [];

  for (const ln of links) {
    const pA = projectOverlayPoint(plan, ln.from, scope, ordinal, activeLevelId);
    const pB = projectOverlayPoint(plan, ln.to, scope, ordinal, activeLevelId);
    const color = escapeXml(ln.color ?? '#20635c');
    const sw = (ln.width ?? (isOverview ? 0.085 : 0.065)).toFixed(3);
    const dash = ln.dashed ? ` stroke-dasharray="${isOverview ? '0.26 0.16' : '0.18 0.11'}"` : '';

    if (pA && pB) {
      const dx = pB[0] - pA[0];
      const dy = pB[1] - pA[1];
      const len = Math.hypot(dx, dy);
      if (len < 0.01) continue;
      const curve = ln.curve ?? 0;
      const mx = (pA[0] + pB[0]) / 2;
      const my = (pA[1] + pB[1]) / 2;
      let pathD: string;
      let labelX = mx;
      let labelY = my;
      if (Math.abs(curve) > 1e-4) {
        const nx = -dy / len;
        const ny = dx / len;
        const cx = mx + nx * curve;
        const cy = my + ny * curve;
        pathD = `M ${pA[0].toFixed(3)} ${pA[1].toFixed(3)} Q ${cx.toFixed(3)} ${cy.toFixed(3)} ${pB[0].toFixed(3)} ${pB[1].toFixed(3)}`;
        labelX = 0.25 * pA[0] + 0.5 * cx + 0.25 * pB[0];
        labelY = 0.25 * pA[1] + 0.5 * cy + 0.25 * pB[1];
      } else {
        pathD = `M ${pA[0].toFixed(3)} ${pA[1].toFixed(3)} L ${pB[0].toFixed(3)} ${pB[1].toFixed(3)}`;
      }
      let labelSvg = '';
      if (ln.label && len >= (isOverview ? 1.8 : 1.1)) {
        const fs = isOverview ? 0.24 : 0.19;
        const pw = Math.max(0.8, ln.label.length * fs * 0.56 + 0.28);
        const ph = fs * 1.45;
        labelSvg = `<rect x="${(labelX - pw / 2).toFixed(3)}" y="${(labelY - ph / 2).toFixed(3)}" width="${pw.toFixed(3)}" height="${ph.toFixed(3)}" rx="${(ph / 2).toFixed(3)}" fill="#ffffff" fill-opacity="0.92" stroke="${color}" stroke-width="0.032" /><text x="${labelX.toFixed(3)}" y="${(labelY + fs * 0.34).toFixed(3)}" text-anchor="middle" font-size="${fs.toFixed(2)}" font-weight="600" fill="${color}">${escapeXml(ln.label)}</text>`;
      }
      parts.push(
        `<g class="sp-overlay-link" data-overlay-id="${escapeXml(ln.id)}" pointer-events="none"><path d="${pathD}" fill="none" stroke="#ffffff" stroke-opacity="0.65" stroke-width="${(Number(sw) + 0.05).toFixed(3)}" stroke-linecap="round" /><path d="${pathD}" fill="none" stroke="${color}" stroke-opacity="0.82" stroke-width="${sw}" stroke-linecap="round"${dash} />${labelSvg}</g>`,
      );
    } else if ((pA || pB) && ln.showCrossLevelStub !== false) {
      const vis = (pA ?? pB)!;
      const visRef = pA ? ln.from : ln.to;
      const remoteRef = pA ? ln.to : ln.from;
      const tag = crossLevelDirectionTag(plan, visRef.level_id, remoteRef.level_id);
      const fs = isOverview ? 0.23 : 0.18;
      const text = remoteRef.label ? `${tag} · ${remoteRef.label.slice(0, 12)}` : tag;
      const pw = Math.max(1.0, text.length * fs * 0.56 + 0.3);
      const ph = fs * 1.48;
      const sx = vis[0] + (isOverview ? 0.72 : 0.56);
      const sy = vis[1] - (isOverview ? 0.52 : 0.42);
      parts.push(
        `<g class="sp-overlay-link-stub" data-overlay-id="${escapeXml(ln.id)}" pointer-events="none"><line x1="${vis[0].toFixed(3)}" y1="${vis[1].toFixed(3)}" x2="${sx.toFixed(3)}" y2="${sy.toFixed(3)}" stroke="${color}" stroke-width="${sw}" stroke-dasharray="0.12 0.08" stroke-opacity="0.78" /><rect x="${sx.toFixed(3)}" y="${(sy - ph / 2).toFixed(3)}" width="${pw.toFixed(3)}" height="${ph.toFixed(3)}" rx="${(ph / 2).toFixed(3)}" fill="#ffffff" fill-opacity="0.93" stroke="${color}" stroke-width="0.032" /><text x="${(sx + pw / 2).toFixed(3)}" y="${(sy + fs * 0.34).toFixed(3)}" text-anchor="middle" font-size="${fs.toFixed(2)}" font-weight="600" fill="${color}">${escapeXml(text)}</text></g>`,
      );
    }
  }
  return parts.join('\n');
}

/**
 * Helper to collect all zone_tint overrides into a lookup map keyed by zone_id.
 */
export function collectZoneTints(
  overlays?: SitePlanOverlay[],
  legacyZoneTints?: Record<string, string>,
): Record<string, { fill: string; opacity?: number; stroke?: string }> {
  const out: Record<string, { fill: string; opacity?: number; stroke?: string }> = {};
  if (legacyZoneTints) {
    for (const [zoneId, fill] of Object.entries(legacyZoneTints)) {
      out[zoneId] = { fill };
    }
  }
  if (overlays) {
    for (const ov of overlays) {
      if (ov.kind === 'zone_tint') {
        out[ov.zone_id] = { fill: ov.fill, opacity: ov.opacity, stroke: ov.stroke };
      }
    }
  }
  return out;
}
