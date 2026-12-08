import { createHash } from 'node:crypto';
import { z } from 'zod/v4';
import { BatchRowNotSentError, errorStatus, rowWrite, runBatch, type BatchOutcome } from '../batch.js';
import { formatUnknownError, nestedFailureText } from '../errors.js';
import { encodePathParam } from '../path-params.js';
import type { UpstreamClient } from './client.js';
import { redactInScope } from './policy.js';
import { amountString, shipmentBody, summariseShipment, shipmentSummary, type CreateShipmentInput } from './api.js';
import { compact } from './shapes.js';

/**
 * Buying freight. Every tool that books a shipment (and so spends money from the account's balance, or adds to
 * Shipmondo's invoice) goes through here, with four guards that hold whatever an embedding host decides:
 *
 * - The price is in the answer: create_shipment asks Shipmondo for the exact price first (POST /quotes) and both the
 *   quote and the price Shipmondo charged are given. A tool that books through a template gives the price of each
 *   shipment it made.
 * - A booking repeated within DUPLICATE_WINDOW_MS (same receiver, order or reference and product; or the same sales
 *   order or fulfillment) is refused unless the call says `allowDuplicate: true`. Only a hash of the booking and of
 *   the account it was made on is kept, for that window, in this process; never an answer.
 * - At most MAX_PARCELS_PER_SHIPMENT parcels per shipment, and at most MAX_BOOKINGS_PER_CALL bookings per call (a batch
 *   counts its rows).
 * - Cancelling says whether Shipmondo has refunded the freight.
 */

/** A repeated booking is refused within this window. */
export const DUPLICATE_WINDOW_MS = 10 * 60 * 1000;
/** The most parcels (the sum of their quantities) one shipment may have. */
export const MAX_PARCELS_PER_SHIPMENT = 10;
/** The most shipments one call may book; a batch counts its rows. */
export const MAX_BOOKINGS_PER_CALL = 25;
/** Hashes kept at most; the oldest go first. */
const MAX_REMEMBERED = 10_000;

/** Booking hash → when the window ends. Process-wide, so a host that makes one instance per call is covered too. */
const recent = new Map<string, number>();

function prune(now: number): void {
  for (const [key, until] of recent) {
    if (until > now && recent.size <= MAX_REMEMBERED) break;
    recent.delete(key);
  }
}

/** The hash of one booking on one account: nothing of the booking or the account can be read back from it. */
export function bookingKey(scope: string, parts: readonly unknown[]): string {
  const normal = parts.map(part => (typeof part === 'string' ? part.trim().toLowerCase().replace(/\s+/g, ' ') : String(part ?? '')));
  return createHash('sha256').update(JSON.stringify([scope, ...normal])).digest('hex');
}

/** For tests: forget every booking. */
export function forgetBookings(): void {
  recent.clear();
}

function isRecent(key: string, now = Date.now()): boolean {
  prune(now);
  const until = recent.get(key);
  return until !== undefined && until > now;
}

function remember(key: string, now = Date.now()): void {
  recent.delete(key);
  recent.set(key, now + DUPLICATE_WINDOW_MS);
  prune(now);
}

/** Thrown when the same booking was made less than DUPLICATE_WINDOW_MS ago; nothing was sent. */
export class DuplicateBookingError extends Error {
  constructor(what: string) {
    super(
      `Refused: ${what} was booked through this server less than ${DUPLICATE_WINDOW_MS / 60_000} minutes ago, so this looks like a repeated call. Nothing was booked and no freight was bought. Check list_shipments first; to book another one on purpose, repeat the call with allowDuplicate: true.`,
    );
    this.name = 'DuplicateBookingError';
  }
}

/** Thrown when a call would book more than the limits allow; nothing was sent. */
export class FreightLimitError extends Error {
  constructor(message: string) {
    super(`Refused: ${message} Nothing was booked.`);
    this.name = 'FreightLimitError';
  }
}

/** Whether an error after a booking request means it was certainly not made (a 4xx other than 408). */
function certainlyNotBooked(error: unknown): boolean {
  const status = errorStatus(error);
  return status !== undefined && status >= 400 && status < 500 && status !== 408;
}

/** The account a client books on, for the booking hash. A client without one (a test double) shares one scope. */
function scopeOf(client: UpstreamClient): string {
  return client.bookingScope ?? 'unscoped';
}

/**
 * Run one booking under the duplicate guard: refused when the same booking is recent (unless allowed), remembered when
 * it was made or may have been made.
 */
