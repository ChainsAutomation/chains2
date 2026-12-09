import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildLocationTree,
  createSampleSitePlan,
  effectiveLevelFootprint,
  FIXTURE_GROUPS,
  FIXTURE_KINDS,
  floorLabel,
  getFixturePreset,
  parseDottedLocation,
  resolveZonePaths,
  validateSitePlan,
  type PlacedItem,
} from './schema.ts';
import {
  clusterPlacedItems,
  distanceM,
  localToSite,
  pointInPolygon,
  polygonAreaM2,
  resizeWallToLength,
  resolveOverlappingZones,
  siteToLocal,
  snapPoint,
} from './geometry.ts';
import { decomposeWall, exportSitePlanSvg, renderArchitecturalBaseSvg, renderFixtureSvg } from './svg.ts';
import { getHeatmapLegend, samplePaletteHex, type SitePlanOverlay } from './overlays.ts';

describe('siteplan schema & validation', () => {
  it('validates the built-in sample property plan cleanly', () => {
    const plan = createSampleSitePlan();
    assert.deepEqual(validateSitePlan(plan), []);
    const paths = resolveZonePaths(plan);
    assert.equal(paths.get('z-h1-table')?.dotted, 'House.2nd.bedroom.table');
    assert.equal(paths.get('z-h0-rack')?.dotted, 'House.1st.tech_room.rack');
    assert.equal(paths.get('z-garden')?.dotted, 'Garden');
    assert.equal(paths.get('z-patio')?.dotted, 'Garden.patio');
  });

  it('rejects duplicate sibling zone paths on the same level while allowing same slug on different levels', () => {
    const plan = createSampleSitePlan();
    // Adding bedroom on 1st Floor is distinct from House.2nd.bedroom -> valid!
    plan.zones.push({
      id: 'z-h0-bed', level_id: 'lvl:house-0', parent_id: null, slug: 'bedroom', name: 'Guest Bedroom',
      kind: 'bedroom', polygon: [[0, 0], [2, 0], [2, 2], [0, 2]],
    });
    assert.deepEqual(validateSitePlan(plan), []);

    // Duplicate House.1st.bedroom -> rejected!
    plan.zones.push({
      id: 'z-h0-bed-dup', level_id: 'lvl:house-0', parent_id: null, slug: 'bedroom', name: 'Duplicate Bedroom',
      kind: 'bedroom', polygon: [[2, 0], [4, 0], [4, 2], [2, 2]],
    });
    const errors = validateSitePlan(plan);
    assert.ok(errors.some(e => e.includes('House.1st.bedroom')));
  });

  it('formats Norwegian floor labels starting at 1st floor for ground level', () => {
    assert.equal(floorLabel(-2), 'Basement 2');
    assert.equal(floorLabel(-1), 'Basement');
    assert.equal(floorLabel(0), '1st floor');
    assert.equal(floorLabel(1), '2nd floor');
    assert.equal(floorLabel(2), '3rd floor');
    assert.equal(floorLabel(3), '4th floor');
  });

  it('supports optional smaller per-level footprints overriding the building footprint', () => {
    const plan = createSampleSitePlan();
    const house = plan.buildings.find(b => b.id === 'bld:house')!;
    const floor2 = plan.levels.find(l => l.id === 'lvl:house-1')!;
    assert.deepEqual(effectiveLevelFootprint(floor2, house), house.footprint);

    floor2.footprint = [[0, 0], [7.5, 0], [7.5, 6.0], [0, 6.0]];
    assert.deepEqual(validateSitePlan(plan), []);
    assert.equal(polygonAreaM2(effectiveLevelFootprint(floor2, house)!), 45);
    const svg = exportSitePlanSvg(plan, [], { levelId: floor2.id });
    assert.ok(svg.includes('url(#exp-roof-hatch)'));

    floor2.footprint = [[0, 0], [5, 0], [5, 0]];
    assert.ok(validateSitePlan(plan).some(e => e.includes('custom footprint')));
  });

  it('validates dotted location paths matching chains-automation ADR 0004', () => {
    assert.deepEqual(parseDottedLocation('House_ground.bedroom.table.shelf_2'), {
      segments: ['House_ground', 'bedroom', 'table', 'shelf_2'],
      error: null,
    });
    assert.ok(parseDottedLocation('House_ground..table').error);
    assert.ok(parseDottedLocation('House_ground.*.table').error);
    assert.ok(parseDottedLocation('').error);
  });
});

