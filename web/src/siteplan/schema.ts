/**
 * Framework-agnostic siteplan.v1 schema, validation, and starter templates.
 * Designed for direct reuse in both cq_homenet (Svelte 5) and chains-automation (SolidJS 2).
 */

export type Point2D = [number, number];

export type SiteBounds = {
  width_m: number;
  height_m: number;
  north_deg: number;
  grid_m: number;
};

export type Building = {
  id: string;
  name: string;
  origin_m: Point2D;
  rotation_deg: number;
  footprint: Point2D[];
};

export type Level = {
  id: string;
  building_id: string | null;
  name: string;
  ordinal: number;
  elevation_m: number;
  ceiling_height_m: number | null;
  path_prefix: string[];
  /** Optional custom floor-slab polygon in building-local meters (overrides building.footprint for smaller/larger floors). */
  footprint?: Point2D[] | null;
};

export type OpeningKind = 'door' | 'window' | 'passage';
export type DoorSwing = 'in-left' | 'in-right' | 'out-left' | 'out-right' | 'sliding' | 'none';

export type Opening = {
  id: string;
  kind: OpeningKind;
  offset_m: number;
  width_m: number;
  swing: DoorSwing;
};

export type WallKind = 'exterior' | 'interior' | 'fence' | 'retaining';

export type Wall = {
  id: string;
  level_id: string;
  a: Point2D;
  b: Point2D;
  thickness_m: number;
  kind: WallKind;
  openings: Opening[];
};

export type ZoneKind =
  | 'living' | 'bedroom' | 'kitchen' | 'bath' | 'utility' | 'office'
  | 'garage' | 'hallway' | 'storage' | 'furniture' | 'rack'
  | 'lawn' | 'garden' | 'patio' | 'driveway' | 'deck' | 'outdoor' | 'custom';

export type Zone = {
  id: string;
  level_id: string;
  parent_id: string | null;
  slug: string;
  name: string;
  kind: ZoneKind;
  color?: string | null;
  polygon: Point2D[];
};

export type FixtureKind =
  | 'stairs' | 'fireplace' | 'pillar'
  | 'sofa' | 'armchair' | 'tv' | 'table' | 'bed' | 'wardrobe'
  | 'counter' | 'stove' | 'sink' | 'fridge' | 'dishwasher' | 'washer'
  | 'toilet' | 'shower' | 'bathtub' | 'vanity'
  | 'desk' | 'shelf' | 'cabinet'
  | 'rack' | 'panel' | 'heater' | 'charger'
  | 'car' | 'tree' | 'grill' | 'pool';

export type Fixture = {
  id: string;
  level_id: string;
  kind: FixtureKind;
  label: string;
  x_m: number;
  y_m: number;
  width_m: number;
  height_m: number;
  rotation_deg: number;
  connects_level_id?: string | null;
};

export type SitePlan = {
  format: 'siteplan';
  version: 1;
  unit: 'm';
  name: string;
  site: SiteBounds;
  buildings: Building[];
  levels: Level[];
  walls: Wall[];
  zones: Zone[];
  fixtures: Fixture[];
};

export type MountKind = 'floor' | 'shelf' | 'rack' | 'wall' | 'ceiling' | 'desk' | 'outdoor';
export type HeightBand = 'low' | 'mid' | 'high';
export const HEIGHT_BANDS: readonly HeightBand[] = ['low', 'mid', 'high'] as const;

export function deriveHeightBand(zM: number | null | undefined, ceilingM?: number | null): HeightBand | null {
  if (zM === null || zM === undefined || !Number.isFinite(zM)) return null;
  const ceil = ceilingM && Number.isFinite(ceilingM) && ceilingM > 0.5 ? ceilingM : 2.4;
  const lowCut = Math.min(0.8, ceil * 0.33);
  const highCut = Math.min(1.8, ceil * 0.75);
  if (zM < lowCut) return 'low';
  if (zM > highCut) return 'high';
  return 'mid';
}

export type DevicePlacement = {
  record_id: string;
  level_id: string;
  x_m: number;
  y_m: number;
  z_m: number | null;
  mount: MountKind | null;
  attrs?: Record<string, string>;
  location_path: string;
  location_segments: string[];
  updated_at: string;
};

export type FloorPlanSnapshot = {
  plan: SitePlan | null;
  placements: DevicePlacement[];
  updated_at: string | null;
  updated_by: string | null;
  plan_id?: string | null;
  revision?: number | null;
  editor_url?: string | null;
  managed_externally?: boolean;
  stale?: boolean;
  sync_error?: string | null;
};

export type PlacedItem = {
  id: string;
  label: string;
  kind: string;
  role: string;
  status: 'up' | 'down' | 'unknown';
  ip?: string | null;
  level_id: string;
  x_m: number;
  y_m: number;
  z_m: number | null;
  mount: MountKind | null;
  attrs?: Record<string, string>;
  location_path: string;
  location_segments: string[];
};

