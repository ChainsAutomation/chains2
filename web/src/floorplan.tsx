import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { jsonBody, type DeviceEntry, type SitePlanResponse, type SpatialPlacement } from "./api";
import { Button, Empty, Heading, jsonText } from "./components";
import { DeviceCard, deviceKey, type CardActions } from "./home";
import {
  buildingBounds,
  clusterPlacedItems,
  localToSite,
  resolveOverlappingZones,
  siteToLocal,
} from "./siteplan/geometry.ts";
import {
  deriveHeightBand,
  effectiveLevelFootprint,
  floorLabel,
  HEIGHT_BANDS,
  type Building,
  type HeightBand,
  type Level,
  type MountKind,
  type PlacedItem,
  type SitePlan,
} from "./siteplan/schema.ts";
import { getHeatmapLegend, type SitePlanOverlay } from "./siteplan/overlays.ts";
import { renderArchitecturalBaseSvg, renderArchitecturalDefs } from "./siteplan/svg.ts";

const MOUNTS = ["", "floor", "desk", "shelf", "rack", "wall", "ceiling", "outdoor"] as const;

type Scope = "overview" | string;
type ViewBox = { x: number; y: number; w: number; h: number };

interface LiveSummary {
  active: boolean;
  badge: string;
  color: string;
  temperature?: number;
  motion?: boolean;
  lightOn?: boolean;
  dimFraction?: number;
}

interface PlacedDeviceMeta {
  id: string;
  entry: DeviceEntry;
  summary: LiveSummary;
  localX: number;
  localY: number;
  levelId: string;
  z_m: number | null;
  heightBand: HeightBand | null;
}

interface DeviceStack {
  key: string;
  x_m: number;
  y_m: number;
  items: PlacedDeviceMeta[];
}

function getBuilding(plan: SitePlan, id: string | null): Building | undefined {
  return id ? plan.buildings.find(b => b.id === id) : undefined;
}

function getLevel(plan: SitePlan, id: string): Level | undefined {
  return plan.levels.find(l => l.id === id);
}

function levelsForBuilding(plan: SitePlan, buildingId: string): Level[] {
  return plan.levels.filter(l => l.building_id === buildingId).sort((a, b) => a.ordinal - b.ordinal);
}

function levelBoundsBox(b: Building, lvl: Level) {
  const poly = effectiveLevelFootprint(lvl, b) ?? b.footprint;
  const xs = poly.map(p => p[0]);
  const ys = poly.map(p => p[1]);
  return {
    minX: Math.min(...xs),
    maxX: Math.max(...xs),
    minY: Math.min(...ys),
    maxY: Math.max(...ys),
  };
}

function matchLocationPattern(pattern: string[], location: string[]): boolean {
  let p = 0;
  let l = 0;
  let star = -1;
  let retry = 0;
  while (l < location.length) {
    if (pattern[p] === "**") {
      star = p++;
      retry = l;
    } else if (pattern[p] === "*" || pattern[p] === location[l]) {
      p++;
      l++;
    } else if (star >= 0) {
      p = star + 1;
      l = ++retry;
    } else {
      return false;
    }
  }
  while (pattern[p] === "**") p++;
  return p === pattern.length;
}

function numVal(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function loadBoolPref(key: string, fallback: boolean): boolean {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === "1") return true;
    if (raw === "0") return false;
  } catch {
    // ignore storage errors
  }
  return fallback;
}

function saveBoolPref(key: string, value: boolean) {
  try {
    window.localStorage.setItem(key, value ? "1" : "0");
  } catch {
    // ignore storage errors
  }
}

function deviceLiveSummary(entry: DeviceEntry): LiveSummary {
  const { device, state } = entry;
  const power = state.power?.value;
  const dim = numVal(state.dimlevel?.value ?? state.brightness?.value);
  const temp = numVal(state.temperature?.value);
  const hum = numVal(state.humidity?.value);
  const motion =
    state.motion?.value === true ||
    state.occupancy?.value === true ||
    state.presence?.value === true;
  const contact = state.contact?.value;
  const open = state.open?.value === true || contact === false;
  const isLight = device.classes.includes("light") || device.classes.includes("dimmer");
  const isToggle = device.classes.includes("toggle") || device.attributes?.power !== undefined;

  if (isLight) {
    const on = power === true;
    const badge = on ? (dim !== undefined ? `ON ${Math.round(dim)}%` : "ON") : power === false ? "OFF" : "";
    const dimFraction = dim !== undefined ? Math.max(0.25, Math.min(1, dim / 100)) : 1;
    return { active: on, badge, color: on ? "#d97706" : "#64748b", temperature: temp, motion, lightOn: on, dimFraction };
  }
  if (motion) {
    return { active: true, badge: "Motion", color: "#e11d48", temperature: temp, motion: true };
  }
  if (temp !== undefined) {
    const badge = `${temp.toFixed(1)}°C${hum !== undefined ? ` · ${Math.round(hum)}%` : ""}`;
    return { active: false, badge, color: "#0284c7", temperature: temp };
  }
  if (hum !== undefined) {
    return { active: false, badge: `${Math.round(hum)}% RH`, color: "#0284c7" };
  }
  if (open) {
    return { active: true, badge: "Open", color: "#dc2626" };
  }
  if (isToggle) {
    const on = power === true;
    return { active: on, badge: on ? "ON" : power === false ? "OFF" : "", color: on ? "#059669" : "#64748b" };
  }
  const firstAttr = Object.keys(state).sort()[0];
  if (firstAttr) {
    const val = state[firstAttr]?.value;
    const unit = device.attributes?.[firstAttr]?.unit ?? "";
    const txt = typeof val === "boolean" ? (val ? "ON" : "OFF") : jsonText(val, false) + (unit ? ` ${unit}` : "");
    return { active: val === true, badge: txt.slice(0, 14), color: "#5145cc" };
  }
  return { active: false, badge: "", color: "#5145cc" };
}

function heightTag(band: HeightBand | null): string {
  if (band === "high") return "H";
  if (band === "mid") return "M";
  if (band === "low") return "L";
  return "";
}

function effectiveHeightBand(entry: DeviceEntry, plan: SitePlan | null): HeightBand | null {
  const explicit = entry.device.attrs?.height?.toLowerCase();
  if (explicit === "low" || explicit === "mid" || explicit === "high") return explicit;
  const sp = entry.device.spatial;
  if (!sp || sp.z_m == null) return null;
  const lvl = plan ? getLevel(plan, sp.level_id) : undefined;
  return deriveHeightBand(sp.z_m, lvl?.ceiling_height_m);
}

function climateTintForTemp(temp: number): string {
  if (temp < 19) return "#dbeafe";
  if (temp <= 23) return "#dcfce7";
  return "#ffedd5";
}

