import { z } from 'zod/v4';
import { nestedFailureText } from '../errors.js';
import { encodePathParam } from '../path-params.js';
import { shipmentSummary, summariseShipment } from './api.js';
import type { UpstreamClient } from './client.js';
import { fulfillmentForm, fulfillmentSummaryShape, salesOrderForm, salesOrderSummary } from './forms.js';

/**
 * Lookups that answer an everyday question in one call: which orders still have to be shipped, and where an order is
 * (its shipments, tracking links and returns).
 */

// ---------------------------------------------------------------------------------------------------------------------
// Tracking

/**
 * The public tracking page of a carrier, by Shipmondo's carrier code, with `{n}` for the package number. Shipmondo's
 * API gives no tracking link itself; a carrier not listed gets none, and the package number is given instead.
 */
const TRACKING_PAGES: Readonly<Record<string, string>> = {
  gls: 'https://gls-group.eu/track/{n}',
  gls_de: 'https://gls-group.eu/track/{n}',
  post_nord: 'https://tracking.postnord.com/?id={n}',
  pdk: 'https://tracking.postnord.com/?id={n}',
  dao: 'https://www.dao.as/privat/find-din-pakke?stregkode={n}',
  bring: 'https://tracking.bring.com/tracking/{n}',
  dhl_express: 'https://www.dhl.com/global-en/home/tracking.html?tracking-id={n}',
  dhl_parcel: 'https://www.dhl.com/global-en/home/tracking.html?tracking-id={n}',
  deutsche_post: 'https://www.dhl.com/global-en/home/tracking.html?tracking-id={n}',
  ups: 'https://www.ups.com/track?tracknum={n}',
  fed_ex: 'https://www.fedex.com/fedextrack/?trknbr={n}',
  dpd: 'https://tracking.dpd.de/status/en_US/parcel/{n}',
  post_nl: 'https://jouw.postnl.nl/track-and-trace/{n}',
};

/** The carrier's public tracking page for a package number, or null when the carrier or number is not known. */
export function trackingLink(carrierCode: string | null, packageNumber: string | null): string | null {
  if (!carrierCode || !packageNumber || !/^[A-Za-z0-9-]{4,60}$/.test(packageNumber)) return null;
  const page = TRACKING_PAGES[carrierCode];
  return page ? page.replace('{n}', encodeURIComponent(packageNumber)) : null;
}

export const trackedShipment = z.strictObject({
  ...shipmentSummary.shape,
  trackingLink: z.string().nullable().describe("The carrier's public tracking page, when the carrier is known; else use the package number."),
});

function tracked(value: unknown): z.infer<typeof trackedShipment> {
  const summary = summariseShipment(value);
  return { ...summary, trackingLink: trackingLink(summary.carrierCode, summary.packageNumber) };
}

// ---------------------------------------------------------------------------------------------------------------------
// Orders still to ship

/** The order statuses of an order that is still to be shipped. */
const TO_SHIP = new Set(['open', 'processing', 'packed', 'on_hold']);
/** The payment statuses of a paid order, and of one whose amount is at least reserved. */
const PAID = new Set(['paid', 'marked_as_paid']);
const PAID_OR_AUTHORIZED = new Set(['paid', 'marked_as_paid', 'authorized']);
/** Rows per page when the server pages through sales orders itself. */
export const UNSHIPPED_PAGE_SIZE = 25;
/** The most pages one call reads. */
export const MAX_UNSHIPPED_PAGES = 8;

export const unshippedOutputShape = {
  orders: z.array(salesOrderSummary).describe('Orders still to ship (open, processing, packed or on hold, not fully shipped), newest first.'),
  ordersRead: z.number().describe('Sales orders read to find them.'),
  morePages: z.boolean().describe('True when there were more orders than were read: narrow with createdFrom, or read further with fromPage.'),
  nextPage: z.number().nullable().describe('The page to give as fromPage to read on.'),
  truncated: z.literal(true).optional(),
  truncatedNote: z.string().optional(),
};

