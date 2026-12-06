import type { GeoPoint } from '../domain/types.js';
import { isLoopback } from '../auth/identity-provider.js';

/**
 * Drive times from an OSRM routing service (scripts/routing/prepare.sh,
 * docker-compose.yml service "routing"), through its table API: from one
 * place to many, in seconds by the car profile.
 */
export interface Router {
  /** What gives the times, for the run's record: engine, profile and road data with its checksum. */
  readonly label: string;
  /** Whole seconds from `from` to each of `to`, in order. Null where there is no route. */
  durations(from: GeoPoint, to: readonly GeoPoint[]): Promise<(number | null)[]>;
}

/** Most places one table request names. The service is started with --max-table-size 1000. */
const MAX_PLACES = 1000;

export function createOsrmRouter(options: { baseUrl: string; label: string; timeoutSeconds?: number; fetchFn?: typeof fetch }): Router {
  const base = new URL(options.baseUrl);
  if (base.protocol !== 'https:' && !(base.protocol === 'http:' && isLoopback(base))) throw new Error('The routing service must be https, except on this machine.');
  if (!options.label.trim()) throw new Error('Say what gives the drive times.');
  const fetchFn = options.fetchFn ?? fetch;
  const point = (p: GeoPoint) => `${p.lon.toFixed(6)},${p.lat.toFixed(6)}`;
  return {
    label: options.label,
    async durations(from, to) {
      const out: (number | null)[] = [];
      for (let start = 0; start < to.length; start += MAX_PLACES - 1) {
        const chunk = to.slice(start, start + MAX_PLACES - 1);
        const url = new URL(`/table/v1/driving/${[from, ...chunk].map(point).join(';')}`, base);
        url.searchParams.set('sources', '0');
        url.searchParams.set('destinations', chunk.map((_, i) => String(i + 1)).join(';'));
        url.searchParams.set('annotations', 'duration');
        const res = await fetchFn(url, { signal: AbortSignal.timeout((options.timeoutSeconds ?? 30) * 1000), redirect: 'error' });
        if (!res.ok) throw new Error(`the routing service answered ${res.status}`);
        const body = (await res.json()) as { code?: string; durations?: (number | null)[][] };
        const row = body.durations?.[0];
        if (body.code !== 'Ok' || !Array.isArray(row) || row.length !== chunk.length) throw new Error(`the routing service gave no usable answer (${body.code ?? 'no code'})`);
        for (const d of row) out.push(typeof d === 'number' && Number.isFinite(d) ? Math.round(d) : null);
      }
      return out;
    },
  };
}
