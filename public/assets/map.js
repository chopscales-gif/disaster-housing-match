// Draws every element with class "map" as a map of central Salt Lake City, from the points in its
// data-points attribute: [{ lat, lon, kind, label, href? }], and the lines in data-lines: [[[lon, lat], [lon, lat]], ...].
// Kinds: home (a unit on offer or proposed), other (another home that fits), held, leased, family (a household's damaged home, rounded to about
// 100 m by the page), place (a school, work or medical place the household needs, rounded the same way).
// The map library, its worker, the basemap tiles, glyphs and sprites are all served from this site (/assets).
// A page without a map loads nothing.

const COLOURS = { home: '#17859a', held: '#0d4f5e', leased: '#3a5bc7', family: '#c2410c', place: '#f59e0b', other: '#7d8e98' };
const BOUNDS = [[-112.0, 40.7], [-111.77, 40.82]];

const maps = document.querySelectorAll('.map[data-points]');
if (maps.length > 0) {
  const { default: maplibregl } = await import('/assets/vendor/maplibre-gl.mjs').then((m) => ({ default: m.default ?? m }));
  maplibregl.setWorkerUrl(`${window.location.origin}/assets/vendor/maplibre-gl-worker.mjs`);
  // The library asks for whole addresses for the glyphs and sprites; the style file names them from this site's root.
  const style = await fetch('/assets/map/style.json').then((r) => r.json());
  const whole = (u) => (u.startsWith('/') ? window.location.origin + u : u);
  style.glyphs = whole(style.glyphs);
  style.sprite = whole(style.sprite);
  for (const source of Object.values(style.sources)) if (source.tiles) source.tiles = source.tiles.map(whole);
  for (const el of maps) draw(maplibregl, el, style);
}

function draw(maplibregl, el, style) {
  let points = [];
  let lines = [];
  try {
    points = JSON.parse(el.getAttribute('data-points') || '[]');
    lines = JSON.parse(el.getAttribute('data-lines') || '[]');
  } catch {
    return;
  }
  if (points.length === 0) return;
  const map = new maplibregl.Map({
    container: el,
    style,
    bounds: fit(points),
    fitBoundsOptions: { padding: 56, maxZoom: 15 },
    maxBounds: [[BOUNDS[0][0] - 0.05, BOUNDS[0][1] - 0.05], [BOUNDS[1][0] + 0.05, BOUNDS[1][1] + 0.05]],
    minZoom: 10.5,
    maxZoom: 16.5,
    attributionControl: false,
    dragRotate: false,
    pitchWithRotate: false,
    cooperativeGestures: true,
  });
  map.touchZoomRotate.disableRotation();
  // The box can change size after the map is made (fonts arriving, the window resized): redraw to fit it.
  new ResizeObserver(() => map.resize()).observe(el);
  // The map data's licence asks for the credit to stay readable.
  map.addControl(new maplibregl.AttributionControl({ compact: false }), 'bottom-left');
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
  map.on('load', () => {
    map.addSource('lines', { type: 'geojson', data: { type: 'FeatureCollection', features: lines.map((l) => ({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: l } })) } });
    map.addLayer({ id: 'lines', type: 'line', source: 'lines', paint: { 'line-color': '#11677a', 'line-width': 2, 'line-opacity': 0.55, 'line-dasharray': [2, 1.5] } });
    map.addSource('points', {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: points.map((p, i) => ({ type: 'Feature', id: i, properties: { kind: p.kind, label: p.label || '', href: p.href || '' }, geometry: { type: 'Point', coordinates: [p.lon, p.lat] } })) },
    });
    map.addLayer({
      id: 'points', type: 'circle', source: 'points',
      paint: {
        'circle-radius': ['match', ['get', 'kind'], 'family', 7, 'place', 6, 8],
        'circle-color': ['match', ['get', 'kind'], ...Object.entries(COLOURS).flat(), '#17859a'],
        'circle-stroke-color': '#ffffff',
        'circle-stroke-width': 2.5,
      },
    });
    const popup = new maplibregl.Popup({ closeButton: false, closeOnClick: false, offset: 12 });
    map.on('mouseenter', 'points', (e) => {
      map.getCanvas().style.cursor = 'pointer';
      const f = e.features[0];
      if (f.properties.label) popup.setLngLat(f.geometry.coordinates).setText(f.properties.label).addTo(map);
    });
    map.on('mouseleave', 'points', () => {
      map.getCanvas().style.cursor = '';
      popup.remove();
    });
    map.on('click', 'points', (e) => {
      const href = e.features[0].properties.href;
      if (href) window.location.assign(href);
    });
  });
}

function fit(points) {
  let [w, s, e, n] = [180, 90, -180, -90];
  for (const p of points) {
    w = Math.min(w, p.lon); e = Math.max(e, p.lon);
    s = Math.min(s, p.lat); n = Math.max(n, p.lat);
  }
  // One point: a small box round it.
  if (w === e) { w -= 0.01; e += 0.01; }
  if (s === n) { s -= 0.007; n += 0.007; }
  return [[w, s], [e, n]];
}