async function guarded<T>(client: UpstreamClient, parts: readonly unknown[], what: string, allowDuplicate: boolean | undefined, book: () => Promise<T>): Promise<T> {
  const key = bookingKey(scopeOf(client), parts);
  if (allowDuplicate !== true && isRecent(key)) throw new DuplicateBookingError(what);
  try {
    const result = await book();
    remember(key);
    return result;
  } catch (error) {
    if (!certainlyNotBooked(error)) remember(key);
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Answers

const priceForm = z.strictObject({
  priceIncludingVat: z.string().nullable().describe('Decimal string, not rounded.'),
  priceExcludingVat: z.string().nullable(),
  currencyCode: z.string().nullable(),
});

export const bookingOutputShape = {
  booked: z.literal(true),
  shipment: shipmentSummary.describe('The shipment that was booked. Its price is what Shipmondo charged, including VAT.'),
  quote: priceForm.nullable().describe('The exact price Shipmondo quoted for this product right before booking; null when it could not be asked.'),
  costNote: z.string(),
};

export const templateBookingOutputShape = {
  booked: z.literal(true),
  shipments: z
    .array(z.union([shipmentSummary, z.strictObject({ shipmentId: z.string(), error: z.string() })]))
    .describe('Each shipment the order or fulfillment now has, newest first, with its price; a shipment that could not be read back is noted.'),
  costNote: z.string(),
};

const COST_NOTE = 'Freight was bought: the price is drawn from the Shipmondo balance or invoiced by Shipmondo.';

const str = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

function quoteForm(value: unknown): z.infer<typeof priceForm> | null {
  const q = (Array.isArray(value) ? value[0] : value) as Record<string, unknown> | undefined;
  if (!q || typeof q !== 'object') return null;
  const form = { priceIncludingVat: amountString(q.price), priceExcludingVat: amountString(q.price_before_vat), currencyCode: str(q.currency_code) };
  return form.priceIncludingVat === null && form.priceExcludingVat === null ? null : form;
}

// ---------------------------------------------------------------------------------------------------------------------
// Bookings

/** The parcels of a shipment, counted by quantity. */
export function parcelCount(parcels: ReadonlyArray<{ quantity?: number }>): number {
  return parcels.reduce((sum, parcel) => sum + (parcel.quantity ?? 1), 0);
}

/** The body of POST /quotes for the booking: the same product, services, addresses and parcels. */
export function quoteBody(input: CreateShipmentInput): Record<string, unknown> {
  const body = shipmentBody(input);
  const where = (a: { address1: string; address2?: string; zipcode: string; city: string; countryCode: string }) =>
    compact({ address1: a.address1, address2: a.address2, zipcode: a.zipcode, city: a.city, country_code: a.countryCode });
  return compact({
    product_code: body.product_code,
    service_codes: body.service_codes,
    sender: where(input.sender),
    receiver: where(input.receiver),
    parcels: body.parcels,
  });
}

/** Book one shipment: the exact price first, then the booking, under the duplicate guard and the parcel limit. */
export async function bookShipment(client: UpstreamClient, input: CreateShipmentInput & { allowDuplicate?: boolean }): Promise<unknown> {
  const parcels = parcelCount(input.parcels);
  if (parcels > MAX_PARCELS_PER_SHIPMENT) {
    throw new FreightLimitError(`a shipment takes at most ${MAX_PARCELS_PER_SHIPMENT} parcels per call, not ${parcels}.`);
  }
  const receiver = input.receiver;
  const parts = ['shipment', receiver.name, receiver.address1, receiver.zipcode, receiver.countryCode, input.reference ?? '', input.originShipmentId ?? '', input.productCode];
  return guarded(client, parts, 'the same shipment (same receiver, reference and product)', input.allowDuplicate, async () => {
    // The price is asked first; a quote that fails does not stop the booking, it is only missing from the answer.
    const quote = await client.post('/quotes', quoteBody(input)).then(quoteForm, () => null);
    const { allowDuplicate: _allow, ...booking } = input;
    const shipment = await client.post('/shipments', shipmentBody(booking));
    return { booked: true, shipment: summariseShipment(shipment), quote, costNote: COST_NOTE };
  });
}

/** Each shipment a sales order or fulfillment has, newest first, read back for its price. A failed read is noted. */
async function shipmentsOf(client: UpstreamClient, ids: readonly string[]): Promise<unknown[]> {
  const newest = [...new Set(ids)].sort((a, b) => Number(b) - Number(a)).slice(0, 5);
  return Promise.all(
    newest.map(id =>
      client
        .get(`/shipments/${encodePathParam(id, 'shipmentId')}`)
        .then(summariseShipment, (error: unknown) => ({ shipmentId: id, error: nestedFailureText(error) })),
    ),
  );
}

const idString = (value: unknown): string | null =>
  typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : typeof value === 'string' && /^\d+$/.test(value) ? value : null;

/** The shipment ids of a sales order's fulfillments that are not cancelled. */
function fulfillmentShipmentIds(order: unknown): string[] {
  const fulfillments = (order as { order_fulfillments?: unknown } | null)?.order_fulfillments;
  if (!Array.isArray(fulfillments)) return [];
  return fulfillments
    .filter(f => (f as { cancelled?: unknown })?.cancelled !== true)
    .map(f => idString((f as { shipment_id?: unknown })?.shipment_id))
    .filter((id): id is string => id !== null);
}

/** Ship one sales order with its shipment template, under the duplicate guard; the price of each shipment in the answer. */
export async function shipSalesOrder(client: UpstreamClient, input: { salesOrderId: string; allowDuplicate?: boolean }): Promise<unknown> {
  return guarded(client, ['sales_order', input.salesOrderId], 'this sales order', input.allowDuplicate, async () => {
    const order = await client.post(`/sales_orders/${encodePathParam(input.salesOrderId, 'salesOrderId')}/create_shipment`);
    return { booked: true, shipments: await shipmentsOf(client, fulfillmentShipmentIds(order)), costNote: COST_NOTE };
  });
}

/** Ship one fulfillment, under the duplicate guard; the price of its shipment in the answer. */
export async function shipFulfillment(client: UpstreamClient, input: { fulfillmentId: string; allowDuplicate?: boolean }): Promise<unknown> {
  return guarded(client, ['fulfillment', input.fulfillmentId], 'this fulfillment', input.allowDuplicate, async () => {
    const fulfillment = await client.post(`/fulfillments/${encodePathParam(input.fulfillmentId, 'fulfillmentId')}/create_shipment`);
    const id = idString((fulfillment as { shipment_id?: unknown } | null)?.shipment_id);
    return { booked: true, shipments: await shipmentsOf(client, id ? [id] : []), costNote: COST_NOTE };
  });
}

/** Our text for a row's error, redacted with the call's redactor. */
const describeError = (error: unknown): string => redactInScope(formatUnknownError(error));

/**
 * Ship many sales orders, one request per order. Every row is checked first (at most MAX_BOOKINGS_PER_CALL, no order
 * twice); a row booked less than DUPLICATE_WINDOW_MS ago is not sent (failed) unless the call allows duplicates.
 */
export async function shipSalesOrders(client: UpstreamClient, input: { items: Array<{ salesOrderId: string }>; allowDuplicate?: boolean }): Promise<BatchOutcome> {
  if (input.items.length > MAX_BOOKINGS_PER_CALL) {
    throw new FreightLimitError(`a call books at most ${MAX_BOOKINGS_PER_CALL} shipments, not ${input.items.length}.`);
  }
  return runBatch(input.items, {
    check: (item, index) =>
      input.items.findIndex(other => other.salesOrderId === item.salesOrderId) !== index ? 'the same sales order as an earlier row' : undefined,
    sendOne: async item => {
      const key = bookingKey(scopeOf(client), ['sales_order', item.salesOrderId]);
      if (input.allowDuplicate !== true && isRecent(key)) {
        throw new BatchRowNotSentError(
          `Not sent: this sales order was booked through this server less than ${DUPLICATE_WINDOW_MS / 60_000} minutes ago. Repeat it with allowDuplicate: true to book it again on purpose.`,
        );
      }
      let order: unknown;
      try {
        order = await rowWrite(client.post(`/sales_orders/${encodePathParam(item.salesOrderId, 'salesOrderId')}/create_shipment`));
      } catch (error) {
        if (!certainlyNotBooked(error)) remember(key);
        throw error;
      }
      remember(key);
      return { booked: true, shipments: await shipmentsOf(client, fulfillmentShipmentIds(order)), costNote: COST_NOTE };
    },
    describeError,
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Cancelling

export const cancelOutputShape = {
  cancelled: z.boolean().describe('Cancelled at Shipmondo.'),
  cancelledAtCarrier: z.boolean().nullable().describe('Cancelled at the carrier too; null when Shipmondo did not say.'),
  refunded: z.boolean().nullable().describe('Whether Shipmondo has refunded the freight; null when it did not say.'),
  refundNote: z.string(),
};

/** Cancel a shipment and say plainly whether the freight was refunded. */
export async function cancelShipment(client: UpstreamClient, input: { shipmentId: string }): Promise<unknown> {
  const answer = (await client.put(`/shipments/${encodePathParam(input.shipmentId, 'shipmentId')}/cancel`)) as Record<string, unknown> | null;
  const flag = (value: unknown): boolean | null => (typeof value === 'boolean' ? value : null);
  const cancelled = flag(answer?.cancelled) === true;
  const refunded = flag(answer?.refunded);
  const refundNote = !cancelled
    ? 'The shipment was not cancelled, so the freight stays paid.'
    : refunded === true
      ? 'The freight has been refunded to the account.'
      : refunded === false
        ? 'The freight has NOT been refunded yet. Shipmondo refunds it separately, once the carrier has confirmed the cancellation; cancelling does not trigger the refund itself.'
        : 'Shipmondo did not say whether the freight was refunded; check the balance movements (list_balance_movements).';
  return { cancelled, cancelledAtCarrier: flag(answer?.cancelled_at_carrier), refunded, refundNote };
}
