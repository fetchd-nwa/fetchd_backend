import assert from 'node:assert/strict';
import type { FastifyInstance, InjectOptions } from 'fastify';

/**
 * Fastify's own route table, read as a list (DECISIONS 132(b); her #45's B6c). A walk built on
 * it covers a new route the moment it is registered, with no list to add it to. Shared by
 * `route-id-params.test.ts` and `lesson-address-staff-boundary.test.ts`, so the two walks read
 * one table the same way.
 */

export type RouteMethod = NonNullable<InjectOptions['method']>;

export interface Route {
  path: string;
  methods: RouteMethod[];
}

/**
 * `printRoutes` is a radix tree, so a line can be part of a word (`/me`, then
 * `mberships`) and a path is every ancestor's text joined. A line this cannot read
 * fails, so a new tree format is a red test and not a shorter walk.
 */
export async function routeTable(app: FastifyInstance): Promise<Route[]> {
  await app.ready();
  const ancestors: string[] = [];
  const routes: Route[] = [];
  for (const line of app.printRoutes({ commonPrefix: false }).split('\n')) {
    if (line.trim() === '') continue;
    const read = /^([│ ]*)[├└]── (\S+)(?: \(([^)]*)\))?$/.exec(line);
    assert.ok(read !== null, `a route-table line this walk cannot read: ${JSON.stringify(line)}`);
    const depth = (read[1] ?? '').length / 4;
    ancestors.length = depth;
    ancestors[depth] = read[2] ?? '';
    if (read[3] !== undefined) {
      routes.push({ path: ancestors.join(''), methods: read[3].split(', ') as RouteMethod[] });
    }
  }
  return routes;
}

export function paramsOf(path: string): string[] {
  return [...path.matchAll(/:(\w+)/g)].map((match) => match[1] ?? '');
}