/**
 * The sales orders still to be shipped. Shipmondo cannot filter on order status, so the server pages through
 * /sales_orders itself (25 a page, at most `pages` pages, not archived) and keeps the orders that are open,
 * processing, packed or on hold and not fully shipped.
 */
export async function listUnshippedOrders(
  client: UpstreamClient,
  input: { createdFrom?: string; createdTo?: string; includeOnHold?: boolean; payment?: 'paid' | 'paid_or_authorized'; pages?: number; fromPage?: number },
): Promise<unknown> {
  const pages = input.pages ?? 4;
  const first = input.fromPage ?? 1;
  const orders: Array<z.infer<typeof salesOrderSummary>> = [];
  let read = 0;
  let totalPages: number | null = null;
  let page = first;
  for (; page < first + pages; page += 1) {
    const result = await client.getPage<unknown>('/sales_orders', {
      archived: false,
      created_at_min: input.createdFrom,
      created_at_max: input.createdTo,
      page,
      per_page: UNSHIPPED_PAGE_SIZE,
    });
    const rows = Array.isArray(result.items) ? result.items : [];
    read += rows.length;
    totalPages = result.totalPages;
    for (const row of rows) {
      const order = salesOrderForm(row);
      const status = order.orderStatus ?? '';
      if (!TO_SHIP.has(status) || (status === 'on_hold' && input.includeOnHold === false)) continue;
      if (order.shippedPercent !== null && order.shippedPercent >= 100) continue;
      if (input.payment && !(input.payment === 'paid' ? PAID : PAID_OR_AUTHORIZED).has(order.paymentStatus ?? '')) continue;
      orders.push(order);
    }
    if (rows.length < UNSHIPPED_PAGE_SIZE || (totalPages !== null && page >= totalPages)) {
      page += 1;
      break;
    }
  }
  const lastRead = page - 1;
  const morePages = totalPages === null ? read === pages * UNSHIPPED_PAGE_SIZE : lastRead < totalPages;
  return { orders, ordersRead: read, morePages, nextPage: morePages ? lastRead + 1 : null };
}

// ---------------------------------------------------------------------------------------------------------------------
// Find an order

/** The most orders one lookup gives in full (an e-mail can match many). */
export const MAX_FOUND_ORDERS = 3;
/** The most shipments read per order. */
export const MAX_SHIPMENTS_PER_ORDER = 5;

const foundOrder = z.strictObject({
  order: salesOrderSummary,
  shipments: z.array(z.union([trackedShipment, z.strictObject({ shipmentId: z.string(), error: z.string() })])).describe('Outbound shipments, newest first, with tracking links.'),
  returns: z.strictObject({
    fulfillments: z.array(z.strictObject(fulfillmentSummaryShape)).describe('Return fulfillments, with the reasons and comments the customer gave.'),
    shipments: z.array(trackedShipment).describe('Return shipments.'),
  }),
});

export const findOrderOutputShape = {
  found: z.array(foundOrder).describe(`The matching orders, newest first; at most ${MAX_FOUND_ORDERS}.`),
  moreMatches: z.boolean().describe('True when more orders matched than are given.'),
  shipmentsWithoutOrder: z.array(trackedShipment).describe('Shipments with the package number that belong to no sales order (booked by hand).'),
  truncated: z.literal(true).optional(),
  truncatedNote: z.string().optional(),
};

const idOf = (value: unknown): string | null =>
  typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : typeof value === 'string' && /^\d{1,20}$/.test(value) ? value : null;

async function readShipments(client: UpstreamClient, ids: readonly string[]) {
  const newest = [...new Set(ids)].sort((a, b) => Number(b) - Number(a)).slice(0, MAX_SHIPMENTS_PER_ORDER);
  return Promise.all(
    newest.map(id =>
      client.get(`/shipments/${encodePathParam(id, 'shipmentId')}`).then(tracked, (error: unknown) => ({ shipmentId: id, error: nestedFailureText(error) })),
    ),
  );
}

