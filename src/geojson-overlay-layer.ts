import * as L from 'leaflet';
import { formatDate, type FrontendLocaleData, type HomeAssistant } from 'custom-card-helpers';
import { sharedCanvasRenderer } from './shared-canvas-renderer';
import { escapeHtml } from './string-utils';
import { DATA_TIMEOUT_MS, withTimeout } from './fetch-timeout';
import { refreshOverrideMs } from './refresh-override';

export interface GeoJsonOverlaySource {
  id: string;
  name: string;
  /** URL that answers with a GeoJSON FeatureCollection. Set this or `entity`, not both. */
  url?: string;
  /** Entity whose `features` attribute holds GeoJSON Features. The card makes no request for it. */
  entity?: string;
  /** Optional Material Design Icon for this source's layer-toggle button. */
  icon?: string;
  /** External GeoJSON sources are opt-in so an added config never fetches unexpectedly. */
  enabled?: boolean;
  color?: string;
  color_property?: string;
  color_map?: Record<string, string>;
  fallback_color?: string;
  popup_fields?: string[];
  date_properties?: string[];
  attribution?: string;
  /** Minutes between refresh attempts; omitted means fetch once per layer lifetime. */
  refresh_minutes?: number;
  /** [west, south, east, north] in WGS84; hide and skip requests outside it. */
  bounds?: [number, number, number, number];
  /** Do not render or fetch until the map reaches this Leaflet zoom level. */
  min_zoom?: number;
}

