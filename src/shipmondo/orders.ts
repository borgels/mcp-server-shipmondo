import { nestedFailureText } from '../errors.js';
import { encodePathParam } from '../path-params.js';
import type { QueryValue, UpstreamClient } from './client.js';
import { fulfillmentForm, MAX_FULFILLMENTS, salesOrderDetailForm, salesOrderForm, shipmentForm } from './forms.js';
import { orderLineBody, type SalesOrderLineInput } from './api.js';
import { compact, toShipmondoAddress, type AddressInput } from './shapes.js';

/** Sales orders and shipments read in the fixed forms of src/shipmondo/forms.ts. */

export async function listSalesOrders(client: UpstreamClient, query: Record<string, QueryValue>): Promise<unknown> {
  const page = await client.getPage<unknown>('/sales_orders', query);
  const rows = Array.isArray(page.items) ? page.items : [];
  return { salesOrders: rows.map(salesOrderForm), page: page.page, totalPages: page.totalPages, totalCount: page.totalCount };
}

const orderPath = (id: string) => `/sales_orders/${encodePathParam(id, 'salesOrderId')}`;

/** A sales order with its lines and, when asked, its fulfillments read separately; a failed second read is noted. */
export async function getSalesOrder(client: UpstreamClient, input: { salesOrderId: string; includeFulfillments?: boolean }): Promise<unknown> {
  const order = salesOrderDetailForm(await client.get(orderPath(input.salesOrderId)));
  if (!input.includeFulfillments) return { order };
  const fulfillments = await client.get(`${orderPath(input.salesOrderId)}/fulfillments`).then(
    rows => (Array.isArray(rows) ? rows.slice(0, MAX_FULFILLMENTS).map(fulfillmentForm) : []),
    (error: unknown) => ({ error: nestedFailureText(error) }),
  );
  return { order, fulfillments };
}

export async function getShipment(client: UpstreamClient, input: { shipmentId: string }): Promise<unknown> {
  return { shipment: shipmentForm(await client.get(`/shipments/${encodePathParam(input.shipmentId, 'shipmentId')}`)) };
}

export interface UpdateSalesOrderInput {
  salesOrderId: string;
  orderStatus?: 'open' | 'on_hold' | 'cancelled';
  shipmentTemplateId?: string;
  packagingId?: string;
  assignedStaffAccountId?: string;
  tags?: string[];
}

/** Change a sales order. Its delivery address is not changed here, only with updateDeliveryAddress. */
export async function updateSalesOrder(client: UpstreamClient, input: UpdateSalesOrderInput): Promise<unknown> {
  const answer = await client.put(
    orderPath(input.salesOrderId),
    compact({
      order_status: input.orderStatus,
      shipment_template_id: input.shipmentTemplateId === undefined ? undefined : Number(input.shipmentTemplateId),
      sales_order_packaging_id: input.packagingId === undefined ? undefined : Number(input.packagingId),
      assigned_staff_account_id: input.assignedStaffAccountId === undefined ? undefined : Number(input.assignedStaffAccountId),
      tags: input.tags,
    }),
  );
  return { order: salesOrderDetailForm(answer) };
}

/**
 * Send a sales order to a new delivery address. A tool of its own, so a host decides who may redirect a parcel apart
 * from who may change an order; its audit record says deliveryAddressChanged.
 */
export async function updateDeliveryAddress(client: UpstreamClient, input: { salesOrderId: string; shipTo: AddressInput & { instruction?: string } }): Promise<unknown> {
  const answer = await client.put(orderPath(input.salesOrderId), { ship_to: toShipmondoAddress(input.shipTo) });
  return { order: salesOrderDetailForm(answer) };
}

export interface ServicePointInput {
  id: string;
  name: string;
  address1: string;
  address2?: string;
  zipcode: string;
  city: string;
  countryCode: string;
}

/**
 * Send a sales order to another service point (parcel shop). A tool of its own, like the delivery address, so a host
 * decides who may redirect a parcel; its audit record says servicePointChanged.
 */