export function FloorPlanView(props: {
  entries?: DeviceEntry[];
  operator: boolean;
  actions: CardActions;
  api: <T>(path: string, init?: RequestInit) => Promise<T>;
  refreshCatalog: () => void;
  focusDevice?: string;
}) {
  const [siteplan, setSiteplan] = createSignal<SitePlanResponse | null>(null);
  const [loading, setLoading] = createSignal(true);
  const [loadError, setLoadError] = createSignal("");
  const [syncing, setSyncing] = createSignal(false);

  // Navigation & view state
  const [scope, setScope] = createSignal<Scope>("overview");
  const [ordinal, setOrdinal] = createSignal(0);
  const [showDimensions, setShowDimensions] = createSignal(true);
  const [showZones, setShowZones] = createSignal(true);
  const [showOnionSkin, setShowOnionSkin] = createSignal(true);
  const [showValues, setShowValues] = createSignal(loadBoolPref("chains.fp.showValues", true));
  const [tempHeatmap, setTempHeatmap] = createSignal(loadBoolPref("chains.fp.tempHeatmap", false));
  const [presenceOverlay, setPresenceOverlay] = createSignal(loadBoolPref("chains.fp.presenceOverlay", true));
  const [lightsGlow, setLightsGlow] = createSignal(loadBoolPref("chains.fp.lightsGlow", false));
  const [view, setView] = createSignal<ViewBox>({ x: -1, y: -1, w: 28, h: 20 });

  createEffect(() => [showValues(), tempHeatmap(), presenceOverlay(), lightsGlow()] as const, ([sv, th, po, lg]) => {
    saveBoolPref("chains.fp.showValues", sv);
    saveBoolPref("chains.fp.tempHeatmap", th);
    saveBoolPref("chains.fp.presenceOverlay", po);
    saveBoolPref("chains.fp.lightsGlow", lg);
  });

  // Flexible device filters
  const [search, setSearch] = createSignal("");
  const [classFilter, setClassFilter] = createSignal("");
  const [tagFilter, setTagFilter] = createSignal("");
  const [serviceFilter, setServiceFilter] = createSignal("");
  const [heightFilter, setHeightFilter] = createSignal<"" | HeightBand>("");
  const [onlyActive, setOnlyActive] = createSignal(false);

  // Interactive selection & placement state
  const [selectedStackKey, setSelectedStackKey] = createSignal<string | null>(null);
  const [placingDevice, setPlacingDevice] = createSignal<DeviceEntry | null>(null);
  const [placeModal, setPlaceModal] = createSignal<{
    entry: DeviceEntry;
    levelId: string;
    x_m: number;
    y_m: number;
    z_m: string;
    mount: string;
    height: string;
    extraAttrs: { key: string; value: string }[];
    selectedZonePath: string[];
    customLeaf: string;
    tags: string;
    keepLocation: boolean;
    overlapping: { id: string; name: string; locationPath: string[]; area: number }[];
  } | null>(null);
  const [savingPlace, setSavingPlace] = createSignal(false);
  const [placeError, setPlaceError] = createSignal("");
  const [drawerOpen, setDrawerOpen] = createSignal(true);

  let svgEl: SVGSVGElement | undefined;
  let panState: { startClient: [number, number]; startView: { x: number; y: number } } | null = null;
  let movedDuringPan = false;
  let focusAppliedFor = "";

  const plan = () => siteplan()?.plan ?? null;

  async function fetchPlan(forceSync = false) {
    if (forceSync) setSyncing(true);
    else setLoading(true);
    setLoadError("");
    try {
      const resp = forceSync
        ? await props.api<SitePlanResponse>("/siteplan/sync", { method: "POST" })
        : await props.api<SitePlanResponse>("/siteplan");
      setSiteplan(resp);
    } catch (err) {
      setLoadError((err as Error).message);
    } finally {
      setLoading(false);
      setSyncing(false);
    }
  }

  void fetchPlan(false);

  async function importJsonFile(file: File) {
    setLoadError("");
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const resp = await props.api<SitePlanResponse>("/siteplan", jsonBody("PUT", { plan: parsed.plan ?? parsed }));
      setSiteplan(resp);
    } catch (err) {
      setLoadError("Import failed: " + (err as Error).message);
    }
  }

  // Distinct ordinals & current level
  const ordinals = createMemo(() => {
    const p = plan();
    if (!p) return [0];
    const set = new Set<number>();
    const sc = scope();
    for (const l of p.levels) {
      if (sc === "overview") {
        if (l.building_id) set.add(l.ordinal);
      } else if (l.building_id === sc) {
        set.add(l.ordinal);
      }
    }
    return set.size ? [...set].sort((a, b) => a - b) : [0];
  });

  const activeLevel = createMemo(() => {
    const p = plan();
    const sc = scope();
    if (!p || sc === "overview") return null;
    const levels = levelsForBuilding(p, sc);
    return levels.find(l => l.ordinal === ordinal()) ?? levels[0] ?? null;
  });

  function fitView(p: SitePlan | null, sc: Scope, ord: number) {
    if (!p) return;
    if (sc === "overview") {
      const pad = Math.max(1.6, Math.min(p.site.width_m, p.site.height_m) * 0.08);
      setView({ x: -pad, y: -pad, w: p.site.width_m + pad * 2, h: p.site.height_m + pad * 2 });
    } else {
      const b = getBuilding(p, sc);
      if (!b) return;
      const lvl = levelsForBuilding(p, sc).find(l => l.ordinal === ord) ?? levelsForBuilding(p, sc)[0];
      const box = lvl ? levelBoundsBox(b, lvl) : buildingBounds(b);
      const pad = Math.max(1.4, Math.max(box.maxX - box.minX, box.maxY - box.minY) * 0.14);
      setView({
        x: box.minX - pad,
        y: box.minY - pad,
        w: box.maxX - box.minX + pad * 2,
        h: box.maxY - box.minY + pad * 2,
      });
    }
  }

  createEffect(() => [plan(), scope(), ordinal()] as const, ([p, sc, ord]) => {
    if (!p) return;
    const ords = ordinals();
    if (ords.length && !ords.includes(ord)) {
      setOrdinal(ords.includes(0) ? 0 : ords[0]);
      return;
    }
    fitView(p, sc, ord);
  });

  // Handle deep-link ?device=service/id
  createEffect(() => [plan(), props.entries, props.focusDevice] as const, ([p, entries, focus]) => {
    if (!p || !entries?.length || !focus || focusAppliedFor === focus) return;
    const target = entries.find(e => deviceKey(e) === focus);
    if (!target?.device.spatial) return;
    const lvl = getLevel(p, target.device.spatial.level_id);
    if (!lvl) return;
    focusAppliedFor = focus;
    setScope(lvl.building_id ?? "overview");
    setOrdinal(lvl.ordinal);
    setSelectedStackKey(focus);
  });

  // Escape cancels placement mode or closes modal
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      if (placeModal()) setPlaceModal(null);
      else if (placingDevice()) setPlacingDevice(null);
      else if (selectedStackKey()) setSelectedStackKey(null);
    }
  };
  window.addEventListener("keydown", onKeyDown);
  onCleanup(() => window.removeEventListener("keydown", onKeyDown));

  // Filter options extracted dynamically from entries (skip virtual operator system service)
  const allEntries = () => (props.entries ?? []).filter(e => e.service_id !== "operator");
  const availableClasses = createMemo(() => [...new Set(allEntries().flatMap(e => e.device.classes))].sort());
  const availableTags = createMemo(() => [...new Set(allEntries().flatMap(e => e.device.tags ?? []))].sort());
  const availableServices = createMemo(() => {
    const map = new Map<string, string>();
    for (const e of allEntries()) map.set(e.service_id, e.service_name || e.service_id);
    return [...map.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  });

  const filteredEntries = createMemo(() => {
    const q = search().trim().toLowerCase();
    const cls = classFilter();
    const tag = tagFilter();
    const svc = serviceFilter();
    const hgt = heightFilter();
    const act = onlyActive();
    const p = plan();
    const isPattern = q.includes("*") || q.includes(".");
    const patternParts = isPattern ? search().trim().split(".") : null;

    return allEntries().filter(entry => {
      const { device } = entry;
      if (cls && !device.classes.includes(cls)) return false;
      if (tag && !(device.tags ?? []).includes(tag)) return false;
      if (svc && entry.service_id !== svc) return false;
      if (hgt && effectiveHeightBand(entry, p) !== hgt) return false;
      if (act && !deviceLiveSummary(entry).active) return false;
      if (q) {
        const loc = device.location ?? [];
        const attrTokens = Object.entries(device.attrs ?? {}).flatMap(([k, v]) => [k, v, `${k}=${v}`]);
        const textMatch = [device.name, device.id, entry.service_name, ...loc, ...(device.tags ?? []), ...device.classes, ...attrTokens]
          .join(" ")
          .toLowerCase()
          .includes(q);
        const patMatch = patternParts && loc.length > 0 && matchLocationPattern(patternParts, loc);
        if (!textMatch && !patMatch) return false;
      }
      return true;
    });
  });

  const placedOnView = createMemo<{ item: PlacedItem; meta: PlacedDeviceMeta }[]>(() => {
    const p = plan();
    if (!p) return [];
    const sc = scope();
    const ord = ordinal();
    const out: { item: PlacedItem; meta: PlacedDeviceMeta }[] = [];
    for (const entry of filteredEntries()) {
      const sp = entry.device.spatial;
      if (!sp) continue;
      const lvl = getLevel(p, sp.level_id);
      if (!lvl) continue;
      const id = deviceKey(entry);
      const summary = deviceLiveSummary(entry);
      const mount = (sp.mount || null) as MountKind | null;
      const locSegs = entry.device.location ?? [];
      const hBand = effectiveHeightBand(entry, p);
      if (sc === "overview") {
        let renderX = sp.x_m;
        let renderY = sp.y_m;
        if (lvl.building_id) {
          if (lvl.ordinal !== ord) continue;
          const b = getBuilding(p, lvl.building_id);
          if (!b) continue;
          const sitePt = localToSite([sp.x_m, sp.y_m], b);
          renderX = sitePt[0];
          renderY = sitePt[1];
        }
        out.push({
          item: {
            id,
            label: entry.device.name || entry.device.id,
            kind: entry.device.classes[0] ?? "device",
            role: entry.device.classes[0] ?? "device",
            status: summary.active ? "up" : "unknown",
            level_id: "overview",
            x_m: renderX,
            y_m: renderY,
            z_m: sp.z_m ?? (hBand === "high" ? 2.2 : hBand === "mid" ? 1.3 : hBand === "low" ? 0.4 : null),
            mount,
            attrs: entry.device.attrs,
            location_path: locSegs.join("."),
            location_segments: locSegs,
          },
          meta: { id, entry, summary, localX: sp.x_m, localY: sp.y_m, levelId: sp.level_id, z_m: sp.z_m ?? null, heightBand: hBand },
        });
      } else {
        const cur = activeLevel();
        if (!cur || sp.level_id !== cur.id) continue;
        out.push({
          item: {
            id,
            label: entry.device.name || entry.device.id,
            kind: entry.device.classes[0] ?? "device",
            role: entry.device.classes[0] ?? "device",
            status: summary.active ? "up" : "unknown",
            level_id: cur.id,
            x_m: sp.x_m,
            y_m: sp.y_m,
            z_m: sp.z_m ?? (hBand === "high" ? 2.2 : hBand === "mid" ? 1.3 : hBand === "low" ? 0.4 : null),
            mount,
            attrs: entry.device.attrs,
            location_path: locSegs.join("."),
            location_segments: locSegs,
          },
          meta: { id, entry, summary, localX: sp.x_m, localY: sp.y_m, levelId: sp.level_id, z_m: sp.z_m ?? null, heightBand: hBand },
        });
      }
    }
    return out;
  });

  const stacks = createMemo<DeviceStack[]>(() => {
    const entries = placedOnView();
    const metaById = new Map(entries.map(e => [e.meta.id, e.meta]));
    const raw = clusterPlacedItems(
      entries.map(e => e.item),
      scope() === "overview" ? 0.95 : 0.45,
    );
    return raw.map(c => ({
      key: c.id,
      x_m: c.x_m,
      y_m: c.y_m,
      items: c.items.map(it => metaById.get(it.id)!).filter(Boolean),
    }));
  });

  const selectedStack = createMemo(() => {
    const key = selectedStackKey();
    if (!key) return null;
    return stacks().find(st => st.key === key || st.items.some(i => i.id === key)) ?? null;
  });

  const unplacedEntries = createMemo(() => filteredEntries().filter(e => !e.device.spatial));
  const totalPlacedCount = createMemo(() => allEntries().filter(e => !!e.device.spatial).length);

  // Data-driven SitePlan overlays (temperature heatmap, pulsing motion/presence icons, active light glow)
  const tempLegend = getHeatmapLegend("temperature", 16, 26, "°C");

  const activeOverlays = createMemo<SitePlanOverlay[]>(() => {
    const p = plan();
    if (!p) return [];
    const list: SitePlanOverlay[] = [];
    const hgt = heightFilter();

    if (tempHeatmap()) {
      const samples: Array<{ level_id: string; x_m: number; y_m: number; value: number }> = [];
      for (const entry of allEntries()) {
        const sp = entry.device.spatial;
        if (!sp) continue;
        if (hgt && effectiveHeightBand(entry, p) !== hgt) continue;
        const summary = deviceLiveSummary(entry);
        if (summary.temperature === undefined) continue;
        samples.push({ level_id: sp.level_id, x_m: sp.x_m, y_m: sp.y_m, value: summary.temperature });
      }
      if (samples.length) {
        list.push({
          kind: "heatmap",
          id: "chains-temp-heatmap",
          palette: "temperature",
          min: 16,
          max: 26,
          opacity: 0.58,
          samples,
          clipToFootprint: true,
        });
      }
    }

    if (lightsGlow()) {
      for (const entry of allEntries()) {
        const sp = entry.device.spatial;
        if (!sp) continue;
        const summary = deviceLiveSummary(entry);
        if (!summary.lightOn) continue;
        const frac = summary.dimFraction ?? 1;
        list.push({
          kind: "radius",
          id: `light-glow-${deviceKey(entry)}`,
          level_id: sp.level_id,
          x_m: sp.x_m,
          y_m: sp.y_m,
          radius_m: 1.5 + frac * 1.1,
          rings: [0.45, 0.78, 1.0],
          color: "#f59e0b",
          opacity: 0.22,
          clipToFootprint: true,
        });
      }
    }

    if (presenceOverlay()) {
      const seenZones = new Set<string>();
      for (const entry of allEntries()) {
        const sp = entry.device.spatial;
        if (!sp) continue;
        const summary = deviceLiveSummary(entry);
        if (!summary.motion) continue;
        const key = deviceKey(entry);
        list.push({
          kind: "point_effect",
          id: `motion-pulse-${key}`,
          level_id: sp.level_id,
          x_m: sp.x_m,
          y_m: sp.y_m,
          effect: "pulse_ring",
          color: "#e11d48",
          radius_m: scope() === "overview" ? 0.65 : 0.5,
        });
        const hits = resolveOverlappingZones(p, sp.level_id, sp.x_m, sp.y_m);
        const primaryZone = hits[0];
        if (primaryZone && !seenZones.has(primaryZone.zoneId)) {
          seenZones.add(primaryZone.zoneId);
          list.push({
            kind: "zone_badge",
            id: `presence-zone-${primaryZone.zoneId}`,
            zone_id: primaryZone.zoneId,
            icon: "person",
            label: "Motion",
            color: "#e11d48",
            bg: "#fff1f2",
            pulse: true,
          });
        }
      }
    }

    return list;
  });

  const baseSvg = createMemo(() => {
    const p = plan();
    if (!p) return "";
    return renderArchitecturalBaseSvg(p, {
      defsPrefix: "ch",
      scope: scope(),
      ordinal: ordinal(),
      levelId: activeLevel()?.id ?? null,
      showDimensions: showDimensions(),
      showZones: showZones(),
      showOnionSkin: showOnionSkin(),
      overlays: activeOverlays(),
    });
  });

  const pinRadius = () => (scope() === "overview" ? 0.34 : 0.25);

  function clientToSvg(clientX: number, clientY: number): [number, number] | null {
    if (!svgEl) return null;
    const rect = svgEl.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const v = view();
    const scale = Math.max(v.w / rect.width, v.h / rect.height);
    const renderedW = v.w / scale;
    const renderedH = v.h / scale;
    const offX = (rect.width - renderedW) / 2;
    const offY = (rect.height - renderedH) / 2;
    return [v.x + (clientX - rect.left - offX) * scale, v.y + (clientY - rect.top - offY) * scale];
  }

  function openPlacementModal(entry: DeviceEntry, levelId: string, x_m: number, y_m: number) {
    const p = plan();
    if (!p) return;
    const hits = resolveOverlappingZones(p, levelId, x_m, y_m);
    const overlapping = hits.map(h => ({
      id: h.zoneId,
      name: h.name,
      locationPath: h.segments,
      area: h.areaM2,
    }));
    const existingLoc = entry.device.location ?? [];
    const defaultZonePath = overlapping[0]?.locationPath ?? [];
    const existingAttrs = entry.device.attrs ?? {};
    const extraAttrs = Object.entries(existingAttrs)
      .filter(([k]) => k !== "height")
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => ({ key, value }));
    setPlaceError("");
    setPlaceModal({
      entry,
      levelId,
      x_m: Math.round(x_m * 100) / 100,
      y_m: Math.round(y_m * 100) / 100,
      z_m: entry.device.spatial?.z_m != null ? String(entry.device.spatial.z_m) : "",
      mount: entry.device.spatial?.mount ?? "",
      height: existingAttrs.height ?? "",
      extraAttrs,
      selectedZonePath: defaultZonePath,
      customLeaf: "",
      tags: (entry.device.tags ?? []).join(", "),
      keepLocation: overlapping.length === 0 && existingLoc.length > 0,
      overlapping,
    });
    setPlacingDevice(null);
  }

  function handleSvgClick(e: MouseEvent) {
    if (movedDuringPan) {
      movedDuringPan = false;
      return;
    }
    const target = e.target as Element | null;
    if (target?.closest("[data-device-pin]")) return;

    const p = plan();
    if (!p) return;

    const placing = placingDevice();
    if (placing && props.operator) {
      const svgPt = clientToSvg(e.clientX, e.clientY);
      if (!svgPt) return;
      if (scope() === "overview") {
        for (const b of p.buildings) {
          const local = siteToLocal(svgPt, b);
          const box = buildingBounds(b);
          if (local[0] >= box.minX - 0.5 && local[0] <= box.maxX + 0.5 && local[1] >= box.minY - 0.5 && local[1] <= box.maxY + 0.5) {
            const lvl = levelsForBuilding(p, b.id).find(l => l.ordinal === ordinal()) ?? levelsForBuilding(p, b.id)[0];
            if (lvl) {
              openPlacementModal(placing, lvl.id, local[0], local[1]);
              return;
            }
          }
        }
        const outdoor = p.levels.find(l => !l.building_id);
        if (outdoor) openPlacementModal(placing, outdoor.id, svgPt[0], svgPt[1]);
        return;
      }
      const lvl = activeLevel();
      if (lvl) openPlacementModal(placing, lvl.id, svgPt[0], svgPt[1]);
      return;
    }

    const openEl = target?.closest("[data-open-building]");
    if (openEl) {
      const bid = openEl.getAttribute("data-open-building");
      if (bid) {
        setScope(bid);
        setSelectedStackKey(null);
      }
      return;
    }

    setSelectedStackKey(null);
  }

  function handleWheel(e: WheelEvent) {
    e.preventDefault();
    const pt = clientToSvg(e.clientX, e.clientY);
    if (!pt) return;
    const factor = e.deltaY > 0 ? 1.15 : 0.87;
    const v = view();
    const nw = Math.max(2, Math.min(140, v.w * factor));
    const nh = (v.h / v.w) * nw;
    const rx = (pt[0] - v.x) / v.w;
    const ry = (pt[1] - v.y) / v.h;
    setView({ x: pt[0] - rx * nw, y: pt[1] - ry * nh, w: nw, h: nh });
  }

  function zoomBy(factor: number) {
    const v = view();
    const cx = v.x + v.w / 2;
    const cy = v.y + v.h / 2;
    const nw = Math.max(2, Math.min(140, v.w * factor));
    const nh = (v.h / v.w) * nw;
    setView({ x: cx - nw / 2, y: cy - nh / 2, w: nw, h: nh });
  }

  async function savePlacementModal(e: Event) {
    e.preventDefault();
    const modal = placeModal();
    if (!modal || savingPlace()) return;
    setSavingPlace(true);
    setPlaceError("");
    try {
      const zNum = modal.z_m.trim() === "" ? null : Number(modal.z_m.trim());
      if (zNum !== null && !Number.isFinite(zNum)) {
        setPlaceError("Height (z) must be a valid number in meters.");
        return;
      }
      const spatial: SpatialPlacement = {
        level_id: modal.levelId,
        x_m: modal.x_m,
        y_m: modal.y_m,
        ...(zNum !== null ? { z_m: zNum } : {}),
        ...(modal.mount ? { mount: modal.mount } : {}),
      };
      const body: Record<string, unknown> = { spatial };
      if (!modal.keepLocation) {
        const extra = modal.customLeaf
          .split(/[./]/)
          .map(s => s.trim())
          .filter(Boolean);
        const loc = [...modal.selectedZonePath, ...extra];
        if (loc.length > 0) body.location = loc;
      }
      const tags = modal.tags
        .split(",")
        .map(s => s.trim())
        .filter(Boolean);
      const origTags = modal.entry.device.tags ?? [];
      if (JSON.stringify(tags) !== JSON.stringify(origTags)) {
        body.tags = tags;
      }
      // Build sparse attrs: omit blank height and blank key/value rows
      const nextAttrs: Record<string, string> = {};
      if (modal.height.trim()) nextAttrs.height = modal.height.trim();
      for (const row of modal.extraAttrs) {
        const k = row.key.trim();
        const v = row.value.trim();
        if (k && v) nextAttrs[k] = v;
      }
      const origAttrs = modal.entry.device.attrs ?? {};
      if (JSON.stringify(nextAttrs) !== JSON.stringify(origAttrs)) {
        body.attrs = nextAttrs;
      }
      await props.api(
        `/devices/${encodeURIComponent(modal.entry.service_id)}/${encodeURIComponent(modal.entry.device.id)}/placement`,
        jsonBody("PATCH", body),
      );
      setPlaceModal(null);
      setSelectedStackKey(deviceKey(modal.entry));
      props.refreshCatalog();
    } catch (err) {
      setPlaceError((err as Error).message);
    } finally {
      setSavingPlace(false);
    }
  }

  async function removeFromMap(entry: DeviceEntry) {
    try {
      await props.api(
        `/devices/${encodeURIComponent(entry.service_id)}/${encodeURIComponent(entry.device.id)}/placement`,
        jsonBody("PATCH", { spatial: null }),
      );
      setSelectedStackKey(null);
      props.refreshCatalog();
    } catch (err) {
      setLoadError((err as Error).message);
    }
  }

  async function syncLocationToZone(entry: DeviceEntry, zonePath: string[]) {
    try {
      await props.api(
        `/devices/${encodeURIComponent(entry.service_id)}/${encodeURIComponent(entry.device.id)}/placement`,
        jsonBody("PATCH", { location: zonePath }),
      );
      props.refreshCatalog();
    } catch (err) {
      setLoadError((err as Error).message);
    }
  }

  function driftZoneFor(entry: DeviceEntry): string[] | null {
    const p = plan();
    const sp = entry.device.spatial;
    if (!p || !sp) return null;
    const hits = resolveOverlappingZones(p, sp.level_id, sp.x_m, sp.y_m);
    if (!hits.length) return null;
    const loc = entry.device.location ?? [];
    const matchesAny = hits.some(h => h.segments.every((seg, i) => loc[i] === seg));
    return matchesAny ? null : hits[0].segments;
  }

  const clearFilters = () => {
    setSearch("");
    setClassFilter("");
    setTagFilter("");
    setServiceFilter("");
    setHeightFilter("");
    setOnlyActive(false);
  };

  const hasActiveFilters = () => !!(search().trim() || classFilter() || tagFilter() || serviceFilter() || heightFilter() || onlyActive());

  return (
    <div class="fp-page">
      <Heading
        title={plan()?.name ?? "Floor Plan"}
        subtitle={
          plan()
            ? `${totalPlacedCount()} of ${allEntries().length} devices placed · rev ${siteplan()?.revision ?? 0}${siteplan()?.plan_id ? ` · ${siteplan()?.plan_id}` : ""}`
            : "Shared property floor plan with live device overlay"
        }
      >
        <Show when={props.operator && siteplan()?.upstream_configured}>
          <Button disabled={syncing()} onClick={() => void fetchPlan(true)}>
            {syncing() ? "Syncing…" : "Sync map"}
          </Button>
        </Show>
        <Show when={props.operator && siteplan()?.editor_url}>
          <a class="button" href={siteplan()!.editor_url} target="_blank" rel="noopener noreferrer">
            Edit map ↗
          </a>
        </Show>
        <Show when={props.operator && !siteplan()?.upstream_configured}>
          <label class="button fp-file-btn">
            Import JSON
            <input
              type="file"
              accept="application/json,.json"
              class="sr-only"
              onChange={e => {
                const f = e.currentTarget.files?.[0];
                if (f) void importJsonFile(f);
                e.currentTarget.value = "";
              }}
            />
          </label>
        </Show>
        <Button onClick={() => setDrawerOpen(!drawerOpen())}>{drawerOpen() ? "Hide list" : "Show list"}</Button>
      </Heading>

      <Show when={loadError()}>
        <p class="notice" role="alert">
          {loadError()}
        </p>
      </Show>
      <Show when={siteplan()?.stale}>
        <p class="notice" role="status">
          Showing cached floor plan (central siteplan service unreachable: {siteplan()?.error})
        </p>
      </Show>

      <Show
        when={!loading()}
        fallback={
          <div class="panel">
            <Empty title="Loading floor plan…" />
          </div>
        }
      >
        <Show
          when={plan()}
          fallback={
            <div class="panel fp-empty-panel">
              <Empty title="No floor plan loaded yet">
                {props.operator
                  ? siteplan()?.upstream_configured
                    ? "Create a default plan in SitePlan Studio, then click Sync map."
                    : "Configure CHAINS_SITEPLAN_URL or import a siteplan.v1 JSON file to get started."
                  : "Ask an operator to publish a property floor plan."}
              </Empty>
            </div>
          }
        >
          {p => (
            <>
              {/* Filter Bar */}
              <section class="panel fp-filter-bar" aria-label="Floor plan filters">
                <div class="fp-filter-row">
                  <label class="field fp-filter-search">
                    <span>Search / location</span>
                    <input
                      type="search"
                      placeholder="Lamp, sensor, **.living_room.**"
                      value={search()}
                      onInput={e => setSearch(e.currentTarget.value)}
                    />
                  </label>
                  <label class="field">
                    <span>Class</span>
                    <select value={classFilter()} onChange={e => setClassFilter(e.currentTarget.value)}>
                      <option value="">All classes</option>
                      <For each={availableClasses()}>{cls => <option value={cls}>{cls}</option>}</For>
                    </select>
                  </label>
                  <label class="field">
                    <span>Tag</span>
                    <select value={tagFilter()} onChange={e => setTagFilter(e.currentTarget.value)}>
                      <option value="">All tags</option>
                      <For each={availableTags()}>{tag => <option value={tag}>{tag}</option>}</For>
                    </select>
                  </label>
                  <label class="field">
                    <span>Service</span>
                    <select value={serviceFilter()} onChange={e => setServiceFilter(e.currentTarget.value)}>
                      <option value="">All services</option>
                      <For each={availableServices()}>{([id, name]) => <option value={id}>{name}</option>}</For>
                    </select>
                  </label>
                </div>

                <div class="fp-filter-pills">
                  <div class="fp-pill-group">
                    <button
                      type="button"
                      class={classFilter() === "" ? "fp-pill active" : "fp-pill"}
                      onClick={() => setClassFilter("")}
                    >
                      All ({allEntries().length})
                    </button>
                    <For each={availableClasses().slice(0, 6)}>
                      {cls => (
                        <button
                          type="button"
                          class={classFilter() === cls ? "fp-pill active" : "fp-pill"}
                          onClick={() => setClassFilter(classFilter() === cls ? "" : cls)}
                        >
                          {cls}
                        </button>
                      )}
                    </For>
                  </div>

                  <div class="fp-pill-group" aria-label="Filter by vertical height">
                    <button
                      type="button"
                      class={heightFilter() === "" ? "fp-pill active" : "fp-pill"}
                      onClick={() => setHeightFilter("")}
                    >
                      Any height
                    </button>
                    <For each={HEIGHT_BANDS}>
                      {band => (
                        <button
                          type="button"
                          class={heightFilter() === band ? "fp-pill active" : "fp-pill"}
                          onClick={() => setHeightFilter(heightFilter() === band ? "" : band)}
                        >
                          {band[0].toUpperCase() + band.slice(1)}
                        </button>
                      )}
                    </For>
                  </div>

                  <div class="fp-toggles" aria-label="Floor plan overlays">
                    <label class="check">
                      <input type="checkbox" checked={tempHeatmap()} onChange={e => setTempHeatmap(e.currentTarget.checked)} />
                      Temp map
                    </label>
                    <label class="check">
                      <input type="checkbox" checked={presenceOverlay()} onChange={e => setPresenceOverlay(e.currentTarget.checked)} />
                      Presence
                    </label>
                    <label class="check">
                      <input type="checkbox" checked={lightsGlow()} onChange={e => setLightsGlow(e.currentTarget.checked)} />
                      Lights glow
                    </label>
                    <label class="check">
                      <input type="checkbox" checked={showValues()} onChange={e => setShowValues(e.currentTarget.checked)} />
                      Pin labels
                    </label>
                    <label class="check">
                      <input type="checkbox" checked={onlyActive()} onChange={e => setOnlyActive(e.currentTarget.checked)} />
                      Only active/ON
                    </label>
                    <Show when={hasActiveFilters()}>
                      <button type="button" class="quiet" onClick={clearFilters}>
                        Reset filters
                      </button>
                    </Show>
                  </div>
                </div>
              </section>

              {/* Scope & Floor Toolbar */}
              <div class="fp-nav-bar">
                <div class="fp-pill-group" role="tablist" aria-label="Building scope">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={scope() === "overview" ? "true" : "false"}
                    class={scope() === "overview" ? "fp-pill active" : "fp-pill"}
                    onClick={() => {
                      setScope("overview");
                      setSelectedStackKey(null);
                    }}
                  >
                    Property overview
                  </button>
                  <For each={p().buildings}>
                    {b => (
                      <button
                        type="button"
                        role="tab"
                        aria-selected={scope() === b.id ? "true" : "false"}
                        class={scope() === b.id ? "fp-pill active" : "fp-pill"}
                        onClick={() => {
                          setScope(b.id);
                          setSelectedStackKey(null);
                        }}
                      >
                        {b.name}
                      </button>
                    )}
                  </For>
                </div>

                <div class="fp-pill-group" role="tablist" aria-label="Floor level">
                  <For each={ordinals()}>
                    {ord => (
                      <button
                        type="button"
                        role="tab"
                        aria-selected={ordinal() === ord ? "true" : "false"}
                        class={ordinal() === ord ? "fp-pill active" : "fp-pill"}
                        onClick={() => {
                          setOrdinal(ord);
                          setSelectedStackKey(null);
                        }}
                      >
                        {floorLabel(ord)}
                      </button>
                    )}
                  </For>
                </div>

                <div class="fp-toggles">
                  <label class="check">
                    <input type="checkbox" checked={showZones()} onChange={e => setShowZones(e.currentTarget.checked)} />
                    Zones
                  </label>
                  <label class="check">
                    <input
                      type="checkbox"
                      checked={showDimensions()}
                      onChange={e => setShowDimensions(e.currentTarget.checked)}
                    />
                    Dimensions
                  </label>
                  <label class="check">
                    <input
                      type="checkbox"
                      checked={showOnionSkin()}
                      onChange={e => setShowOnionSkin(e.currentTarget.checked)}
                    />
                    Below floor
                  </label>
                </div>
              </div>

              <Show when={placingDevice()}>
                {dev => (
                  <div class="fp-place-banner" role="status">
                    <span>
                      Click on the floor plan to place <strong>{dev().device.name || dev().device.id}</strong>
                    </span>
                    <Button onClick={() => setPlacingDevice(null)}>Cancel</Button>
                  </div>
                )}
              </Show>

              {/* Main Stage + Optional Device Drawer */}
              <div class={drawerOpen() ? "fp-workspace" : "fp-workspace fp-workspace-full"}>
                <div class="panel fp-stage-wrap">
                  <svg
                    ref={svgEl}
                    class={placingDevice() ? "fp-svg fp-svg-placing" : "fp-svg"}
                    viewBox={`${view().x} ${view().y} ${view().w} ${view().h}`}
                    role="application"
                    aria-label={`${p().name} floor plan`}
                    onWheel={handleWheel}
                    onClick={handleSvgClick}
                    onPointerDown={e => {
                      if (e.button !== 0 || placingDevice()) return;
                      if ((e.target as Element | null)?.closest("[data-device-pin],[data-open-building]")) return;
                      movedDuringPan = false;
                      panState = { startClient: [e.clientX, e.clientY], startView: { x: view().x, y: view().y } };
                      (e.currentTarget as Element).setPointerCapture(e.pointerId);
                    }}
                    onPointerMove={e => {
                      if (!panState || !svgEl) return;
                      const dx = e.clientX - panState.startClient[0];
                      const dy = e.clientY - panState.startClient[1];
                      if (Math.hypot(dx, dy) > 4) movedDuringPan = true;
                      const rect = svgEl.getBoundingClientRect();
                      const scale = Math.max(view().w / rect.width, view().h / rect.height);
                      setView({
                        ...view(),
                        x: panState.startView.x - dx * scale,
                        y: panState.startView.y - dy * scale,
                      });
                    }}
                    onPointerUp={() => {
                      panState = null;
                    }}
                  >
                    <defs innerHTML={renderArchitecturalDefs("ch")} />
                    <rect x={view().x - 40} y={view().y - 40} width={view().w + 80} height={view().h + 80} fill="#f9f9f5" />
                    <rect
                      x={-10}
                      y={-10}
                      width={p().site.width_m + 30}
                      height={p().site.height_m + 30}
                      fill="url(#ch-grid-lg)"
                    />
                    <g innerHTML={baseSvg()} />

                    {/* Live Device Pins Overlay */}
                    <g class="fp-device-layer">
                      <For each={stacks()}>
                        {stack => {
                          const r = () => pinRadius();
                          const single = () => stack.items.length === 1;
                          const primary = () => stack.items[0];
                          const anyActive = () => stack.items.some(i => i.summary.active);
                          const isSelected = () => selectedStack()?.key === stack.key;
                          const fill = () => (single() ? primary().summary.color : anyActive() ? "#d97706" : "#5145cc");
                          const labelText = () => {
                            if (!single()) return `${stack.items.length} devices`;
                            const name = primary().entry.device.name || primary().entry.device.id;
                            const ht = heightTag(primary().heightBand);
                            const badge = showValues() ? primary().summary.badge : "";
                            const prefix = ht ? `[${ht}] ` : "";
                            return badge ? `${prefix}${name} · ${badge}` : `${prefix}${name}`;
                          };
                          const verticalRows = () => {
                            if (single() || stack.items.length > 4) return null;
                            const hasVertical = stack.items.some(i => i.heightBand !== null || i.z_m !== null);
                            if (!hasVertical) return null;
                            return stack.items.map(i => {
                              const tag = heightTag(i.heightBand) || (i.z_m != null ? `${i.z_m.toFixed(1)}m` : "•");
                              const val = showValues() && i.summary.badge ? i.summary.badge : (i.entry.device.name || i.entry.device.id).slice(0, 12);
                              return `${tag} · ${val}`;
                            });
                          };
                          const pillFont = () => (scope() === "overview" ? 0.34 : 0.25);
                          const pillW = () => {
                            const rows = verticalRows();
                            const maxLen = rows ? Math.max(...rows.map(s => s.length)) : labelText().length;
                            return Math.max(1.2, maxLen * pillFont() * 0.58 + 0.45);
                          };
                          const pillH = () => pillFont() * 1.65;
                          const pillY = () => r() + 0.12;
                          return (
                            <g
                              data-device-pin={stack.key}
                              class="fp-pin"
                              transform={`translate(${stack.x_m} ${stack.y_m})`}
                              tabindex={0}
                              role="button"
                              aria-label={labelText()}
                              onClick={e => {
                                e.stopPropagation();
                                setSelectedStackKey(stack.key);
                              }}
                              onKeyDown={e => {
                                if (e.key === "Enter" || e.key === " ") {
                                  e.preventDefault();
                                  setSelectedStackKey(stack.key);
                                }
                              }}
                            >
                              <Show when={anyActive() || isSelected()}>
                                <circle
                                  cx={0}
                                  cy={0}
                                  r={r() * 1.65}
                                  fill={fill()}
                                  opacity={isSelected() ? 0.3 : 0.18}
                                />
                              </Show>
                              <circle
                                cx={0}
                                cy={0}
                                r={r()}
                                fill={fill()}
                                stroke={isSelected() ? "#151621" : "#ffffff"}
                                stroke-width={isSelected() ? r() * 0.34 : r() * 0.24}
                              />
                              <Show
                                when={!single()}
                                fallback={
                                  <circle cx={0} cy={0} r={r() * 0.35} fill="#ffffff" opacity={anyActive() ? 1 : 0.75} />
                                }
                              >
                                <text
                                  x={0}
                                  y={r() * 0.34}
                                  text-anchor="middle"
                                  font-size={String(r() * 1.05)}
                                  font-weight="700"
                                  fill="#ffffff"
                                >
                                  {stack.items.length}
                                </text>
                              </Show>
                              <Show when={showValues() || isSelected()}>
                                <Show
                                  when={verticalRows()}
                                  fallback={
                                    <g pointer-events="none">
                                      <rect
                                        x={-pillW() / 2}
                                        y={pillY()}
                                        width={pillW()}
                                        height={pillH()}
                                        rx={pillH() / 2}
                                        fill="#ffffff"
                                        fill-opacity="0.94"
                                        stroke={isSelected() ? "#151621" : "#cbd5e1"}
                                        stroke-width={0.04}
                                      />
                                      <text
                                        x={0}
                                        y={pillY() + pillH() * 0.71}
                                        text-anchor="middle"
                                        font-size={String(pillFont())}
                                        font-weight="600"
                                        fill="#1e293b"
                                      >
                                        {labelText()}
                                      </text>
                                    </g>
                                  }
                                >
                                  {rows => {
                                    const rowH = () => pillFont() * 1.38;
                                    const boxH = () => rows().length * rowH() + pillFont() * 0.45;
                                    return (
                                      <g pointer-events="none">
                                        <rect
                                          x={-pillW() / 2}
                                          y={pillY()}
                                          width={pillW()}
                                          height={boxH()}
                                          rx={pillFont() * 0.55}
                                          fill="#ffffff"
                                          fill-opacity="0.96"
                                          stroke={isSelected() ? "#151621" : "#cbd5e1"}
                                          stroke-width={0.045}
                                        />
                                        <For each={rows()}>
                                          {(line, idx) => (
                                            <text
                                              x={0}
                                              y={pillY() + pillFont() * 0.28 + (idx() + 0.74) * rowH()}
                                              text-anchor="middle"
                                              font-size={String(pillFont() * 0.94)}
                                              font-weight="600"
                                              fill="#1e293b"
                                            >
                                              {line}
                                            </text>
                                          )}
                                        </For>
                                      </g>
                                    );
                                  }}
                                </Show>
                              </Show>
                            </g>
                          );
                        }}
                      </For>
                    </g>
                  </svg>

                  {/* Zoom & Fit Controls */}
                  <div class="fp-zoom-controls">
                    <button type="button" class="button" aria-label="Zoom in" onClick={() => zoomBy(0.8)}>
                      +
                    </button>
                    <button type="button" class="button" aria-label="Zoom out" onClick={() => zoomBy(1.25)}>
                      −
                    </button>
                    <button type="button" class="button" onClick={() => fitView(plan(), scope(), ordinal())}>
                      Fit
                    </button>
                  </div>

                  {/* Compass, Scale Bar & Optional Thermal Legend */}
                  <div class="fp-scale-badge" aria-hidden="true">
                    <span>N ↑</span>
                    <span>{placedOnView().length} shown</span>
                    <Show when={tempHeatmap()}>
                      <span class="fp-heat-legend">
                        <span>{tempLegend.ticks[0]}</span>
                        <span class="fp-heat-legend-bar" />
                        <span>{tempLegend.ticks[2]}</span>
                      </span>
                    </Show>
                  </div>

                  {/* Selected Device / Stack Popover */}
                  <Show when={selectedStack()}>
                    {stack => (
                      <aside class="panel fp-popover" aria-label="Selected device details">
                        <div class="fp-popover-head">
                          <div>
                            <strong>
                              {stack().items.length === 1
                                ? stack().items[0].entry.device.name || stack().items[0].entry.device.id
                                : `${stack().items.length} co-located devices`}
                            </strong>
                            <small>
                              ({stack().items[0].localX.toFixed(1)}m, {stack().items[0].localY.toFixed(1)}m)
                            </small>
                          </div>
                          <button type="button" class="quiet" onClick={() => setSelectedStackKey(null)}>
                            Close
                          </button>
                        </div>

                        <div class="fp-popover-list">
                          <For each={stack().items}>
                            {item => {
                              const drift = () => driftZoneFor(item.entry);
                              return (
                                <div class="fp-popover-item">
                                  <Show when={item.z_m != null || item.entry.device.spatial?.mount || Object.keys(item.entry.device.attrs ?? {}).length > 0}>
                                    <div class="fp-elev-row">
                                      <Show when={item.z_m != null}>
                                        <span class="badge">z = {item.z_m!.toFixed(2)}m</span>
                                      </Show>
                                      <Show when={item.entry.device.spatial?.mount}>
                                        <span class="badge">{item.entry.device.spatial!.mount}</span>
                                      </Show>
                                      <For each={Object.entries(item.entry.device.attrs ?? {}).sort(([a], [b]) => a.localeCompare(b))}>
                                        {([k, v]) => <span class="badge state">{k}: {v}</span>}
                                      </For>
                                    </div>
                                  </Show>
                                  <DeviceCard entry={item.entry} actions={props.actions} />
                                  <Show when={props.operator && drift()}>
                                    {zonePath => (
                                      <div class="fp-drift-note">
                                        <small>Zone at pin: {zonePath().join(" / ")}</small>
                                        <button
                                          type="button"
                                          class="quiet"
                                          onClick={() => void syncLocationToZone(item.entry, zonePath())}
                                        >
                                          Sync location
                                        </button>
                                      </div>
                                    )}
                                  </Show>
                                  <Show when={props.operator}>
                                    <div class="fp-popover-actions">
                                      <Button
                                        onClick={() =>
                                          openPlacementModal(item.entry, item.levelId, item.localX, item.localY)
                                        }
                                      >
                                        Edit coords
                                      </Button>
                                      <Button
                                        onClick={() => {
                                          setSelectedStackKey(null);
                                          setPlacingDevice(item.entry);
                                        }}
                                      >
                                        Move pin
                                      </Button>
                                      <button
                                        type="button"
                                        class="quiet"
                                        onClick={() => void removeFromMap(item.entry)}
                                      >
                                        Remove from map
                                      </button>
                                    </div>
                                  </Show>
                                </div>
                              );
                            }}
                          </For>
                        </div>
                      </aside>
                    )}
                  </Show>
                </div>

                {/* Right-hand Device Drawer */}
                <Show when={drawerOpen()}>
                  <aside class="panel fp-drawer" aria-label="Floor plan devices">
                    <div class="fp-drawer-section">
                      <h2>On this view ({placedOnView().length})</h2>
                      <Show
                        when={placedOnView().length > 0}
                        fallback={<small>No matching devices placed on this floor.</small>}
                      >
                        <ul class="fp-device-list">
                          <For each={placedOnView()}>
                            {({ meta }) => (
                              <li>
                                <button
                                  type="button"
                                  class={
                                    selectedStack()?.items.some(i => i.id === meta.id)
                                      ? "tree-link fp-device-row active"
                                      : "tree-link fp-device-row"
                                  }
                                  onClick={() => setSelectedStackKey(meta.id)}
                                >
                                  <span class="fp-device-name">{meta.entry.device.name || meta.entry.device.id}</span>
                                  <Show when={meta.summary.badge}>
                                    <span class={meta.summary.active ? "badge rule" : "badge"}>
                                      {meta.summary.badge}
                                    </span>
                                  </Show>
                                </button>
                              </li>
                            )}
                          </For>
                        </ul>
                      </Show>
                    </div>

                    <div class="fp-drawer-section">
                      <h2>Unplaced ({unplacedEntries().length})</h2>
                      <Show
                        when={unplacedEntries().length > 0}
                        fallback={<small>All matching devices are placed on the floor plan.</small>}
                      >
                        <ul class="fp-device-list">
                          <For each={unplacedEntries()}>
                            {entry => (
                              <li class="fp-unplaced-row">
                                <div>
                                  <div class="fp-device-name">{entry.device.name || entry.device.id}</div>
                                  <small>{entry.device.location?.join(" / ") || entry.service_name}</small>
                                </div>
                                <Show when={props.operator}>
                                  <Button
                                    primary={Boolean(placingDevice() && deviceKey(placingDevice()!) === deviceKey(entry))}
                                    onClick={() => {
                                      setSelectedStackKey(null);
                                      setPlacingDevice(entry);
                                    }}
                                  >
                                    Place
                                  </Button>
                                </Show>
                              </li>
                            )}
                          </For>
                        </ul>
                      </Show>
                    </div>
                  </aside>
                </Show>
              </div>
            </>
          )}
        </Show>
      </Show>

      {/* Operator Placement Modal */}
      <Show when={placeModal()}>
        {modal => (
          <div class="fp-modal-backdrop" role="dialog" aria-modal="true" aria-label="Place device on floor plan">
            <form class="panel fp-modal" onSubmit={e => void savePlacementModal(e)}>
              <div class="fp-popover-head">
                <div>
                  <h2>Place {modal().entry.device.name || modal().entry.device.id}</h2>
                  <small>
                    Level: {modal().levelId} · ({modal().x_m.toFixed(2)}m, {modal().y_m.toFixed(2)}m)
                  </small>
                </div>
                <button type="button" class="quiet" onClick={() => setPlaceModal(null)}>
                  Close
                </button>
              </div>

              <Show when={modal().overlapping.length > 0}>
                <fieldset class="fp-zone-choices">
                  <legend>Zone at pin ({modal().overlapping.length} matching)</legend>
                  <For each={modal().overlapping}>
                    {z => {
                      const selected = () =>
                        !modal().keepLocation && JSON.stringify(modal().selectedZonePath) === JSON.stringify(z.locationPath);
                      return (
                        <label class="fp-zone-radio">
                          <input
                            type="radio"
                            name="zoneChoice"
                            checked={selected()}
                            onChange={() =>
                              setPlaceModal({ ...modal(), selectedZonePath: z.locationPath, keepLocation: false })
                            }
                          />
                          <span>
                            <strong>{z.name}</strong> <small class="mono">{z.locationPath.join(".")}</small>
                          </span>
                        </label>
                      );
                    }}
                  </For>
                  <Show when={(modal().entry.device.location ?? []).length > 0}>
                    <label class="fp-zone-radio">
                      <input
                        type="radio"
                        name="zoneChoice"
                        checked={modal().keepLocation}
                        onChange={() => setPlaceModal({ ...modal(), keepLocation: true })}
                      />
                      <span>
                        Keep current location{" "}
                        <small class="mono">{modal().entry.device.location!.join(".")}</small>
                      </span>
                    </label>
                  </Show>
                </fieldset>
              </Show>

              <Show when={!modal().keepLocation}>
                <label class="field">
                  <span>Custom leaf segments (optional, dot-separated)</span>
                  <input
                    value={modal().customLeaf}
                    placeholder="e.g. shelf.top"
                    onInput={e => setPlaceModal({ ...modal(), customLeaf: e.currentTarget.value })}
                  />
                </label>
              </Show>

              <div class="fp-modal-grid">
                <label class="field">
                  <span>Height z (m)</span>
                  <input
                    type="number"
                    step="0.1"
                    value={modal().z_m}
                    placeholder="e.g. 2.4"
                    onInput={e => setPlaceModal({ ...modal(), z_m: e.currentTarget.value })}
                  />
                </label>
                <label class="field">
                  <span>Mount</span>
                  <select
                    value={modal().mount}
                    onChange={e => setPlaceModal({ ...modal(), mount: e.currentTarget.value })}
                  >
                    <For each={MOUNTS}>
                      {m => <option value={m}>{m || "Unspecified"}</option>}
                    </For>
                  </select>
                </label>
              </div>

              <div class="field">
                <span>Vertical band (optional — omitted if blank)</span>
                <div class="fp-pill-group">
                  <button
                    type="button"
                    class={modal().height === "" ? "fp-pill active" : "fp-pill"}
                    onClick={() => setPlaceModal({ ...modal(), height: "" })}
                  >
                    None
                  </button>
                  <For each={HEIGHT_BANDS}>
                    {b => (
                      <button
                        type="button"
                        class={modal().height === b ? "fp-pill active" : "fp-pill"}
                        onClick={() => setPlaceModal({ ...modal(), height: b })}
                      >
                        {b[0].toUpperCase() + b.slice(1)}
                      </button>
                    )}
                  </For>
                  <Show when={modal().z_m.trim() !== ""}>
                    <button
                      type="button"
                      class="quiet"
                      onClick={() => {
                        const lvl = plan() ? getLevel(plan()!, modal().levelId) : undefined;
                        const band = deriveHeightBand(Number(modal().z_m), lvl?.ceiling_height_m);
                        if (band) setPlaceModal({ ...modal(), height: band });
                      }}
                    >
                      Auto from z
                    </button>
                  </Show>
                </div>
              </div>

              <div class="fp-attrs-editor">
                <div class="fp-popover-head">
                  <span>Placement attributes (optional)</span>
                  <button
                    type="button"
                    class="quiet"
                    onClick={() =>
                      setPlaceModal({
                        ...modal(),
                        extraAttrs: [...modal().extraAttrs, { key: "", value: "" }],
                      })
                    }
                  >
                    + Add attribute
                  </button>
                </div>
                <For each={modal().extraAttrs}>
                  {(row, idx) => (
                    <div class="fp-attr-row">
                      <input
                        placeholder="key (e.g. facing)"
                        value={row.key}
                        onInput={e => {
                          const next = modal().extraAttrs.map((r, i) =>
                            i === idx() ? { ...r, key: e.currentTarget.value } : r,
                          );
                          setPlaceModal({ ...modal(), extraAttrs: next });
                        }}
                      />
                      <input
                        placeholder="value (e.g. south)"
                        value={row.value}
                        onInput={e => {
                          const next = modal().extraAttrs.map((r, i) =>
                            i === idx() ? { ...r, value: e.currentTarget.value } : r,
                          );
                          setPlaceModal({ ...modal(), extraAttrs: next });
                        }}
                      />
                      <button
                        type="button"
                        class="quiet"
                        aria-label="Remove attribute"
                        onClick={() =>
                          setPlaceModal({
                            ...modal(),
                            extraAttrs: modal().extraAttrs.filter((_, i) => i !== idx()),
                          })
                        }
                      >
                        ×
                      </button>
                    </div>
                  )}
                </For>
              </div>

              <label class="field">
                <span>Tags (comma-separated)</span>
                <input
                  value={modal().tags}
                  placeholder="ambient, guest"
                  onInput={e => setPlaceModal({ ...modal(), tags: e.currentTarget.value })}
                />
              </label>

              <Show when={placeError()}>
                <p class="notice" role="alert">
                  {placeError()}
                </p>
              </Show>

              <div class="toolbar">
                <Button primary type="submit" disabled={savingPlace()}>
                  {savingPlace() ? "Saving…" : "Save placement"}
                </Button>
                <Button onClick={() => setPlaceModal(null)}>Cancel</Button>
              </div>
            </form>
          </div>
        )}
      </Show>
    </div>
  );
}