export type ResolvedZonePath = {
  zoneId: string;
  levelId: string;
  segments: string[];
  dotted: string;
  depth: number;
  areaM2: number;
};

export type LocationTreeNode = {
  segment: string;
  dotted: string;
  segments: string[];
  zoneId?: string;
  levelId?: string;
  itemIds: string[];
  children: LocationTreeNode[];
};

export const ZONE_KINDS: ZoneKind[] = [
  'living', 'bedroom', 'kitchen', 'bath', 'utility', 'office',
  'garage', 'hallway', 'storage', 'furniture', 'rack',
  'lawn', 'garden', 'patio', 'driveway', 'deck', 'outdoor', 'custom',
];

export type FixtureGroupItem = {
  kind: FixtureKind;
  label: string;
  defaultW: number;
  defaultH: number;
};

export type FixtureGroup = {
  label: string;
  items: readonly FixtureGroupItem[];
};

export const FIXTURE_GROUPS: readonly FixtureGroup[] = [
  {
    label: 'Structure',
    items: [
      { kind: 'stairs', label: 'Stairs', defaultW: 1.1, defaultH: 2.8 },
      { kind: 'fireplace', label: 'Fireplace / Stove', defaultW: 0.8, defaultH: 0.6 },
      { kind: 'pillar', label: 'Column / Pillar', defaultW: 0.35, defaultH: 0.35 },
    ],
  },
  {
    label: 'Living & Bedroom',
    items: [
      { kind: 'sofa', label: 'Sofa / Couch', defaultW: 2.2, defaultH: 0.9 },
      { kind: 'armchair', label: 'Armchair / Chair', defaultW: 0.85, defaultH: 0.85 },
      { kind: 'tv', label: 'TV / Media Console', defaultW: 1.5, defaultH: 0.4 },
      { kind: 'table', label: 'Table', defaultW: 1.6, defaultH: 0.9 },
      { kind: 'bed', label: 'Bed', defaultW: 1.8, defaultH: 2.1 },
      { kind: 'wardrobe', label: 'Wardrobe / Closet', defaultW: 1.8, defaultH: 0.6 },
    ],
  },
  {
    label: 'Kitchen & Laundry',
    items: [
      { kind: 'counter', label: 'Kitchen Counter', defaultW: 2.2, defaultH: 0.6 },
      { kind: 'stove', label: 'Stove / Cooktop', defaultW: 0.6, defaultH: 0.6 },
      { kind: 'sink', label: 'Kitchen Sink', defaultW: 0.8, defaultH: 0.6 },
      { kind: 'fridge', label: 'Fridge / Freezer', defaultW: 0.65, defaultH: 0.65 },
      { kind: 'dishwasher', label: 'Dishwasher', defaultW: 0.6, defaultH: 0.6 },
      { kind: 'washer', label: 'Washer / Dryer', defaultW: 0.6, defaultH: 0.6 },
    ],
  },
  {
    label: 'Bathroom',
    items: [
      { kind: 'toilet', label: 'Toilet', defaultW: 0.4, defaultH: 0.68 },
      { kind: 'shower', label: 'Shower', defaultW: 0.9, defaultH: 0.9 },
      { kind: 'bathtub', label: 'Bathtub', defaultW: 1.7, defaultH: 0.75 },
      { kind: 'vanity', label: 'Bathroom Sink / Vanity', defaultW: 1.0, defaultH: 0.5 },
    ],
  },
  {
    label: 'Office & Storage',
    items: [
      { kind: 'desk', label: 'Desk', defaultW: 1.5, defaultH: 0.75 },
      { kind: 'shelf', label: 'Shelf / Bookcase', defaultW: 1.2, defaultH: 0.4 },
      { kind: 'cabinet', label: 'Cabinet / Storage', defaultW: 1.0, defaultH: 0.55 },
    ],
  },
  {
    label: 'Tech & Utilities',
    items: [
      { kind: 'rack', label: 'Network / Server Rack', defaultW: 0.8, defaultH: 0.9 },
      { kind: 'panel', label: 'Electrical Panel', defaultW: 0.6, defaultH: 0.3 },
      { kind: 'heater', label: 'Heat Pump / Heater', defaultW: 0.9, defaultH: 0.3 },
      { kind: 'charger', label: 'EV Charger', defaultW: 0.35, defaultH: 0.25 },
    ],
  },
  {
    label: 'Outdoor & Garage',
    items: [
      { kind: 'car', label: 'Car / Parking Bay', defaultW: 4.6, defaultH: 1.9 },
      { kind: 'tree', label: 'Tree / Bush', defaultW: 2.4, defaultH: 2.4 },
      { kind: 'grill', label: 'BBQ / Grill', defaultW: 1.2, defaultH: 0.6 },
      { kind: 'pool', label: 'Hot Tub / Pool', defaultW: 2.2, defaultH: 2.2 },
    ],
  },
] as const;

