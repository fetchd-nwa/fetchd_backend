import { sql } from 'drizzle-orm';
import { db } from '../../src/db/client.js';

/**
 * Her #45 (wire 9.3.0-pre.2; designs/private-lesson-where.md): where a private lesson happens,
 * as the suites that pin it share it. The five columns are read and planted with raw SQL, so a
 * test reads the database's own record and never the route's projection of it.
 */

export interface LessonAddress {
  line1: string;
  line2?: string;
  city: string;
  state: string;
  zip: string;
}

/** Allison's home after her Edit (the design's worked example, §0). */
export const DICKSON_APT_5: LessonAddress = {
  line1: '123 W Dickson St',
  line2: 'Apt 5',
  city: 'Fayetteville',
  state: 'AR',
  zip: '72701',
};

/** Her Account after she moved (default 8): a booked lesson keeps Apt 5. */
export const DICKSON_APT_9: LessonAddress = { ...DICKSON_APT_5, line2: 'Apt 9' };

/** Waffles' public spot (the dev seed's, default 4). */
export const WILSON_PARK: LessonAddress = {
  line1: 'Wilson Park',
  line2: 'North parking lot',
  city: 'Fayetteville',
  state: 'AR',
  zip: '72701',
};

export type AddressTable = 'pending_requests' | 'bookings';

export interface AddressColumns {
  line1: string | null;
  line2: string | null;
  city: string | null;
  state: string | null;
  zip: string | null;
}

/** The row's five `lesson_address_*` columns, as the database holds them. */
export async function addressColumnsOf(table: AddressTable, id: string): Promise<AddressColumns> {
  const result = await db.execute(
    sql`SELECT lesson_address_line1 AS line1, lesson_address_line2 AS line2,
               lesson_address_city AS city, lesson_address_state AS state,
               lesson_address_zip AS zip
          FROM ${sql.identifier(table)} WHERE id = ${id}`,
  );
  const row = result.rows[0] as AddressColumns | undefined;
  if (row === undefined) throw new Error(`${table} ${id}: no row`);
  return row;
}

/** Plant an address on a row (a lesson booked, or a request sent, as the app would). */
export async function plantAddress(
  table: AddressTable,
  id: string,
  address: LessonAddress,
  setting: 'home' | 'public' = 'home',
): Promise<void> {
  await db.execute(
    sql`UPDATE ${sql.identifier(table)}
           SET lesson_setting = ${setting}::lesson_setting,
               lesson_address_line1 = ${address.line1},
               lesson_address_line2 = ${address.line2 ?? null},
               lesson_address_city = ${address.city},
               lesson_address_state = ${address.state},
               lesson_address_zip = ${address.zip}
         WHERE id = ${id}`,
  );
}

/** The columns a wire address reads back as: `line2` NULL when none was given. */
export function columnsOf(address: LessonAddress): AddressColumns {
  return {
    line1: address.line1,
    line2: address.line2 ?? null,
    city: address.city,
    state: address.state,
    zip: address.zip,
  };
}

/** Every part of an address, for a "none of these strings" read of a response's JSON text. */
export function partsOf(address: LessonAddress): string[] {
  return [address.line1, address.line2, address.city, address.state, address.zip].filter(
    (part): part is string => part !== undefined,
  );
}