const DEFAULT_COLOR = '#3388ff';
const DEFAULT_WEIGHT = 3;
const MAX_WEIGHT = 20;
/** The NWS alerts layer's default, so a filled polygon does not hide the radar. */
const DEFAULT_FILL_OPACITY = 0.25;
/** A small circle needs a stronger fill than an area to be seen. */
const DEFAULT_POINT_FILL_OPACITY = 0.6;
const POINT_RADIUS = 6;
const DASH_PATTERN = '6 6';
const MAX_LABEL_CHARS = 80;
const MAX_POPUP_CHARS = 500;
// A hex colour, a colour name, or rgb()/rgba()/hsl()/hsla() with plain
// numbers. A canvas ignores a colour it cannot read and keeps the one of the
// shape drawn before it, so an unreadable value must never reach it.
const CSS_COLOR = /^(#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})|[a-z]{3,30}|(rgb|hsl)a?\([0-9.,%\s/deg]+\))$/i;
// CSS accepts these words for a colour, but a canvas cannot read them.
const CSS_WIDE_KEYWORD = /^(inherit|initial|unset|revert)$/i;

/**
 * The feature properties that style a feature, in the order they are read.
 * Every other property is data: it is shown only when `popup_fields` names it.
 */
export const FEATURE_STYLE_KEYS = [
  'stroke', 'fill', 'opacity', 'fill_opacity', 'weight', 'dash', 'label', 'rank', 'popup',
] as const;

type FeatureStyleValues = Partial<Record<typeof FEATURE_STYLE_KEYS[number], unknown>>;

const MIN_REFRESH_MS = 60_000;
/** Maximum features accepted from one URL response; larger data stays behind a purpose-built API. */
export const MAX_URL_FEATURES = 1000;
/** Most entries an entity's `features` list may hold; a longer list is refused. */
export const MAX_ENTITY_FEATURES = 1000;
/** Most characters the `features` list may take as JSON; a larger list is refused. */
export const MAX_ENTITY_JSON_LENGTH = 256 * 1024;
const cachedFeatures = new Map<string, GeoJSON.Feature[]>();
// The card asks for its sources on each render, so a duplicate id is
// reported once per page session, not once per call.
const warnedDuplicateIds = new Set<string>();

/** Test-only escape hatch for the process-wide source cache. */
export function _resetGeoJsonOverlayCacheForTests(): void {
  cachedFeatures.clear();
  warnedDuplicateIds.clear();
}

/**
 * Sources that the dashboard author deliberately enabled. Only the first
 * enabled source with a given id is kept; a later one gets one warning.
 */
export function enabledGeoJsonSources(sources: GeoJsonOverlaySource[] | undefined): GeoJsonOverlaySource[] {
  const ids = new Set<string>();
  return (sources ?? []).filter((source) => {
    if (source.enabled !== true || !hasOneOrigin(source)) return false;
    if (ids.has(source.id)) {
      warnDuplicateId(source.id);
      return false;
    }
    ids.add(source.id);
    return true;
  });
}

function warnDuplicateId(id: string): void {
  if (warnedDuplicateIds.has(id)) return;
  warnedDuplicateIds.add(id);
  console.warn(`GeoJSON overlay "${id}": another enabled source has the same id; only the first one is drawn`);
}

function hasOneOrigin(source: GeoJsonOverlaySource): boolean {
  const hasUrl = typeof source.url === 'string' && source.url !== '';
  const hasEntity = typeof source.entity === 'string' && source.entity !== '';
  return hasUrl !== hasEntity;
}

/** An entity's `features` read: the drawable features, or why the whole list was refused. */
export type EntityFeaturesRead =
  | { ok: true; features: GeoJSON.Feature[] }
  | { ok: false; reason: string };

/**
 * The drawable features on an entity's `features` attribute. A list that is not
 * an array, has more than MAX_ENTITY_FEATURES entries or is longer than
 * MAX_ENTITY_JSON_LENGTH as JSON is refused as a whole, so the layer can
 * keep its last good data. Inside an accepted list, an entry the layer cannot
 * draw is left out alone. A missing entity, or one with no
 * `features` attribute (for example while it is unavailable), gives no features.
 */
export function entityFeatures(hass: HomeAssistant | undefined, entityId: string): EntityFeaturesRead {
  const list: unknown = hass?.states?.[entityId]?.attributes?.features;
  if (list === undefined) return { ok: true, features: [] };
  const refusal = entityListRefusal(list);
  if (refusal) return { ok: false, reason: refusal };
  return { ok: true, features: (list as unknown[]).filter(isDrawableFeature) };
}

function entityListRefusal(list: unknown): string | null {
  if (!Array.isArray(list)) return 'features is not a list';
  if (list.length > MAX_ENTITY_FEATURES) {
    return `has ${list.length} features, more than the limit of ${MAX_ENTITY_FEATURES}`;
  }
  let length: number;
  try {
    length = JSON.stringify(list).length;
  } catch {
    return 'features cannot be read as JSON';
  }
  if (length > MAX_ENTITY_JSON_LENGTH) {
    return `features is ${length} characters as JSON, more than the limit of ${MAX_ENTITY_JSON_LENGTH}`;
  }
  return null;
}

/**
 * The value that changes when the entity's attributes change. Home
 * Assistant sets `last_updated` on every state or attribute change, so the
 * layer draws again only when the entity changed, not on every hass update.
 */
export function entityChangeKey(hass: HomeAssistant | undefined, entityId: string): string {
  return hass?.states?.[entityId]?.last_updated ?? '';
}

export function isGeoJsonSourceRelevant(map: L.Map, source: GeoJsonOverlaySource): boolean {
  if (source.min_zoom != null && map.getZoom() < source.min_zoom) return false;
  if (!source.bounds) return true;
  const [west, south, east, north] = source.bounds;
  const view = map.getBounds();
  return view.getEast() >= west && view.getWest() <= east && view.getNorth() >= south && view.getSouth() <= north;
}

export function colorForFeature(
  properties: GeoJSON.GeoJsonProperties | undefined,
  source: GeoJsonOverlaySource,
): string {
  const value = source.color_property ? properties?.[source.color_property] : undefined;
  const mapped = typeof value === 'string' && source.color_map && Object.hasOwn(source.color_map, value)
    ? source.color_map[value]
    : undefined;
  return mapped ?? source.fallback_color ?? source.color ?? DEFAULT_COLOR;
}

function styleValues(properties: GeoJSON.GeoJsonProperties | undefined): FeatureStyleValues {
  const values: FeatureStyleValues = {};
  for (const key of FEATURE_STYLE_KEYS) {
    if (properties && Object.hasOwn(properties, key)) values[key] = properties[key];
  }
  return values;
}

function colorOr(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const color = value.trim();
  return CSS_COLOR.test(color) && !CSS_WIDE_KEYWORD.test(color) && CSS.supports('color', color) ? color : fallback;
}

function numberIn(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function shortText(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

/**
 * How one feature is drawn. Each value comes from the feature's own style
 * properties first, then the source's rules, then the default. A value of the
 * wrong type counts as missing; a number out of range is clamped.
 */
export function pathStyleForFeature(
  feature: GeoJSON.Feature | undefined,
  source: GeoJsonOverlaySource,
): L.PathOptions {
  const values = styleValues(feature?.properties);
  const type = feature?.geometry?.type;
  const isPoint = type === 'Point' || type === 'MultiPoint';
  const color = colorOr(values.stroke, colorForFeature(feature?.properties, source));
  return {
    color,
    opacity: numberIn(values.opacity, 0, 1, 1),
    weight: numberIn(values.weight, 0, MAX_WEIGHT, DEFAULT_WEIGHT),
    dashArray: values.dash === true ? DASH_PATTERN : undefined,
    fill: isPoint || type === 'Polygon' || type === 'MultiPolygon',
    fillColor: colorOr(values.fill, color),
    fillOpacity: numberIn(values.fill_opacity, 0, 1, isPoint ? DEFAULT_POINT_FILL_OPACITY : DEFAULT_FILL_OPACITY),
    // The shared canvas gives a tap to the topmost interactive shape only. A
    // shape with no popup must let the tap reach an alert underneath it.
    interactive: hasPopup(feature?.properties, source),
  };
}

function hasPopup(properties: GeoJSON.GeoJsonProperties | undefined, source: GeoJsonOverlaySource): boolean {
  const { label, popup } = styleValues(properties);
  return (source.popup_fields ?? []).some((field) => properties?.[field] != null && properties[field] !== '')
    || shortText(label, MAX_LABEL_CHARS) !== '' || shortText(popup, MAX_POPUP_CHARS) !== '';
}

/** Lowest `rank` first, so a higher rank is drawn on top. Equal ranks keep the source's order. */
export function sortByRank(features: readonly GeoJSON.Feature[]): GeoJSON.Feature[] {
  const rank = (feature: GeoJSON.Feature): number =>
    numberIn(styleValues(feature.properties).rank, -Number.MAX_VALUE, Number.MAX_VALUE, 0);
  return [...features].sort((a, b) => Math.sign(rank(a) - rank(b)));
}

export function buildPopupHtml(
  properties: GeoJSON.GeoJsonProperties | undefined,
  source: GeoJsonOverlaySource,
  locale?: FrontendLocaleData,
): string {
  const values = styleValues(properties);
  const label = shortText(values.label, MAX_LABEL_CHARS);
  const text = shortText(values.popup, MAX_POPUP_CHARS);
  const heading = (label ? `<div style="font-weight:bold;font-size:13px">${escapeHtml(label)}</div>` : '')
    + (text ? `<div>${escapeHtml(text)}</div>` : '');
  const rows = (source.popup_fields ?? []).flatMap((field) => {
    const value = properties?.[field];
    if (value == null || value === '') return [];
    return `<div><b>${escapeHtml(fieldLabel(field))}:</b> ${escapeHtml(formatPopupValue(value, field, source, locale))}</div>`;
  });
  const attribution = source.attribution
    ? `<div style="margin-top:6px;font-size:10px;color:#666">Source: ${escapeHtml(source.attribution)}</div>`
    : '';
  return `<div style="font:12px/1.4 'Helvetica Neue',Arial,sans-serif;min-width:180px">${heading}${rows.join('')}${attribution}</div>`;
}

function fieldLabel(field: string): string {
  return field.replace(/([a-z])([A-Z])/g, '$1 $2');
}

function isIsoDateString(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value);
}

function formatPopupValue(
  value: unknown,
  field: string,
  source: GeoJsonOverlaySource,
  locale: FrontendLocaleData | undefined,
): string {
  if (source.date_properties?.includes(field) && (typeof value === 'number' || isIsoDateString(value))) {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) return locale ? formatDate(date, locale) : date.toLocaleDateString();
  }
  return String(value);
}

function isSameOriginUrl(url: string, hass: HomeAssistant): boolean {
  try {
    const hassUrl = hass.auth.data.hassUrl;
    return new URL(url, hassUrl).origin === new URL(hassUrl).origin;
  } catch {
    return false;
  }
}

/**
 * Displays the lines, polygons and points of one GeoJSON source.
 * The card owns its lifecycle; this class is intentionally unaware of card config
 * so subsequent phases can add configuration and toggle wiring independently.
 */
export class GeoJsonOverlayLayer {
  private _layer: L.GeoJSON | null = null;

  private _abortCtrl: AbortController | null = null;

  private _generation = 0;

  private _refreshTimer: ReturnType<typeof setTimeout> | null = null;

  private _refreshDueAt: number | null = null;

  private _request: Promise<void> | null = null;

  private _started = false;

  private _paused = false;

  private _openFeatureId: string | number | null = null;

  private _openPopupLatLng: L.LatLng | null = null;

  private _restoringPopup = false;

  // For an entity source: the entity's change key at the last draw; null when nothing is drawn.
  private _entityKey: string | null = null;

  // For an entity source: the features of the last accepted read, drawn again in place of a refused one.
  private _entityLastGood: GeoJSON.Feature[] | null = null;

  private readonly _onMapChanged = (): void => { void this._updateRelevance(); };

  constructor(
    private readonly _map: L.Map,
    private readonly _source: () => GeoJsonOverlaySource,
    private readonly _getLocale?: () => FrontendLocaleData | undefined,
    private _hass?: HomeAssistant,
  ) {}

  /** Takes the card's new hass. Only an entity source draws again, and only when its entity changed. */
  updateHass(hass: HomeAssistant): void {
    this._hass = hass;
    if (this._started && this._source().entity) void this._updateRelevance();
  }

  async start(): Promise<void> {
    if (!this._started) {
      this._started = true;
      this._map.on('moveend zoomend', this._onMapChanged);
    }
    await this._updateRelevance();
  }

  private async _updateRelevance(): Promise<void> {
    if (this._paused) return;
    const source = this._source();
    if (!isGeoJsonSourceRelevant(this._map, source)) {
      this._suspend();
      return;
    }
    if (source.entity) {
      this._drawEntity(source, source.entity);
      return;
    }
    if (this._layer) return;
    const cached = cachedFeatures.get(source.url ?? '');
    if (cached) {
      this._render(cached, source);
      this._scheduleRefresh();
      return;
    }
    await this._refresh();
  }

  /**
   * Draws an entity source from the hass the layer holds. It makes no
   * request and keeps no timer: the card's hass updates are its refresh.
   */
  private _drawEntity(source: GeoJsonOverlaySource, entityId: string): void {
    const key = entityChangeKey(this._hass, entityId);
    if (key === this._entityKey) return;
    // Recorded before the draw, so a draw that fails is warned once per
    // entity change, not again on every hass update. A failed draw leaves the
    // layer empty until the entity next updates, on purpose.
    this._entityKey = key;
    const features = this._acceptedEntityFeatures(source, entityId);
    if (features === null) return;
    try {
      this._render(features, source);
    } catch (err) {
      // Entity data comes from any integration; keep a bad feature out of the card's Lit lifecycle.
      console.warn(`GeoJSON overlay "${source.id}" draw failed`, err);
    }
  }

  /**
   * The features to draw for the entity's current data. A refused list keeps
   * the last good data: it gives null while that is still drawn, and the last
   * good features when the layer must draw again (for example back in bounds).
   */
  private _acceptedEntityFeatures(source: GeoJsonOverlaySource, entityId: string): GeoJSON.Feature[] | null {
    const read = entityFeatures(this._hass, entityId);
    if (read.ok) {
      this._entityLastGood = read.features;
      return read.features;
    }
    console.warn(`GeoJSON overlay "${source.id}": ${entityId} ${read.reason}; the last good data stays`);
    return this._layer ? null : this._entityLastGood;
  }

  private _stopRefreshWork(): void {
    this._generation++;
    if (this._refreshTimer) clearTimeout(this._refreshTimer);
    this._refreshTimer = null;
    this._abortCtrl?.abort();
    this._abortCtrl = null;
  }

  pause(): void {
    if (this._paused) return;
    this._paused = true;
    this._stopRefreshWork();
  }

  resume(): void {
    if (!this._paused) return;
    this._paused = false;
    if (this._source().entity) {
      // The entity may have changed while the card was hidden.
      void this._updateRelevance();
    } else if (this._layer && this._refreshDueAt !== null) {
      const remaining = this._refreshDueAt - Date.now();
      if (remaining <= 0) void this._refresh();
      else this._armRefresh(remaining);
    } else if (!this._layer) {
      void this._updateRelevance();
    }
  }

  private _suspend(): void {
    this._stopRefreshWork();
    if (this._layer) this._map.removeLayer(this._layer);
    this._layer = null;
    this._entityKey = null;
  }

  private async _refresh(): Promise<void> {
    if (this._paused) return;
    if (this._request) {
      await this._request;
      if (this._started && isGeoJsonSourceRelevant(this._map, this._source())) await this._refresh();
      return;
    }
    const generation = this._generation;
    const source = this._source();
    const ctrl = new AbortController();
    this._abortCtrl = ctrl;
    this._request = (async () => {
      try {
        const data = await withTimeout(DATA_TIMEOUT_MS, ctrl.signal, async (signal) => {
          const request: RequestInit = { cache: 'no-cache', redirect: 'error', signal };
          const response = this._hass && isSameOriginUrl(source.url ?? '', this._hass)
            ? await this._hass.fetchWithAuth(source.url ?? '', request)
            : await fetch(source.url ?? '', request);
          if (!response.ok) throw new Error(`GeoJSON overlay fetch ${response.status}`);
          return response.json() as Promise<GeoJSON.FeatureCollection>;
        });
        if (ctrl.signal.aborted || generation !== this._generation) return;
        const responseFeatures = data?.features ?? [];
        if (responseFeatures.length > MAX_URL_FEATURES) {
          throw new Error(`GeoJSON overlay response has ${responseFeatures.length} features, more than the limit of ${MAX_URL_FEATURES}`);
        }
        const features = (responseFeatures as unknown[]).filter(isDrawableFeature);
        cachedFeatures.set(source.url ?? '', features);
        this._render(features, source);
      } catch (err) {
        if ((err as Error)?.name !== 'AbortError') console.warn(`GeoJSON overlay "${source.id}" fetch failed`, err);
      } finally {
        if (this._abortCtrl === ctrl) this._abortCtrl = null;
        this._request = null;
        if (generation === this._generation) this._scheduleRefresh();
      }
    })();
    return this._request;
  }

  private _scheduleRefresh(): void {
    if (this._paused) return;
    const refreshMs = refreshOverrideMs(this._source().refresh_minutes, 60_000, MIN_REFRESH_MS);
    if (refreshMs === null) {
      this._refreshDueAt = null;
      return;
    }
    this._refreshDueAt = Date.now() + refreshMs;
    this._armRefresh(refreshMs);
  }

  private _armRefresh(delayMs: number): void {
    if (this._refreshTimer) clearTimeout(this._refreshTimer);
    this._refreshTimer = setTimeout(() => {
      this._refreshTimer = null;
      this._refreshDueAt = null;
      void this._refresh();
    }, delayMs);
  }

  clear(): void {
    this._started = false;
    this._refreshDueAt = null;
    this._openFeatureId = null;
    this._openPopupLatLng = null;
    this._entityLastGood = null;
    this._map.off('moveend zoomend', this._onMapChanged);
    this._suspend();
  }

  private _render(features: GeoJSON.Feature[], source: GeoJsonOverlaySource): void {
    const popupId = this._openFeatureId;
    const popupLatLng = this._openPopupLatLng;
    const popupLayers: L.Layer[] = [];
    this._restoringPopup = popupId !== null;
    if (this._layer) this._map.removeLayer(this._layer);
    this._layer = L.geoJSON(sortByRank(features), {
      renderer: sharedCanvasRenderer(this._map),
      style: (feature) => pathStyleForFeature(feature, source),
      pointToLayer: (_feature, latlng) => L.circleMarker(latlng, {
        renderer: sharedCanvasRenderer(this._map), radius: POINT_RADIUS,
      }),
      onEachFeature: (feature, layer) => {
        if (!hasPopup(feature.properties, source)) return;
        const featureId = stableFeatureId(feature);
        layer.on('popupopen', () => {
          this._openFeatureId = featureId;
          this._openPopupLatLng = layer.getPopup()?.getLatLng() ?? null;
        });
        layer.on('popupclose', () => {
          if (!this._restoringPopup) {
            this._openFeatureId = null;
            this._openPopupLatLng = null;
          }
        });
        layer.bindPopup(() => buildPopupHtml(feature.properties, source, this._getLocale?.()), {
          autoPan: true,
          autoPanPadding: [12, 12],
        });
        if (featureId !== null && featureId === popupId) popupLayers.push(layer);
      },
    } as L.GeoJSONOptions);
    this._layer.addTo(this._map);
    this._restoringPopup = false;
    if (popupLayers.length > 0) (popupLayers[0] as L.Path).openPopup(popupLatLng ?? undefined);
    else if (popupId !== null) {
      this._openFeatureId = null;
      this._openPopupLatLng = null;
    }
  }
}

function stableFeatureId(feature: GeoJSON.Feature): string | number | null {
  return typeof feature.id === 'string' || typeof feature.id === 'number' ? feature.id : null;
}

/** A GeoJSON Feature with a geometry type the layer draws and coordinates Leaflet can place. */
function isDrawableFeature(item: unknown): item is GeoJSON.Feature {
  if (typeof item !== 'object' || item === null || (item as { type?: unknown }).type !== 'Feature') return false;
  const geometry = (item as { geometry?: { type?: unknown; coordinates?: unknown } | null }).geometry;
  const coordinates = geometry?.coordinates;
  switch (geometry?.type) {
    case 'Point': return isPosition(coordinates);
    case 'MultiPoint': return isListOf(coordinates, isPosition);
    case 'LineString': return isLine(coordinates);
    case 'MultiLineString': return isListOf(coordinates, isLine);
    case 'Polygon': return isPolygon(coordinates);
    case 'MultiPolygon': return isListOf(coordinates, isPolygon);
    default: return false;
  }
}

function isListOf(value: unknown, check: (item: unknown) => boolean): boolean {
  return Array.isArray(value) && value.length > 0 && value.every(check);
}

/** A finite longitude and latitude. Leaflet throws on less. */
function isPosition(value: unknown): boolean {
  return Array.isArray(value) && Number.isFinite(value[0]) && Number.isFinite(value[1]);
}

function isLine(value: unknown): boolean {
  return isListOf(value, isPosition) && (value as unknown[]).length >= 2;
}

/** A closed ring: at least four positions, the last one repeating the first (RFC 7946, 3.1.6). */
function isRing(value: unknown): boolean {
  if (!isLine(value)) return false;
  const ring = value as number[][];
  const last = ring[ring.length - 1];
  return ring.length >= 4 && ring[0][0] === last[0] && ring[0][1] === last[1];
}

function isPolygon(value: unknown): boolean {
  return isListOf(value, isRing);
}