export const FIXTURE_KINDS: FixtureKind[] = FIXTURE_GROUPS.flatMap(g => g.items.map(i => i.kind));

export function getFixturePreset(kind: FixtureKind): FixtureGroupItem {
  for (const g of FIXTURE_GROUPS) {
    const found = g.items.find(i => i.kind === kind);
    if (found) return found;
  }
  return { kind, label: kind, defaultW: 1.0, defaultH: 0.6 };
}

export const MOUNT_KINDS: MountKind[] = [
  'floor', 'shelf', 'rack', 'wall', 'ceiling', 'desk', 'outdoor',
];

const CONTROL_RE = /[\u0000-\u001F\u007F-\u009F]/;

export function validateSegment(segment: string): string | null {
  if (!segment || segment.trim() !== segment) return 'Segment cannot be empty or have leading/trailing spaces';
  if (new TextEncoder().encode(segment).length > 128) return 'Segment exceeds 128 UTF-8 bytes';
  if (segment.includes('.')) return 'Segment cannot contain "." (reserved as level separator)';
  if (segment === '*' || segment === '**') return 'Segment cannot be a wildcard (* or **)';
  if (CONTROL_RE.test(segment)) return 'Segment cannot contain control characters';
  return null;
}

export function parseDottedLocation(raw: string): { segments: string[]; error: string | null } {
  const trimmed = raw.trim();
  if (!trimmed) return { segments: [], error: 'Location path is required' };
  const segments = trimmed.split('.');
  if (segments.length > 32) return { segments, error: 'At most 32 location segments are allowed' };
  for (const seg of segments) {
    const err = validateSegment(seg);
    if (err) return { segments, error: `${err}: "${seg}"` };
  }
  return { segments, error: null };
}

export const FLOOR_OPTIONS: ReadonlyArray<{ ordinal: number; label: string; shortLabel: string }> = [
  { ordinal: -2, label: 'Basement 2 (2 below ground)', shortLabel: 'Basement 2' },
  { ordinal: -1, label: 'Basement (below ground)', shortLabel: 'Basement' },
  { ordinal: 0, label: '1st floor (ground level)', shortLabel: '1st floor' },
  { ordinal: 1, label: '2nd floor (1st above ground)', shortLabel: '2nd floor' },
  { ordinal: 2, label: '3rd floor', shortLabel: '3rd floor' },
  { ordinal: 3, label: '4th floor', shortLabel: '4th floor' },
  { ordinal: 4, label: '5th floor', shortLabel: '5th floor' },
];

/**
 * Normal Norwegian floor naming:
 * ordinal 0 = 1st floor (ground level), 1 = 2nd floor, 2 = 3rd floor, -1 = Basement.
 */
