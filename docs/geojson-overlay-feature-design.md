# External GeoJSON Overlay Design

## Purpose

`geojson_overlays` adds a general-purpose, opt-in path for rendering GeoJSON lines, polygons and points on the Weather Radar Card map. It is deliberately not a Ridge to Rivers integration: a source supplies its own name, URL, style mapping, popup fields, attribution and relevance constraints.

It accepts `LineString`, `MultiLineString`, `Polygon`, `MultiPolygon`, `Point` and `MultiPoint` features. A point is an `L.CircleMarker` with no clustering, so all shapes are paths on the shared canvas and one draw order holds for all of them. Marker icons are not part of this version.

## Architecture

`src/geojson-overlay-layer.ts` owns one `GeoJsonOverlayLayer` per configured, enabled source. It:

- fetches the source directly in the browser with an `AbortController`;
- ignores unsupported geometry before rendering;
- draws accepted features through `sharedCanvasRenderer`, preserving the card's pointer-event and canvas-layer conventions;
- styles each feature from its own style properties, then the configured property mapping, then a default;
- builds a popup only for a feature with `label`, `popup` or configured `popup_fields`, escaping all source text before HTML interpolation;
- formats configured epoch-millisecond date properties through Home Assistant's locale helper;
- cancels timers, map listeners and in-flight work on removal.

The card creates the layers only while the corresponding `geojson:<id>` visibility key is on. `layer-toggles.ts` derives those dynamic keys from enabled config sources and sends their display names plus optional Material Design Icons to the Leaflet control; sources without an `icon` use `mdi:vector-line`. Dynamic keys use the same viewer-state persistence path as the built-in layers.

## Fetch, cache and relevance lifecycle

A process-wide in-memory cache is keyed by source URL and stores only successfully fetched, supported features. It is shared by card instances so a toggle-off/toggle-on cycle can render immediately without another request. It is intentionally not persisted across a browser reload, avoiding stale provider data in Home Assistant storage.

`refresh_minutes` schedules the next refresh only after a cache render or a completed fetch. A request cannot overlap another. If a refresh fails, the current layer remains present and no failure enters the cache.

When `bounds` or `min_zoom` makes a source irrelevant, `moveend` / `zoomend` suspends the layer: its rendering, refresh timer and request stop, while the successful in-memory cache remains available for return to the area. Bounds are a WGS84 `[west, south, east, north]` tuple.

## Entity sources

A source with `entity` in place of `url` reads the entity's `features` attribute from the card's `hass`. It makes no request, keeps no timer and does not use the URL cache. The card passes each `hass` update to the layer; the layer draws again only when the entity's `last_updated` differs from the one it last drew, so the many `hass` updates from other entities cost the zoom and bounds check and one string compare. While the card is hidden the layer ignores updates, and on resume it draws the entity as it is then. The list has two caps: at most 1000 entries and at most 256 KB (262,144 characters) of JSON. The count is checked first, so the size check never serializes a very long list. A list over a cap, or a `features` value that is not a list, is refused as a whole: the layer keeps the last good features on the map (and draws them again on a return into bounds) and warns in the console once per entity change, naming the source. A missing entity or a missing `features` attribute is not refused; it draws nothing. Inside an accepted list the layer keeps only `Feature` objects with a supported geometry and well-formed coordinates: each position has a finite longitude and latitude, a line has at least two positions, and a polygon ring has at least four and is closed. A malformed entry is left out alone, so the other features of the source still draw. The same check applies to a URL response. A draw that throws is caught and warned once per entity change, so a bad feature from another integration cannot break the card's update. Bounds, minimum zoom, popups and the toggle work as for a URL source.

## Feature styles

`FEATURE_STYLE_KEYS` is the ordered list of properties that a feature can use to style itself: `stroke`, `fill`, `opacity`, `fill_opacity`, `weight`, `dash`, `label`, `rank`, `popup`. All other properties are data. The feature's value has priority over the source's rules, and those over the default. A feature's `stroke` and `fill` are checked before use because a canvas ignores a colour it cannot read and keeps the colour of the shape drawn before it.

The shared canvas gives a tap to the topmost interactive shape. Leaflet counts all of a polygon's area as the shape, also with no visible fill. For this reason a feature with no popup is not interactive, and a tap on it can reach an alert underneath.

## External-data and compatibility considerations

No source fetch occurs without `enabled: true`. The provider must allow direct browser CORS access. Data-source terms, accuracy, availability and required attribution remain the dashboard author's responsibility; the card does not claim a configured condition colour is provider-official.

The implementation does not paginate provider-specific services or transform source coordinate systems. A configured URL must already return a complete GeoJSON FeatureCollection in the coordinate system Leaflet expects. This keeps the generic overlay engine independent of ArcGIS and avoids hard-coded regional behavior.

## Validation

Unit tests cover source enablement, accepted geometry, feature styles, style mapping and fallback, escaped popup content, locale date handling, cache reuse, refresh timing, failure preservation, relevance filtering, dynamic controls and cleanup. Browser-only CORS enforcement, canvas hit testing, touch interaction and performance during radar/wind animation require the disposable Home Assistant testbed.
