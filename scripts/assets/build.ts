import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { layers, namedFlavor } from '@protomaps/basemaps';

/**
 * Copies what the screens' pages load in the browser into public/assets, and
 * writes the map's style. The results are committed, so building and running
 * the screens needs none of the packages this reads (they are development
 * dependencies). Run it after changing one of their versions:
 *
 *   npm run assets
 *
 * public/assets/map holds the Protomaps basemap tiles for central Salt Lake
 * City (see its SOURCE.txt); they are not made here.
 */
const require = createRequire(import.meta.url);
const out = path.resolve(import.meta.dirname, '../../public/assets');
const from = (pkg: string, file: string) => path.join(path.dirname(require.resolve(`${pkg}/package.json`)), file);
const copy = (src: string, to: string) => {
  mkdirSync(path.dirname(to), { recursive: true });
  copyFileSync(src, to);
  console.log(`${path.relative(process.cwd(), to)}`);
};

copy(from('maplibre-gl', 'dist/maplibre-gl.mjs'), path.join(out, 'vendor/maplibre-gl.mjs'));
copy(from('maplibre-gl', 'dist/maplibre-gl-worker.mjs'), path.join(out, 'vendor/maplibre-gl-worker.mjs'));
copy(from('maplibre-gl', 'dist/maplibre-gl.css'), path.join(out, 'vendor/maplibre-gl.css'));
copy(from('maplibre-gl', 'LICENSE.txt'), path.join(out, 'vendor/maplibre-gl-LICENSE.txt'));
for (const [pkg, file] of [
  ['@fontsource-variable/figtree', 'figtree-latin-wght-normal.woff2'],
  ['@fontsource-variable/lexend', 'lexend-latin-wght-normal.woff2'],
] as const) {
  copy(from(pkg, `files/${file}`), path.join(out, 'fonts', file));
  copy(from(pkg, 'LICENSE'), path.join(out, 'fonts', `${file.split('-')[0]}-LICENSE.txt`));
}

// The pale Protomaps flavour, cooled to sit with the screens' slate and teal.
const flavor = { ...namedFlavor('light'), background: '#eef2f4', earth: '#f6f8f9', water: '#cfe2ec', buildings: '#e4e9ec', park_a: '#e3efe6', park_b: '#dcebdf' };
const style = {
  version: 8,
  glyphs: '/assets/map/fonts/{fontstack}/{range}.pbf',
  sprite: '/assets/map/sprites/light',
  sources: {
    protomaps: {
      type: 'vector',
      tiles: ['/assets/map/{z}/{x}/{y}.mvt'],
      minzoom: 9,
      maxzoom: 15,
      bounds: [-112.0, 40.7, -111.77, 40.82],
      attribution: '<a href="https://protomaps.com">Protomaps</a> © <a href="https://openstreetmap.org/copyright">OpenStreetMap</a>',
    },
  },
  layers: layers('protomaps', flavor, { lang: 'en' }),
};
writeFileSync(path.join(out, 'map/style.json'), JSON.stringify(style));
console.log('public/assets/map/style.json');
