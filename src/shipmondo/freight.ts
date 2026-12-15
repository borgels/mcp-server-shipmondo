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
 * - Cancelling says whether Shipmondo has refunded the freight, and never promises that it will.
 */

/** A repeated booking is refused within this window, and the bookings of an account are counted over it. */
export const DUPLICATE_WINDOW_MS = 10 * 60 * 1000;
/** The window over which the bookings of one account are counted (MAX_BOOKINGS_PER_WINDOW). */
export const BOOKING_WINDOW_MS = DUPLICATE_WINDOW_MS;
/** The most parcels (the sum of their quantities) one shipment may have. */
export const MAX_PARCELS_PER_SHIPMENT = 10;
/**
 * The most shipments one account may book through this process within BOOKING_WINDOW_MS, whatever the number of calls;
 * a batch counts its rows. It is also the most one call may book.
 */
export const MAX_BOOKINGS_PER_WINDOW = 25;
/** The most shipments one call may book; the same as the limit per window. */
export const MAX_BOOKINGS_PER_CALL = MAX_BOOKINGS_PER_WINDOW;
/** Hashes kept at most; the oldest go first. */
const MAX_REMEMBERED = 10_000;

/**
 * Booking hash → when its window ends. Process-wide, so a host that makes one instance per call is covered too. Only a
 * host can hold these guards across processes: it reads the limits and booking keys from the gateway
 * (shipmondoFreightGuards, freightBookingKeys).
 */
const recent = new Map<string, number>();
/** Account scope → the bookings counted in its window (one entry each, removed when released or expired). */
const counted = new Map<string, Array<{ until: number }>>();

function prune(now: number): void {
  for (const [key, until] of recent) {
    if (until > now && recent.size <= MAX_REMEMBERED) break;
    recent.delete(key);
  }
  for (const [scope, slots] of counted) {
    const live = slots.filter(slot => slot.until > now);
    if (live.length === 0) counted.delete(scope);
    else if (live.length !== slots.length) counted.set(scope, live);
  }
}

const normalPart = (part: unknown) => (typeof part === 'string' ? part.trim().toLowerCase().replace(/\s+/g, ' ') : String(part ?? ''));

/** The hash of one booking on one account: nothing of the booking or the account can be read back from it. */
export function bookingKey(scope: string, parts: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify([scope, ...parts.map(normalPart)])).digest('hex');
}

/** For tests: forget every booking. */
export function forgetBookings(): void {
  recent.clear();
  counted.clear();
}

/** The bookings of an account counted in its window now. */
function bookingsInWindow(scope: string, now = Date.now()): number {
  prune(now);
  return counted.get(scope)?.length ?? 0;
}