describe('siteplan geometry, overlapping zones & stack clustering', () => {
  it('computes polygon area, point-in-polygon, and rotated building transforms', () => {
    const rect: [number, number][] = [[0, 0], [4, 0], [4, 3], [0, 3]];
    assert.equal(polygonAreaM2(rect), 12);
    assert.equal(pointInPolygon([2, 1.5], rect), true);
    assert.equal(pointInPolygon([5, 1.5], rect), false);

    const bld = { id: 'b1', name: 'B', origin_m: [10, 5] as [number, number], rotation_deg: 90, footprint: rect };
    const world = localToSite([2, 0], bld);
    assert.ok(Math.abs(world[0] - 10) < 1e-6 && Math.abs(world[1] - 7) < 1e-6);
    const back = siteToLocal(world, bld);
    assert.ok(Math.abs(back[0] - 2) < 1e-6 && Math.abs(back[1] - 0) < 1e-6);
  });

  it('supports non-rectangular house footprints (main rect + vindfang + side back wing)', () => {
    // 10m x 7m main house + 2m x 2m vindfang on south entrance + 4m x 3m wing on north-east back
    const customHouse: [number, number][] = [
      [0, 0], [6, 0], [6, -3], [10, -3], [10, 7],
      [6, 7], [6, 9], [4, 9], [4, 7], [0, 7],
    ];
    // Expected area: 10*7 (70) + 4*3 (12) + 2*2 (4) = 86 m²
    assert.equal(polygonAreaM2(customHouse), 86);
    assert.equal(pointInPolygon([5, 8], customHouse), true);   // inside vindfang
    assert.equal(pointInPolygon([8, -1.5], customHouse), true); // inside back wing
    assert.equal(pointInPolygon([2, -1.5], customHouse), false); // outside in concave cutout beside back wing
    assert.equal(pointInPolygon([1.5, 8], customHouse), false);  // outside beside vindfang
  });

  it('resizes a wall to an exact meter length including 1 cm', () => {
    const plan = createSampleSitePlan();
    const wall = plan.walls[0];
    const resized = resizeWallToLength(wall, 6.25);
    assert.ok(Math.abs(distanceM(resized.a, resized.b) - 6.25) < 0.01);

    const tiny = resizeWallToLength(wall, 0.01);
    assert.ok(Math.abs(distanceM(tiny.a, tiny.b) - 0.01) < 1e-4);
    assert.deepEqual(snapPoint([1.234, 2.567], { gridM: 0.01 }), [1.23, 2.57]);
  });

  it('detects all overlapping zones at a point ordered most-specific first', () => {
    const plan = createSampleSitePlan();
    // (1.0, 0.6) on House Ground Floor is inside:
    // 1. House.1st.livingroom.media_bench (depth 4)
    // 2. House.1st.open_living (depth 3, smaller area than livingroom)
    // 3. House.1st.livingroom (depth 3)
    const candidates = resolveOverlappingZones(plan, 'lvl:house-0', 1.0, 0.6);
    assert.equal(candidates.length, 3);
    assert.equal(candidates[0].dotted, 'House.1st.livingroom.media_bench');
    assert.deepEqual(
      candidates.map(c => c.dotted).sort(),
      ['House.1st.livingroom', 'House.1st.livingroom.media_bench', 'House.1st.open_living'],
    );
  });

  it('clusters co-located devices on shelves/racks sorted top-to-bottom by z_m', () => {
    const items: PlacedItem[] = [
      { id: 'd1', label: 'Bottom Switch', kind: 'device', role: 'switch', status: 'up', level_id: 'lvl:house-0', x_m: 10.4, y_m: 5.0, z_m: 0.4, mount: 'rack', location_path: 'House.1st.tech_room.rack.u1', location_segments: ['House', '1st', 'tech_room', 'rack', 'u1'] },
      { id: 'd2', label: 'Top Router', kind: 'device', role: 'router', status: 'up', level_id: 'lvl:house-0', x_m: 10.45, y_m: 5.05, z_m: 1.8, mount: 'rack', location_path: 'House.1st.tech_room.rack.u8', location_segments: ['House', '1st', 'tech_room', 'rack', 'u8'] },
      { id: 'd3', label: 'Living AP', kind: 'device', role: 'ap', status: 'up', level_id: 'lvl:house-0', x_m: 2.0, y_m: 4.0, z_m: 2.3, mount: 'ceiling', location_path: 'House.1st.livingroom', location_segments: ['House', '1st', 'livingroom'] },
    ];
    const clusters = clusterPlacedItems(items, 0.35);
    assert.equal(clusters.length, 2);
    const rackCluster = clusters.find(c => c.items.length === 2);
    assert.ok(rackCluster);
    assert.deepEqual(rackCluster.items.map(i => i.id), ['d2', 'd1']);

    const tree = buildLocationTree(createSampleSitePlan(), items);
    assert.ok(tree.some(n => n.segment === 'House'));
  });
});