export function floorLabel(ordinal: number): string {
  if (ordinal === -1) return 'Basement';
  if (ordinal < -1) return `Basement ${Math.abs(ordinal)}`;
  const n = ordinal + 1;
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th floor`;
  switch (n % 10) {
    case 1: return `${n}st floor`;
    case 2: return `${n}nd floor`;
    case 3: return `${n}rd floor`;
    default: return `${n}th floor`;
  }
}

export function floorSlugSuffix(ordinal: number): string {
  if (ordinal === -1) return 'basement';
  if (ordinal < -1) return `basement_${Math.abs(ordinal)}`;
  const n = ordinal + 1;
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  switch (n % 10) {
    case 1: return `${n}st`;
    case 2: return `${n}nd`;
    case 3: return `${n}rd`;
    default: return `${n}th`;
  }
}

export function slugifySegment(label: string): string {
  const cleaned = label.trim().replace(/\.+/g, '_').replace(/\s+/g, '_').replace(/[^A-Za-z0-9_-]+/g, '');
  return cleaned || 'zone';
}

export function polygonAreaM2Raw(points: Point2D[]): number {
  let area = 0;
  for (let i = 0; i < points.length; i++) {
    const [x1, y1] = points[i];
    const [x2, y2] = points[(i + 1) % points.length];
    area += x1 * y2 - x2 * y1;
  }
  return Math.abs(area) * 0.5;
}

export function resolveZonePaths(plan: SitePlan): Map<string, ResolvedZonePath> {
  const levelById = new Map(plan.levels.map(l => [l.id, l]));
  const zoneById = new Map(plan.zones.map(z => [z.id, z]));
  const out = new Map<string, ResolvedZonePath>();

  for (const zone of plan.zones) {
    const level = levelById.get(zone.level_id);
    if (!level) continue;
    const chain: string[] = [];
    const seen = new Set<string>();
    let cursor: Zone | undefined = zone;
    while (cursor && !seen.has(cursor.id)) {
      seen.add(cursor.id);
      chain.push(cursor.slug);
      cursor = cursor.parent_id ? zoneById.get(cursor.parent_id) : undefined;
    }
    chain.reverse();
    const segments = [...level.path_prefix, ...chain];
    out.set(zone.id, {
      zoneId: zone.id,
      levelId: zone.level_id,
      segments,
      dotted: segments.join('.'),
      depth: segments.length,
      areaM2: polygonAreaM2Raw(zone.polygon),
    });
  }
  return out;
}

export function effectiveLevelFootprint(level: Level | null | undefined, building: Building | null | undefined): Point2D[] | null {
  if (level?.footprint && level.footprint.length >= 3) return level.footprint;
  if (building?.footprint && building.footprint.length >= 3) return building.footprint;
  return null;
}

export function validateSitePlan(plan: SitePlan): string[] {
  const errors: string[] = [];
  if (plan.format !== 'siteplan' || plan.version !== 1 || plan.unit !== 'm') {
    errors.push('Plan must use format "siteplan", version 1, unit "m"');
  }
  if (!(plan.site.width_m > 0 && plan.site.height_m > 0)) {
    errors.push('Site width and height must be positive meters');
  }
  const bldIds = new Set<string>();
  for (const b of plan.buildings) {
    if (bldIds.has(b.id)) errors.push(`Duplicate building ID: ${b.id}`);
    bldIds.add(b.id);
    if (b.footprint.length < 3 || polygonAreaM2Raw(b.footprint) <= 1e-6) {
      errors.push(`Building "${b.name}" footprint must have non-zero area`);
    }
  }
  const lvlById = new Map<string, Level>();
  for (const lvl of plan.levels) {
    if (lvlById.has(lvl.id)) errors.push(`Duplicate level ID: ${lvl.id}`);
    lvlById.set(lvl.id, lvl);
    if (lvl.building_id && !bldIds.has(lvl.building_id)) {
      errors.push(`Level "${lvl.name}" references unknown building ${lvl.building_id}`);
    }
    if (lvl.footprint && (lvl.footprint.length < 3 || polygonAreaM2Raw(lvl.footprint) <= 1e-6)) {
      errors.push(`Level "${lvl.name}" custom footprint must have non-zero area`);
    }
    for (const seg of lvl.path_prefix) {
      const err = validateSegment(seg);
      if (err) errors.push(`Level "${lvl.name}" prefix: ${err}`);
    }
  }
  const zoneById = new Map(plan.zones.map(z => [z.id, z]));
  const seenPaths = new Map<string, string>();
  for (const zone of plan.zones) {
    if (!lvlById.has(zone.level_id)) errors.push(`Zone "${zone.name}" references unknown level ${zone.level_id}`);
    const segErr = validateSegment(zone.slug);
    if (segErr) errors.push(`Zone "${zone.name}" slug "${zone.slug}": ${segErr}`);
    if (zone.polygon.length < 3 || polygonAreaM2Raw(zone.polygon) <= 1e-6) {
      errors.push(`Zone "${zone.name}" must have non-zero area`);
    }
    // Cycle check
    const seen = new Set<string>();
    let cur: Zone | undefined = zone;
    while (cur) {
      if (seen.has(cur.id)) { errors.push(`Cyclic parent chain on zone "${zone.name}"`); break; }
      seen.add(cur.id);
      if (cur.parent_id) {
        const parent = zoneById.get(cur.parent_id);
        if (!parent) { errors.push(`Zone "${cur.name}" references unknown parent ${cur.parent_id}`); break; }
        if (parent.level_id !== cur.level_id) { errors.push(`Zone "${cur.name}" parent must be on same level`); break; }
        cur = parent;
      } else {
        cur = undefined;
      }
    }
  }
  for (const [, resolved] of resolveZonePaths(plan)) {
    const prev = seenPaths.get(resolved.dotted);
    if (prev) {
      errors.push(`Duplicate location path "${resolved.dotted}" — each element must be unique in its level`);
    } else {
      seenPaths.set(resolved.dotted, resolved.zoneId);
    }
  }
  for (const wall of plan.walls) {
    if (!lvlById.has(wall.level_id)) errors.push(`Wall ${wall.id} references unknown level ${wall.level_id}`);
    const len = Math.hypot(wall.b[0] - wall.a[0], wall.b[1] - wall.a[1]);
    if (len <= 1e-4) errors.push(`Wall ${wall.id} has zero length`);
    for (const op of wall.openings) {
      if (op.offset_m < 0 || op.width_m <= 0 || op.offset_m + op.width_m > len + 1e-3) {
        errors.push(`Opening ${op.id} does not fit on wall ${wall.id}`);
      }
    }
  }
  return errors;
}

export function buildLocationTree(plan: SitePlan, items: PlacedItem[]): LocationTreeNode[] {
  type BuilderNode = {
    segment: string;
    dotted: string;
    segments: string[];
    zoneId?: string;
    levelId?: string;
    itemIds: string[];
    children: Map<string, BuilderNode>;
  };
  const rootMap = new Map<string, BuilderNode>();
  const touch = (segments: string[]): BuilderNode | null => {
    let curMap = rootMap;
    let cur: BuilderNode | null = null;
    const acc: string[] = [];
    for (const seg of segments) {
      acc.push(seg);
      let next = curMap.get(seg);
      if (!next) {
        next = { segment: seg, dotted: acc.join('.'), segments: [...acc], itemIds: [], children: new Map() };
        curMap.set(seg, next);
      }
      cur = next;
      curMap = next.children;
    }
    return cur;
  };

  for (const lvl of plan.levels) {
    if (lvl.path_prefix.length) {
      const node = touch(lvl.path_prefix);
      if (node && !node.levelId) node.levelId = lvl.id;
    }
  }
  for (const resolved of resolveZonePaths(plan).values()) {
    const node = touch(resolved.segments);
    if (node) {
      node.zoneId = resolved.zoneId;
      node.levelId = resolved.levelId;
    }
  }
  for (const item of items) {
    const node = touch(item.location_segments);
    if (node) {
      node.itemIds.push(item.id);
      if (!node.levelId) node.levelId = item.level_id;
    }
  }

  const freeze = (map: Map<string, BuilderNode>): LocationTreeNode[] =>
    [...map.values()]
      .sort((a, b) => a.segment.localeCompare(b.segment, undefined, { numeric: true }))
      .map(n => ({
        segment: n.segment,
        dotted: n.dotted,
        segments: n.segments,
        zoneId: n.zoneId,
        levelId: n.levelId,
        itemIds: n.itemIds,
        children: freeze(n.children),
      }));

  return freeze(rootMap);
}

export function createBlankSitePlan(name = 'My Property'): SitePlan {
  return {
    format: 'siteplan',
    version: 1,
    unit: 'm',
    name,
    site: { width_m: 26, height_m: 20, north_deg: 0, grid_m: 0.5 },
    buildings: [
      {
        id: 'bld:house',
        name: 'House',
        origin_m: [4, 4],
        rotation_deg: 0,
        footprint: [[0, 0], [10, 0], [10, 8], [0, 8]],
      },
    ],
    levels: [
      { id: 'lvl:site', building_id: null, name: 'Outside & Garden', ordinal: 0, elevation_m: 0, ceiling_height_m: null, path_prefix: [] },
      { id: 'lvl:house-0', building_id: 'bld:house', name: '1st Floor', ordinal: 0, elevation_m: 0, ceiling_height_m: 2.4, path_prefix: ['House', '1st'] },
    ],
    walls: [
      { id: 'w-h0-n', level_id: 'lvl:house-0', a: [0, 0], b: [10, 0], thickness_m: 0.24, kind: 'exterior', openings: [] },
      { id: 'w-h0-e', level_id: 'lvl:house-0', a: [10, 0], b: [10, 8], thickness_m: 0.24, kind: 'exterior', openings: [] },
      { id: 'w-h0-s', level_id: 'lvl:house-0', a: [10, 8], b: [0, 8], thickness_m: 0.24, kind: 'exterior', openings: [] },
      { id: 'w-h0-w', level_id: 'lvl:house-0', a: [0, 8], b: [0, 0], thickness_m: 0.24, kind: 'exterior', openings: [] },
    ],
    zones: [
      { id: 'z-garden', level_id: 'lvl:site', parent_id: null, slug: 'Garden', name: 'Garden', kind: 'lawn', polygon: [[0, 0], [26, 0], [26, 20], [0, 20]] },
    ],
    fixtures: [],
  };
}

export function createSampleSitePlan(): SitePlan {
  return {
    format: 'siteplan',
    version: 1,
    unit: 'm',
    name: 'Homelab Property',
    site: { width_m: 28, height_m: 20, north_deg: 0, grid_m: 0.5 },
    buildings: [
      {
        id: 'bld:house',
        name: 'House',
        origin_m: [3.5, 4.0],
        rotation_deg: 0,
        footprint: [[0, 0], [11.5, 0], [11.5, 8.5], [0, 8.5]],
      },
      {
        id: 'bld:garage',
        name: 'Garage',
        origin_m: [18.5, 4.5],
        rotation_deg: 0,
        footprint: [[0, 0], [6.5, 0], [6.5, 6.0], [0, 6.0]],
      },
    ],
    levels: [
      { id: 'lvl:site', building_id: null, name: 'Outside & Garden', ordinal: 0, elevation_m: 0, ceiling_height_m: null, path_prefix: [] },
      { id: 'lvl:house-0', building_id: 'bld:house', name: '1st Floor', ordinal: 0, elevation_m: 0, ceiling_height_m: 2.4, path_prefix: ['House', '1st'] },
      { id: 'lvl:house-1', building_id: 'bld:house', name: '2nd Floor', ordinal: 1, elevation_m: 2.7, ceiling_height_m: 2.4, path_prefix: ['House', '2nd'] },
      { id: 'lvl:garage-0', building_id: 'bld:garage', name: 'Garage — 1st Floor', ordinal: 0, elevation_m: 0, ceiling_height_m: 2.6, path_prefix: ['Garage'] },
    ],
    walls: [
      // Property fence
      { id: 'w-fence-n', level_id: 'lvl:site', a: [0.5, 0.5], b: [27.5, 0.5], thickness_m: 0.1, kind: 'fence', openings: [] },
      { id: 'w-fence-e', level_id: 'lvl:site', a: [27.5, 0.5], b: [27.5, 19.5], thickness_m: 0.1, kind: 'fence', openings: [] },
      { id: 'w-fence-s', level_id: 'lvl:site', a: [27.5, 19.5], b: [0.5, 19.5], thickness_m: 0.1, kind: 'fence', openings: [{ id: 'op-gate', kind: 'passage', offset_m: 2.5, width_m: 5.5, swing: 'none' }] },
      { id: 'w-fence-w', level_id: 'lvl:site', a: [0.5, 19.5], b: [0.5, 0.5], thickness_m: 0.1, kind: 'fence', openings: [] },

      // House Ground Floor — exterior walls (11.5m x 8.5m)
      {
        id: 'w-h0-n', level_id: 'lvl:house-0', a: [0, 0], b: [11.5, 0], thickness_m: 0.24, kind: 'exterior',
        openings: [
          { id: 'o-h0-n1', kind: 'window', offset_m: 1.4, width_m: 2.2, swing: 'none' },
          { id: 'o-h0-n2', kind: 'window', offset_m: 7.4, width_m: 1.8, swing: 'none' },
        ],
      },
      {
        id: 'w-h0-e', level_id: 'lvl:house-0', a: [11.5, 0], b: [11.5, 8.5], thickness_m: 0.24, kind: 'exterior',
        openings: [{ id: 'o-h0-e1', kind: 'window', offset_m: 4.8, width_m: 1.6, swing: 'none' }],
      },
      {
        id: 'w-h0-s', level_id: 'lvl:house-0', a: [11.5, 8.5], b: [0, 8.5], thickness_m: 0.24, kind: 'exterior',
        openings: [
          { id: 'o-h0-front', kind: 'door', offset_m: 4.9, width_m: 1.0, swing: 'in-left' },
          { id: 'o-h0-patio', kind: 'door', offset_m: 8.6, width_m: 1.6, swing: 'out-right' },
        ],
      },
      {
        id: 'w-h0-w', level_id: 'lvl:house-0', a: [0, 8.5], b: [0, 0], thickness_m: 0.24, kind: 'exterior',
        openings: [{ id: 'o-h0-w1', kind: 'window', offset_m: 2.8, width_m: 2.0, swing: 'none' }],
      },
      // House Ground Floor — interior walls
      {
        id: 'w-h0-i1', level_id: 'lvl:house-0', a: [5.5, 0], b: [5.5, 8.5], thickness_m: 0.12, kind: 'interior',
        openings: [
          { id: 'o-h0-i1a', kind: 'passage', offset_m: 1.2, width_m: 1.8, swing: 'none' },
          { id: 'o-h0-i1b', kind: 'door', offset_m: 5.8, width_m: 0.9, swing: 'in-right' },
        ],
      },
      {
        id: 'w-h0-i2', level_id: 'lvl:house-0', a: [5.5, 4.2], b: [11.5, 4.2], thickness_m: 0.12, kind: 'interior',
        openings: [{ id: 'o-h0-i2a', kind: 'door', offset_m: 1.0, width_m: 0.85, swing: 'in-left' }],
      },
      {
        id: 'w-h0-i3', level_id: 'lvl:house-0', a: [8.0, 4.2], b: [8.0, 8.5], thickness_m: 0.12, kind: 'interior',
        openings: [{ id: 'o-h0-i3a', kind: 'door', offset_m: 0.7, width_m: 0.8, swing: 'in-right' }],
      },

      // House 2nd Floor — exterior & interior
      {
        id: 'w-h1-n', level_id: 'lvl:house-1', a: [0, 0], b: [11.5, 0], thickness_m: 0.24, kind: 'exterior',
        openings: [
          { id: 'o-h1-n1', kind: 'window', offset_m: 1.5, width_m: 1.6, swing: 'none' },
          { id: 'o-h1-n2', kind: 'window', offset_m: 7.5, width_m: 1.6, swing: 'none' },
        ],
      },
      { id: 'w-h1-e', level_id: 'lvl:house-1', a: [11.5, 0], b: [11.5, 8.5], thickness_m: 0.24, kind: 'exterior', openings: [] },
      {
        id: 'w-h1-s', level_id: 'lvl:house-1', a: [11.5, 8.5], b: [0, 8.5], thickness_m: 0.24, kind: 'exterior',
        openings: [{ id: 'o-h1-s1', kind: 'window', offset_m: 2.0, width_m: 1.6, swing: 'none' }],
      },
      { id: 'w-h1-w', level_id: 'lvl:house-1', a: [0, 8.5], b: [0, 0], thickness_m: 0.24, kind: 'exterior', openings: [] },
      {
        id: 'w-h1-i1', level_id: 'lvl:house-1', a: [4.8, 0], b: [4.8, 8.5], thickness_m: 0.12, kind: 'interior',
        openings: [{ id: 'o-h1-i1a', kind: 'door', offset_m: 4.8, width_m: 0.85, swing: 'in-left' }],
      },
      {
        id: 'w-h1-i2', level_id: 'lvl:house-1', a: [7.5, 0], b: [7.5, 8.5], thickness_m: 0.12, kind: 'interior',
        openings: [{ id: 'o-h1-i2a', kind: 'door', offset_m: 4.8, width_m: 0.85, swing: 'in-right' }],
      },

      // Garage exterior walls (6.5m x 6.0m)
      { id: 'w-g0-n', level_id: 'lvl:garage-0', a: [0, 0], b: [6.5, 0], thickness_m: 0.22, kind: 'exterior', openings: [] },
      {
        id: 'w-g0-e', level_id: 'lvl:garage-0', a: [6.5, 0], b: [6.5, 6.0], thickness_m: 0.22, kind: 'exterior',
        openings: [{ id: 'o-g0-e1', kind: 'window', offset_m: 2.0, width_m: 1.2, swing: 'none' }],
      },
      {
        id: 'w-g0-s', level_id: 'lvl:garage-0', a: [6.5, 6.0], b: [0, 6.0], thickness_m: 0.22, kind: 'exterior',
        openings: [{ id: 'o-g0-door', kind: 'passage', offset_m: 1.2, width_m: 4.0, swing: 'none' }],
      },
      {
        id: 'w-g0-w', level_id: 'lvl:garage-0', a: [0, 6.0], b: [0, 0], thickness_m: 0.22, kind: 'exterior',
        openings: [{ id: 'o-g0-side', kind: 'door', offset_m: 1.0, width_m: 0.9, swing: 'in-right' }],
      },
    ],
    zones: [
      // Site / Garden zones
      { id: 'z-garden', level_id: 'lvl:site', parent_id: null, slug: 'Garden', name: 'Garden', kind: 'lawn', polygon: [[0.5, 0.5], [27.5, 0.5], [27.5, 19.5], [0.5, 19.5]] },
      { id: 'z-driveway', level_id: 'lvl:site', parent_id: 'z-garden', slug: 'driveway', name: 'Driveway', kind: 'driveway', polygon: [[17.5, 10.5], [26.0, 10.5], [26.0, 19.5], [17.5, 19.5]] },
      { id: 'z-patio', level_id: 'lvl:site', parent_id: 'z-garden', slug: 'patio', name: 'South Deck', kind: 'patio', polygon: [[3.5, 12.5], [10.5, 12.5], [10.5, 16.0], [3.5, 16.0]] },

      // House Ground Floor rooms + overlapping sub-zones
      { id: 'z-h0-living', level_id: 'lvl:house-0', parent_id: null, slug: 'livingroom', name: 'Living Room', kind: 'living', polygon: [[0, 0], [5.5, 0], [5.5, 8.5], [0, 8.5]] },
      { id: 'z-h0-media', level_id: 'lvl:house-0', parent_id: 'z-h0-living', slug: 'media_bench', name: 'Media Bench', kind: 'furniture', polygon: [[0.3, 0.3], [2.4, 0.3], [2.4, 1.1], [0.3, 1.1]] },
      { id: 'z-h0-kitchen', level_id: 'lvl:house-0', parent_id: null, slug: 'kitchen', name: 'Kitchen', kind: 'kitchen', polygon: [[5.5, 0], [11.5, 0], [11.5, 4.2], [5.5, 4.2]] },
      { id: 'z-h0-hall', level_id: 'lvl:house-0', parent_id: null, slug: 'hallway', name: 'Hallway', kind: 'hallway', polygon: [[5.5, 4.2], [8.0, 4.2], [8.0, 8.5], [5.5, 8.5]] },
      { id: 'z-h0-tech', level_id: 'lvl:house-0', parent_id: null, slug: 'tech_room', name: 'Tech / Utility', kind: 'utility', polygon: [[8.0, 4.2], [11.5, 4.2], [11.5, 8.5], [8.0, 8.5]] },
      { id: 'z-h0-rack', level_id: 'lvl:house-0', parent_id: 'z-h0-tech', slug: 'rack', name: 'Network Rack', kind: 'rack', polygon: [[9.8, 4.5], [11.2, 4.5], [11.2, 5.7], [9.8, 5.7]] },
      // Example overlapping zone spanning living room + kitchen
      { id: 'z-h0-open', level_id: 'lvl:house-0', parent_id: null, slug: 'open_living', name: 'Open Living Zone', kind: 'custom', polygon: [[0.2, 0.2], [11.3, 0.2], [11.3, 4.0], [0.2, 4.0]] },

      // House 2nd Floor rooms + sub-zone
      { id: 'z-h1-bed', level_id: 'lvl:house-1', parent_id: null, slug: 'bedroom', name: 'Master Bedroom', kind: 'bedroom', polygon: [[0, 0], [4.8, 0], [4.8, 8.5], [0, 8.5]] },
      { id: 'z-h1-table', level_id: 'lvl:house-1', parent_id: 'z-h1-bed', slug: 'table', name: 'Bedside Table', kind: 'furniture', polygon: [[0.3, 0.4], [1.4, 0.4], [1.4, 1.2], [0.3, 1.2]] },
      { id: 'z-h1-landing', level_id: 'lvl:house-1', parent_id: null, slug: 'landing', name: 'Landing', kind: 'hallway', polygon: [[4.8, 0], [7.5, 0], [7.5, 8.5], [4.8, 8.5]] },
      { id: 'z-h1-office', level_id: 'lvl:house-1', parent_id: null, slug: 'office', name: 'Office', kind: 'office', polygon: [[7.5, 0], [11.5, 0], [11.5, 8.5], [7.5, 8.5]] },

      // Garage zones
      { id: 'z-g0-main', level_id: 'lvl:garage-0', parent_id: null, slug: 'bay', name: 'Garage Bay', kind: 'garage', polygon: [[0, 0], [6.5, 0], [6.5, 6.0], [0, 6.0]] },
      { id: 'z-g0-bench', level_id: 'lvl:garage-0', parent_id: 'z-g0-main', slug: 'workbench', name: 'Workbench & Shelf', kind: 'rack', polygon: [[0.3, 0.3], [3.6, 0.3], [3.6, 1.2], [0.3, 1.2]] },
    ],
    fixtures: [
      { id: 'f-tree-1', level_id: 'lvl:site', kind: 'tree', label: '', x_m: 1.8, y_m: 2.2, width_m: 2.4, height_m: 2.4, rotation_deg: 0 },
      { id: 'f-tree-2', level_id: 'lvl:site', kind: 'tree', label: '', x_m: 13.5, y_m: 16.5, width_m: 2.0, height_m: 2.0, rotation_deg: 0 },
      { id: 'f-stairs-0', level_id: 'lvl:house-0', kind: 'stairs', label: 'UP', x_m: 5.7, y_m: 4.5, width_m: 1.1, height_m: 2.8, rotation_deg: 0, connects_level_id: 'lvl:house-1' },
      { id: 'f-stairs-1', level_id: 'lvl:house-1', kind: 'stairs', label: 'DN', x_m: 5.7, y_m: 4.5, width_m: 1.1, height_m: 2.8, rotation_deg: 0, connects_level_id: 'lvl:house-0' },
      { id: 'f-rack-0', level_id: 'lvl:house-0', kind: 'rack', label: 'Rack', x_m: 10.0, y_m: 4.7, width_m: 0.8, height_m: 0.8, rotation_deg: 0 },
      { id: 'f-table-1', level_id: 'lvl:house-1', kind: 'bed', label: 'Bed', x_m: 1.5, y_m: 0.5, width_m: 2.0, height_m: 2.2, rotation_deg: 0 },
      { id: 'f-desk-1', level_id: 'lvl:house-1', kind: 'desk', label: 'Desk', x_m: 9.2, y_m: 1.2, width_m: 1.8, height_m: 0.8, rotation_deg: 0 },
      { id: 'f-bench-g', level_id: 'lvl:garage-0', kind: 'shelf', label: 'Shelf', x_m: 0.4, y_m: 0.35, width_m: 3.0, height_m: 0.7, rotation_deg: 0 },
    ],
  };
}