/** Thrown when the same booking was made less than DUPLICATE_WINDOW_MS ago; nothing was sent. */
export class DuplicateBookingError extends Error {
  constructor(what: string) {
    super(
      `Refused: ${what} was booked through this server less than ${DUPLICATE_WINDOW_MS / 60_000} minutes ago, or is being booked right now, so this looks like a repeated call. Nothing was booked and no freight was bought. Check list_shipments first; to book another one on purpose, repeat the call with allowDuplicate: true.`,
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

const windowLimitText = () =>
  `this account has booked ${MAX_BOOKINGS_PER_WINDOW} shipments through this server in the last ${BOOKING_WINDOW_MS / 60_000} minutes, the most allowed. Wait, or book the rest in Shipmondo itself.`;

/** Whether an error after a booking request means it was certainly not made (a 4xx other than 408). */
function certainlyNotBooked(error: unknown): boolean {
  const status = errorStatus(error);
  return status !== undefined && status >= 400 && status < 500 && status !== 408;
}

/** The account a client books on, for the booking hash. A client without one (a test double) shares one scope. */
function scopeOf(client: UpstreamClient): string {
  return client.bookingScope ?? 'unscoped';
}

/** A booking held before it is sent; released when it was certainly not made. */
interface Reservation {
  release(): void;
}

/**
 * Hold one booking before anything is sent, synchronously, so two equal calls at the same time in this process cannot
 * both get through: refused when the same booking is recent or in flight (unless allowed), or when the account has used
 * its bookings for the window.
 */
function reserve(
  client: UpstreamClient,
  parts: readonly unknown[],
  what: string,
  allowDuplicate: boolean | undefined,
  options: { counted?: boolean; repeated?: (what: string) => Error } = {},
): Reservation {
  const now = Date.now();
  const scope = scopeOf(client);
  const key = bookingKey(scope, parts);
  const isCounted = options.counted !== false;
  prune(now);
  const until = recent.get(key);
  if (allowDuplicate !== true && until !== undefined && until > now) throw (options.repeated ?? (w => new DuplicateBookingError(w)))(what);
  if (isCounted && bookingsInWindow(scope, now) >= MAX_BOOKINGS_PER_WINDOW) throw new FreightLimitError(windowLimitText());
  const slot = { until: now + BOOKING_WINDOW_MS };
  const previous = recent.get(key);
  recent.delete(key);
  recent.set(key, now + DUPLICATE_WINDOW_MS);
  if (isCounted) counted.set(scope, [...(counted.get(scope) ?? []), slot]);
  return {
    release: () => {
      if (previous !== undefined && previous > Date.now()) recent.set(key, previous);
      else recent.delete(key);
      const slots = counted.get(scope);
      if (isCounted && slots) counted.set(scope, slots.filter(s => s !== slot));
    },
  };
}

/** Run one booking under the guards: held before it is sent, released only when it was certainly not made. */
export async function guarded<T>(client: UpstreamClient, parts: readonly unknown[], what: string, allowDuplicate: boolean | undefined, book: () => Promise<T>): Promise<T> {
  const reservation = reserve(client, parts, what, allowDuplicate);
  try {
    return await book();
  } catch (error) {
    if (certainlyNotBooked(error)) reservation.release();
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Payments: the same capture or refund is not repeated within the window

/** Thrown when the same capture or refund was made less than DUPLICATE_WINDOW_MS ago; nothing was sent. */
export class DuplicatePaymentError extends Error {
  constructor(what: string) {
    super(
      `Refused: ${what} was made through this server less than ${DUPLICATE_WINDOW_MS / 60_000} minutes ago, or is being made right now, so this looks like a repeated call. Nothing was sent and no money moved. Check the order first (get_sales_order shows the amounts captured and refunded); to do it again on purpose, repeat the call with allowDuplicate: true.`,
    );
    this.name = 'DuplicatePaymentError';
  }
}

/** The amount of a capture or refund in a key: "200", "200.0" and "200.00" are one amount; none is the remaining amount. */
function amountKey(amount: unknown): string {
  return typeof amount === 'string' && /^\d+(?:\.\d+)?$/.test(amount) ? Number(amount).toFixed(2) : 'remaining';
}

/** What identifies one capture or refund: the action, the sales order and the amount. */
export function paymentParts(toolName: string, input: Record<string, unknown>): readonly unknown[] | null {
  const name = toolName.replace(/^shipmondo_/, '');
  if (name !== 'capture_payment' && name !== 'refund_payment') return null;
  return [name === 'capture_payment' ? 'capture' : 'refund', input.salesOrderId, amountKey(input.amount)];
}

/**
 * Run one capture or refund under the duplicate guard: the same action on the same order with the same amount is
 * refused within DUPLICATE_WINDOW_MS unless allowed. Held before it is sent, released only when it was certainly not
 * made. It is not counted with the freight bookings.
 */
export async function guardedPayment<T>(client: UpstreamClient, toolName: string, input: Record<string, unknown>, what: string, run: () => Promise<T>): Promise<T> {
  const parts = paymentParts(toolName, input);
  if (!parts) return run();
  const reservation = reserve(client, parts, what, input.allowDuplicate === true, { counted: false, repeated: w => new DuplicatePaymentError(w) });
  try {
    return await run();
  } catch (error) {
    if (certainlyNotBooked(error)) reservation.release();
    throw error;
  }
}

/**
 * The key of the capture or refund a call would make, as SHA-256 hex (none for any other tool), for a host that holds
 * the duplicate guard across processes.
 */
export function paymentRepeatKeys(toolName: string, input: Record<string, unknown>): string[] {
  const parts = paymentParts(toolName, input);
  return parts ? [bookingKey('', parts)] : [];
}

// ---------------------------------------------------------------------------------------------------------------------
// The booking keys, for a host that holds the guards across processes

/** What identifies one booking of a tool, from its input; the account is added by whoever keeps the keys. */
export function bookingParts(toolName: string, input: Record<string, unknown>): Array<readonly unknown[]> {
  const name = toolName.replace(/^shipmondo_/, '');
  const object = (value: unknown) => (typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {});
  switch (name) {
    case 'create_shipment': {
      const receiver = object(input.receiver);
      return [['shipment', receiver.name, receiver.address1, receiver.zipcode, receiver.countryCode, input.reference ?? '', input.originShipmentId ?? '', input.productCode]];
    }
    case 'create_return_label':
      return [['return', input.shipmentId, input.productCode]];
    case 'ship_sales_order':
      return [['sales_order', input.salesOrderId]];
    case 'ship_fulfillment':
      return [['fulfillment', input.fulfillmentId]];
    case 'close_bulk_waybill':
      return [['bulk_waybill', input.waybillId]];
    case 'ship_sales_orders':
      return (Array.isArray(input.items) ? input.items : []).map(item => ['sales_order', object(item).salesOrderId]);
    default:
      return [];
  }
}

/**
 * The keys of the bookings a call would make, one per shipment (a batch: one per row), as SHA-256 hex; none for a
 * tool that books nothing. The same booking gives the same key. A host that runs several processes keeps these per
 * tenant, together with the limits in shipmondoFreightGuards, to refuse repeats and count bookings across them.
 */
export function freightBookingKeys(toolName: string, input: Record<string, unknown>): string[] {
  return bookingParts(toolName, input).map(parts => bookingKey('', parts));
}

/** The freight guards this server holds in each process, for a host that holds them across processes. */
export const FREIGHT_GUARDS = Object.freeze({
  duplicateWindowMs: DUPLICATE_WINDOW_MS,
  bookingWindowMs: BOOKING_WINDOW_MS,
  maxBookingsPerWindow: MAX_BOOKINGS_PER_WINDOW,
  maxBookingsPerCall: MAX_BOOKINGS_PER_CALL,
  maxParcelsPerShipment: MAX_PARCELS_PER_SHIPMENT,
  heldPer: 'process' as const,
});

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
  const [parts] = bookingParts('create_shipment', input as unknown as Record<string, unknown>);
  const { allowDuplicate, ...booking } = input;
  return guarded(client, parts!, 'the same shipment (same receiver, reference and product)', allowDuplicate, () => quoteAndBook(client, booking));
}

/** The exact price first, then the booking. A quote that fails does not stop the booking; it is only missing. */
async function quoteAndBook(client: UpstreamClient, booking: CreateShipmentInput) {
  const quote = await client.post('/quotes', quoteBody(booking)).then(quoteForm, () => null);
  const shipment = await client.post('/shipments', shipmentBody(booking));
  return { booked: true as const, shipment: summariseShipment(shipment), quote, costNote: COST_NOTE };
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
  const left = MAX_BOOKINGS_PER_WINDOW - bookingsInWindow(scopeOf(client));
  if (input.items.length > left) {
    throw new FreightLimitError(
      `this account may book ${Math.max(left, 0)} more shipments through this server in the next minutes (at most ${MAX_BOOKINGS_PER_WINDOW} per ${BOOKING_WINDOW_MS / 60_000} minutes), not ${input.items.length}.`,
    );
  }
  return runBatch(input.items, {
    check: (item, index) =>
      input.items.findIndex(other => other.salesOrderId === item.salesOrderId) !== index ? 'the same sales order as an earlier row' : undefined,
    sendOne: async item => {
      let reservation: Reservation;
      try {
        reservation = reserve(client, ['sales_order', item.salesOrderId], 'this sales order', input.allowDuplicate);
      } catch (error) {
        // Held back before anything was sent: the row failed for certain.
        throw new BatchRowNotSentError(`Not sent: ${(error as Error).message.replace(/^Refused: /, '')}`);
      }
      let order: unknown;
      try {
        order = await rowWrite(client.post(`/sales_orders/${encodePathParam(item.salesOrderId, 'salesOrderId')}/create_shipment`));
      } catch (error) {
        if (certainlyNotBooked(error)) reservation.release();
        throw error;
      }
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
        ? 'The freight has NOT been refunded. If it does not come back by itself once the carrier has confirmed the cancellation, it must be refunded in Shipmondo; check the balance movements (list_balance_movements).'
        : 'Shipmondo did not say whether the freight was refunded; check the balance movements (list_balance_movements).';
  return { cancelled, cancelledAtCarrier: flag(answer?.cancelled_at_carrier), refunded, refundNote };
}

// ---------------------------------------------------------------------------------------------------------------------
// Return labels

/** Thrown when a return label cannot be made from the original shipment; nothing was booked. */
export class ReturnNotPossibleError extends Error {
  constructor(reason: string) {
    super(`Refused: no return label was made, because ${reason}. Nothing was booked.`);
    this.name = 'ReturnNotPossibleError';
  }
}

type Party = Record<string, unknown>;
const object = (value: unknown): Party => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Party) : {});
const text = (value: unknown, max: number): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const clean = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return clean ? clean.slice(0, max) : undefined;
};

/** A party of a shipment (from `parties`, else the older field) as an address to book with; null when incomplete. */
function partyAddress(shipment: Party, type: 'sender' | 'receiver') {
  const parties = Array.isArray(shipment.parties) ? shipment.parties.map(object) : [];
  const p = parties.find(party => party.type === type) ?? object(shipment[type]);
  const countryCode = typeof p.country_code === 'string' && /^[A-Z]{2}$/.test(p.country_code) ? p.country_code : undefined;
  const email = text(p.email, 200);
  const address = {
    name: text(p.name, 100),
    attention: text(p.attention, 100),
    address1: text(p.address1, 100),
    address2: text(p.address2, 100),
    zipcode: text(p.zipcode ?? p.postal_code, 20),
    city: text(p.city, 60),
    state: text(p.state, 60),
    countryCode,
    email: email && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) ? email : undefined,
    mobile: text(p.mobile ?? p.phone, 30),
  };
  if (!address.name || !address.address1 || !address.zipcode || !address.city || !address.countryCode) return null;
  return compact(address) as CreateShipmentInput['sender'];
}

/**
 * Book a return label for a shipment: the customer (the original receiver) is the sender, the original sender is the
 * receiver, and the label is e-mailed to the customer's own e-mail on the shipment (never to a free address). Booked
 * like create_shipment: the exact price first, under the duplicate guard and the parcel limit.
 */
export async function createReturnLabel(
  client: UpstreamClient,
  input: { shipmentId: string; productCode: string; parcels?: CreateShipmentInput['parcels']; servicePointId?: string; emailCustomer?: boolean; allowDuplicate?: boolean },
): Promise<unknown> {
  const original = object(await client.get(`/shipments/${encodePathParam(input.shipmentId, 'shipmentId')}`));
  const customer = partyAddress(original, 'receiver');
  const shop = partyAddress(original, 'sender');
  if (!customer || !shop) throw new ReturnNotPossibleError("the original shipment's sender or receiver address could not be read");
  const emailCustomer = input.emailCustomer !== false;
  if (emailCustomer && !customer.email) {
    throw new ReturnNotPossibleError('the customer has no e-mail on the original shipment; give emailCustomer: false and send the label yourself');
  }
  const parcels =
    input.parcels ??
    (Array.isArray(original.parcels) ? original.parcels.map(object) : [])
      .map(p => ({ quantity: typeof p.quantity === 'number' ? p.quantity : 1, weightGrams: typeof p.weight === 'number' ? p.weight : 0 }))
      .filter(p => p.weightGrams > 0);
  if (parcels.length === 0) throw new ReturnNotPossibleError('the parcels of the original shipment could not be read; give parcels');
  const parcelTotal = parcelCount(parcels);
  if (parcelTotal > MAX_PARCELS_PER_SHIPMENT) {
    throw new FreightLimitError(`a shipment takes at most ${MAX_PARCELS_PER_SHIPMENT} parcels per call, not ${parcelTotal}.`);
  }
  const [parts] = bookingParts('create_return_label', input);
  const booked = await guarded(client, parts!, 'a return of this shipment with this product', input.allowDuplicate, () =>
    quoteAndBook(client, {
      productCode: input.productCode,
      sender: customer,
      receiver: shop,
      parcels,
      originShipmentId: input.shipmentId,
      servicePointId: input.servicePointId,
      reference: text(original.reference, 30),
      sendLabelToSender: emailCustomer,
    }),
  );
  return { ...booked, labelEmailedTo: emailCustomer ? 'customer' : null };
}

export const returnLabelOutputShape = {
  ...bookingOutputShape,
  labelEmailedTo: z.literal('customer').nullable().describe("Set when the label was e-mailed to the customer's own e-mail on the original shipment."),
};
