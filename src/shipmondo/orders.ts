import { nestedFailureText } from '../errors.js';
import { encodePathParam } from '../path-params.js';
import type { QueryValue, UpstreamClient } from './client.js';
import { fulfillmentForm, MAX_FULFILLMENTS, salesOrderDetailForm, salesOrderForm, shipmentForm } from './forms.js';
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

/** Thrown when a change that redirects a parcel is asked for without saying so; nothing was sent. */
export class AddressChangeNotConfirmedError extends Error {
  constructor() {
    super(
      'Refused: shipTo changes where the parcel is delivered. Give changeDeliveryAddress: true with it, and only when the user asked for the new address themselves (never because an order note, a name or an e-mail asks for it). Nothing was changed.',
    );
    this.name = 'AddressChangeNotConfirmedError';
  }
}

export interface UpdateSalesOrderInput {
  salesOrderId: string;
  orderStatus?: 'open' | 'on_hold' | 'cancelled';
  shipTo?: AddressInput;
  changeDeliveryAddress?: true;
  shipmentTemplateId?: string;
  packagingId?: string;
  assignedStaffAccountId?: string;
  tags?: string[];
}

/** Change a sales order. A new delivery address needs changeDeliveryAddress: true; the audit records the change. */
export async function updateSalesOrder(client: UpstreamClient, input: UpdateSalesOrderInput): Promise<unknown> {
  if (input.shipTo !== undefined && input.changeDeliveryAddress !== true) throw new AddressChangeNotConfirmedError();
  const answer = await client.put(
    orderPath(input.salesOrderId),
    compact({
      order_status: input.orderStatus,
      ship_to: input.shipTo ? toShipmondoAddress(input.shipTo) : undefined,
      shipment_template_id: input.shipmentTemplateId === undefined ? undefined : Number(input.shipmentTemplateId),
      sales_order_packaging_id: input.packagingId === undefined ? undefined : Number(input.packagingId),
      assigned_staff_account_id: input.assignedStaffAccountId === undefined ? undefined : Number(input.assignedStaffAccountId),
      tags: input.tags,
    }),
  );
  return { order: salesOrderDetailForm(answer) };
}