describe('siteplan SVG decomposition & export', () => {
  it('decomposes walls with doors/windows and exports standalone SVG', () => {
    const plan = createSampleSitePlan();
    const southWall = plan.walls.find(w => w.id === 'w-h0-s')!;
    const { segments, openings } = decomposeWall(southWall);
    assert.equal(segments.length, 3);
    assert.equal(openings.length, 2);
    assert.ok(openings[0].doorArcPath);

    const svg = exportSitePlanSvg(plan, [], { ordinal: 0, showDimensions: true });
    assert.ok(svg.startsWith('<?xml'));
    assert.ok(svg.includes('<svg'));
    assert.ok(svg.includes('Living Room'));
    assert.ok(svg.includes('Garage Bay'));
  });

  it('renders composable overlays in Z-order with clipping, cross-floor stubs, and zero inline style', () => {
    const plan = createSampleSitePlan();
    const overlays: SitePlanOverlay[] = [
      {
        kind: 'heatmap',
        id: 'temp-map',
        palette: 'temperature',
        min: 16,
        max: 26,
        samples: [
          { level_id: 'lvl:house-0', x_m: 2.5, y_m: 4.0, value: 18.0 },
          { level_id: 'lvl:house-0', x_m: 8.5, y_m: 2.0, value: 24.5 },
        ],
      },
      {
        kind: 'radius',
        id: 'ap-1',
        level_id: 'lvl:house-0',
        x_m: 6.0,
        y_m: 4.2,
        radius_m: 8,
        rings: [0.5, 1.0],
        color: '#2b8a9b',
      },
      {
        kind: 'zone_badge',
        id: 'motion-living',
        zone_id: 'z-h0-living',
        icon: 'person',
        label: 'Motion',
        color: '#dc2626',
        pulse: true,
      },
      {
        kind: 'point_effect',
        id: 'ripple-1',
        level_id: 'lvl:house-0',
        x_m: 3.0,
        y_m: 3.0,
        effect: 'pulse_ring',
        color: '#dc2626',
      },
      {
        kind: 'link',
        id: 'cable-same-floor',
        from: { level_id: 'lvl:house-0', x_m: 10.4, y_m: 5.0, label: 'Core' },
        to: { level_id: 'lvl:house-0', x_m: 2.0, y_m: 4.0, label: 'AP' },
        color: '#1f5f8b',
        curve: 0.4,
        label: '2.5G',
      },
      {
        kind: 'link',
        id: 'cable-cross-floor',
        from: { level_id: 'lvl:house-0', x_m: 10.4, y_m: 5.0, label: 'Core' },
        to: { level_id: 'lvl:house-1', x_m: 9.0, y_m: 2.0, label: 'Office SW' },
        color: '#7c3aed',
        dashed: true,
      },
    ];

    const svg = renderArchitecturalBaseSvg(plan, {
      scope: 'bld:house',
      ordinal: 0,
      levelId: 'lvl:house-0',
      overlays,
      defsPrefix: 'test',
    });

    assert.ok(svg.includes('sp-overlay-heatmap'));
    assert.ok(svg.includes('clip-path="url(#test-clip-lvl_house-0)"'));
    assert.ok(svg.includes('sp-overlay-radius'));
    assert.ok(svg.includes('sp-overlay-zone-badge'));
    assert.ok(svg.includes('class="sp-pulse"'));
    assert.ok(svg.includes('sp-overlay-point-effect'));
    assert.ok(svg.includes('sp-overlay-link'));
    assert.ok(svg.includes('2.5G'));
    assert.ok(svg.includes('sp-overlay-link-stub'));
    assert.ok(svg.includes('↑ 2nd floor'));
    // Z-order guarantee: heatmap appears BEFORE exterior walls and room labels
    assert.ok(svg.indexOf('sp-overlay-heatmap') < svg.indexOf('Living Room'));
    // Strict CSP guarantee: no inline style="..." attribute anywhere
    assert.ok(!svg.includes('style="'));

    // Also verify Property Overview projects building-local overlays & links cleanly
    const overviewSvg = renderArchitecturalBaseSvg(plan, { scope: 'overview', ordinal: 0, overlays, defsPrefix: 'ov' });
    assert.ok(overviewSvg.includes('sp-overlay-heatmap'));
    assert.ok(overviewSvg.includes('sp-overlay-link'));

    // Legend & palette helpers
    const legend = getHeatmapLegend('temperature', 16, 26, '°C');
    assert.deepEqual(legend.ticks, ['16°C', '21°C', '26°C']);
    assert.equal(samplePaletteHex('temperature', 0), '#2563eb');
    assert.equal(samplePaletteHex('temperature', 1), '#ef4444');
  });

  it('renders all categorized fixture kinds with valid CSP-safe SVG symbols', () => {
    assert.ok(FIXTURE_GROUPS.length >= 6);
    assert.equal(FIXTURE_KINDS.length, FIXTURE_GROUPS.reduce((s, g) => s + g.items.length, 0));
    for (const kind of FIXTURE_KINDS) {
      const preset = getFixturePreset(kind);
      const svg = renderFixtureSvg({
        id: `f-${kind}`,
        level_id: 'lvl:house-0',
        kind,
        label: preset.label,
        x_m: 1,
        y_m: 1,
        width_m: preset.defaultW,
        height_m: preset.defaultH,
        rotation_deg: 0,
      });
      assert.ok(svg.startsWith('<g'), `Expected <g> for ${kind}`);
      assert.ok(!svg.includes('style="'), `Unexpected inline style in ${kind}`);
    }
  });
});