async function describeOrder(client: UpstreamClient, raw: unknown): Promise<z.infer<typeof foundOrder>> {
  const o = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const fulfillments = (Array.isArray(o.order_fulfillments) ? o.order_fulfillments : []).filter(
    f => (f as { cancelled?: unknown })?.cancelled !== true,
  ) as Array<Record<string, unknown>>;
  const ids = fulfillments.map(f => idOf(f.shipment_id)).filter((id): id is string => id !== null);
  const shipments = await readShipments(client, ids);
  const isReturn = (s: unknown) => typeof s === 'object' && s !== null && 'isReturn' in s && (s as { isReturn: boolean }).isReturn;
  return {
    order: salesOrderForm(raw),
    shipments: shipments.filter(s => !isReturn(s)),
    returns: {
      fulfillments: fulfillments.filter(f => f.type === 'return').map(fulfillmentForm),
      shipments: shipments.filter(isReturn) as Array<z.infer<typeof trackedShipment>>,
    },
  };
}

/** Thrown when find_order is not given exactly one thing to look up by; nothing was read. */
export class LookupInputError extends Error {
  constructor() {
    super('Give exactly one of orderNumber, customerEmail, deliveryEmail, deliveryMobile and packageNumber. Nothing was looked up.');
    this.name = 'LookupInputError';
  }
}

/**
 * Find an order by the webshop's order number, the customer's billing e-mail, the delivery e-mail or mobile number, or
 * a package number, and give in one answer the order, its shipments with tracking links, and its returns.
 */
export async function findOrder(
  client: UpstreamClient,
  input: { orderNumber?: string; customerEmail?: string; deliveryEmail?: string; deliveryMobile?: string; packageNumber?: string },
): Promise<unknown> {
  const given = [input.orderNumber, input.customerEmail, input.deliveryEmail, input.deliveryMobile, input.packageNumber].filter(value => value !== undefined).length;
  if (given !== 1) throw new LookupInputError();
  let orders: unknown[] = [];
  let moreMatches = false;
  let shipmentsWithoutOrder: Array<z.infer<typeof trackedShipment>> = [];

  const ordersBy = async (query: Record<string, string>) => {
    const page = await client.getPage<unknown>('/sales_orders', { ...query, per_page: MAX_FOUND_ORDERS + 1 });
    const rows = Array.isArray(page.items) ? page.items : [];
    moreMatches = moreMatches || rows.length > MAX_FOUND_ORDERS;
    return rows.slice(0, MAX_FOUND_ORDERS);
  };

  if (input.orderNumber !== undefined) orders = await ordersBy({ order_id: input.orderNumber });
  else if (input.customerEmail !== undefined) orders = await ordersBy({ bill_to_email: input.customerEmail });
  else if (input.deliveryEmail !== undefined) orders = await ordersBy({ ship_to_email: input.deliveryEmail });
  else if (input.deliveryMobile !== undefined) orders = await ordersBy({ ship_to_mobile: input.deliveryMobile });
  else if (input.packageNumber !== undefined) {
    const found = await client.get<unknown>('/shipments', { package_number: input.packageNumber, per_page: 5 });
    const shipments = (Array.isArray(found) ? found : []).slice(0, 5);
    const orderNumbers = [...new Set(shipments.map(s => summariseShipment(s).orderId).filter((n): n is string => n !== null))];
    for (const orderNumber of orderNumbers.slice(0, MAX_FOUND_ORDERS)) orders.push(...(await ordersBy({ order_id: orderNumber })));
    orders = orders.slice(0, MAX_FOUND_ORDERS);
    shipmentsWithoutOrder = shipments.filter(s => summariseShipment(s).orderId === null).map(tracked);
  }

  const found = [];
  for (const order of orders) found.push(await describeOrder(client, order));
  return { found, moreMatches, shipmentsWithoutOrder };
}