export async function updateServicePoint(client: UpstreamClient, input: { salesOrderId: string; servicePoint: ServicePointInput }): Promise<unknown> {
  const sp = input.servicePoint;
  const answer = await client.put(orderPath(input.salesOrderId), {
    service_point: compact({ id: sp.id, name: sp.name, address1: sp.address1, address2: sp.address2, zipcode: sp.zipcode, city: sp.city, country_code: sp.countryCode }),
  });
  return { order: salesOrderDetailForm(answer) };
}

/** Thrown when the lines of a sales order are not changed; nothing was sent. */
export class LinesNotChangeableError extends Error {
  constructor(reason: string) {
    super(`Refused: the order lines were not changed, because ${reason}. Nothing was changed.`);
    this.name = 'LinesNotChangeableError';
  }
}

export interface UpdateOrderLinesInput {
  salesOrderId: string;
  change?: Array<{ lineId: string; quantity?: number; unitPriceExcludingVat?: string; vatPercent?: string; unitWeightGrams?: number }>;
  add?: SalesOrderLineInput[];
}

const idOf = (value: unknown): string | null =>
  typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : typeof value === 'string' && /^\d+$/.test(value) ? value : null;

/**
 * Change, remove (quantity 0) or add lines on a sales order that has not been packed or shipped. Shipmondo changes
 * lines only on an open order; the order is read right before, and the change is refused when it is not open, has
 * shipped anything, has a fulfillment that is not cancelled, or a line id is not one of its lines. Every check fails
 * closed: an answer without the expected fields is refused.
 */
export async function updateOrderLines(client: UpstreamClient, input: UpdateOrderLinesInput): Promise<unknown> {
  const change = input.change ?? [];
  const add = input.add ?? [];
  if (change.length === 0 && add.length === 0) throw new LinesNotChangeableError('neither change nor add was given');
  const read = await client.get(orderPath(input.salesOrderId));
  if (read === null || typeof read !== 'object' || Array.isArray(read)) throw new LinesNotChangeableError('the order could not be read');
  const order = read as Record<string, unknown>;
  if (idOf(order.id) !== input.salesOrderId) throw new LinesNotChangeableError('the order could not be read');
  if (order.order_status !== 'open') {
    throw new LinesNotChangeableError('the order is not open (Shipmondo changes lines only on an open order), or that could not be read');
  }
  if (order.shipped_percent !== 0 && order.shipped_percent !== '0') throw new LinesNotChangeableError('something on the order has been shipped, or that could not be read');
  const fulfillments = order.order_fulfillments;
  if (fulfillments !== undefined && (!Array.isArray(fulfillments) || fulfillments.some(f => (f as { cancelled?: unknown } | null)?.cancelled !== true))) {
    throw new LinesNotChangeableError('the order has been packed (it has a fulfillment); cancel the fulfillment first');
  }
  if (!Array.isArray(order.order_lines)) throw new LinesNotChangeableError('its lines could not be read');
  const lineIds = new Set(order.order_lines.map(line => idOf((line as { id?: unknown } | null)?.id)).filter((id): id is string => id !== null));
  const seen = new Set<string>();
  for (const line of change) {
    if (!lineIds.has(line.lineId)) throw new LinesNotChangeableError(`line ${line.lineId} is not a line of this order (get_sales_order lists them)`);
    if (seen.has(line.lineId)) throw new LinesNotChangeableError(`line ${line.lineId} is given twice`);
    seen.add(line.lineId);
  }
  const payment = (order.payment_details ?? {}) as Record<string, unknown>;
  const currency = typeof payment.currency_code === 'string' && /^[A-Z]{3}$/.test(payment.currency_code) ? payment.currency_code : undefined;
  const answer = await client.put(orderPath(input.salesOrderId), {
    order_lines: [
      ...change.map(line =>
        compact({
          id: Number(line.lineId),
          quantity: line.quantity,
          unit_price_excluding_vat: line.unitPriceExcludingVat,
          vat_percent: line.vatPercent,
          unit_weight: line.unitWeightGrams,
        }),
      ),
      ...add.map(line => orderLineBody(line, currency)),
    ],
  });
  return { order: salesOrderDetailForm(answer) };
}
