import { z } from 'zod/v4';
import { EXTERNAL_LIMITS, externalText } from './external-text.js';
import { rowWrite, runBatch, type BatchOutcome } from '../batch.js';
import { formatUnknownError, nestedFailuresAsStatus, nestedFailureText } from '../errors.js';
import { encodePathParam } from '../path-params.js';
import type { Page, QueryValue, UpstreamClient } from './client.js';
import { redactInScope } from './policy.js';
import { compact, toShipmondoAddress, toShipmondoParcel, toShipmondoParty, type AddressInput, type ParcelInput } from './shapes.js';

/**
 * Shipmondo API calls. Thin: build the path from validated input, call the client, return the response, or map it into
 * a tool's fixed form. Every caller-supplied path segment goes through encodePathParam.
 */

type Query = Record<string, QueryValue>;

const path = (template: string, ...ids: Array<[string, string]>): string => {
  let out = template;
  for (const [name, value] of ids) out = out.replace(`{${name}}`, encodePathParam(value, name));
  return out;
};

/** A page of a list as the tools give it: the rows and where in the list they are. */
export async function listPage(client: UpstreamClient, p: string, query: Query): Promise<unknown> {
  const page: Page<unknown> = await client.getPage(p, query);
  return {
    items: nestedFailuresAsStatus(page.items),
    page: page.page,
    perPage: page.perPage,
    totalCount: page.totalCount,
    totalPages: page.totalPages,
  };
}

export async function get(client: UpstreamClient, template: string, ids: Array<[string, string]> = [], query?: Query): Promise<unknown> {
  return nestedFailuresAsStatus(await client.get(path(template, ...ids), query));
}

// ---------------------------------------------------------------------------------------------------------------------
// Fixed forms

const str = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);
const idString = (value: unknown): string | null =>
  typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : typeof value === 'string' && value !== '' ? value : null;
const int = (value: unknown): number | null => (typeof value === 'number' && Number.isSafeInteger(value) ? value : null);

/**
 * An amount as a decimal string, never rounded: a number with at most two decimals gets two ("1000.50"); any other
 * number keeps all its digits; a string that is a decimal is kept as it is. Anything else is null.
 */
export function amountString(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const cents = Math.round(value * 100);
    return Math.abs(cents / 100 - value) < 1e-9 ? (cents / 100).toFixed(2) : String(value);
  }
  if (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value)) return value;
  return null;
}

export const connectionOutputShape = {
  connected: z.literal(true).describe('The API user and key were accepted.'),
  accountName: z.string().nullable().describe("The account's company name."),
  countryCode: z.string().nullable(),
};

/** The connection check: the account's name, nothing else. */
export async function checkConnection(client: UpstreamClient): Promise<unknown> {
  const account = (await client.get('/account/')) as Record<string, unknown> | null;
  return { connected: true, accountName: str(account?.name), countryCode: str(account?.country_code) };
}

export const balanceOutputShape = {
  amount: z.string().nullable().describe('Prepaid balance as a decimal string ("1000.50"); negative is owed. Not rounded.'),
  currencyCode: z.string().nullable().describe('ISO 4217 code.'),
  updatedAt: z.string().nullable().describe('When the balance was read, ISO 8601.'),
};

export async function getBalance(client: UpstreamClient): Promise<unknown> {
  const balance = (await client.get('/account/balance')) as Record<string, unknown> | null;
  return { amount: amountString(balance?.amount), currencyCode: str(balance?.currency_code), updatedAt: str(balance?.updated_at) };
}

export const shipmentSummary = z.strictObject({
  id: z.string().nullable(),
  createdAt: z.string().nullable(),
  carrierCode: z.string().nullable(),
  productCode: z.string().nullable(),
  packageNumber: z.string().nullable().describe("The carrier's shipment number, for tracking."),
  reference: z.string().nullable(),
  orderId: z.string().nullable().describe('Order number from the webshop, when the shipment came from an order.'),
  receiverName: z.string().nullable(),
  receiverZipcode: z.string().nullable(),
  receiverCity: z.string().nullable(),
  receiverCountry: z.string().nullable(),
  servicePointName: z.string().nullable(),
  parcels: z.number().nullable().describe('Number of parcels.'),
  weightGrams: z.number().nullable().describe('Total weight in grams.'),
  price: z.string().nullable().describe('Price including VAT as a decimal string, as Shipmondo gave it.'),
  sourceType: z.string().nullable().describe('manual, imported, fulfillment, return, repurchase, api or address_book.'),
  isReturn: z.boolean().describe('True for a return shipment.'),
  returnShipmentId: z.string().nullable().describe('The return made for this shipment, if any.'),
});

export const shipmentListOutputShape = {
  shipments: z.array(shipmentSummary),
  page: z.number().nullable(),
  totalPages: z.number().nullable(),
  totalCount: z.number().nullable(),
  truncated: z.literal(true).optional().describe('Set when rows were left out to keep the answer small.'),
  truncatedNote: z.string().optional(),
};

/** One shipment in the short form of list_shipments. */
export function summariseShipment(value: unknown): z.infer<typeof shipmentSummary> {
  const L = EXTERNAL_LIMITS;
  const s = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
  const receiver = (typeof s.receiver === 'object' && s.receiver !== null ? s.receiver : {}) as Record<string, unknown>;
  const servicePoint = (typeof s.service_point === 'object' && s.service_point !== null ? s.service_point : {}) as Record<string, unknown>;
  const parcels = Array.isArray(s.parcels) ? (s.parcels as Array<Record<string, unknown>>) : null;
  let count: number | null = null;
  let weight: number | null = null;
  if (parcels) {
    count = 0;
    weight = 0;
    for (const p of parcels) {
      const quantity = int(p?.quantity) ?? 1;
      count += quantity;
      const w = int(p?.weight);
      weight = weight === null || w === null ? null : weight + w * quantity;
    }
  }
  return {
    id: idString(s.id),
    createdAt: str(s.created_at),
    carrierCode: externalText(s.carrier_code, L.code),
    productCode: externalText(s.product_code, L.code),
    packageNumber: externalText(s.pkg_no, L.code),
    reference: externalText(s.reference, L.code),
    orderId: externalText(s.order_id, L.code),
    receiverName: externalText(receiver.name, L.name),
    receiverZipcode: externalText(receiver.zipcode ?? receiver.postal_code, L.zipcode),
    receiverCity: externalText(receiver.city, L.city),
    receiverCountry: externalText(receiver.country_code, 2),
    servicePointName: externalText(servicePoint.name, L.name),
    parcels: count,
    weightGrams: weight,
    price: amountString(s.price),
    sourceType: externalText(s.source_type, L.code),
    isReturn: idString(s.origin_shipment_id) !== null || s.source_type === 'return',
    returnShipmentId: idString(s.return_shipment_id),
  };
}

export async function listShipments(client: UpstreamClient, p: string, query: Query): Promise<unknown> {
  const page = await client.getPage<unknown>(p, query);
  const rows = Array.isArray(page.items) ? page.items : [];
  return { shipments: rows.map(summariseShipment), page: page.page, totalPages: page.totalPages, totalCount: page.totalCount };
}

// ---------------------------------------------------------------------------------------------------------------------
// Shipments

export interface CreateShipmentInput {
  productCode: string;
  serviceCodes?: string;
  ownAgreement?: boolean;
  customerNumber?: string;
  sender: AddressInput & { state?: string };
  receiver: AddressInput & { instruction?: string; state?: string };
  parcels: ParcelInput[];
  servicePointId?: string;
  automaticServicePoint?: boolean;
  reference?: string;
  contents?: string;
  originShipmentId?: string;
  sendLabelToReceiver?: boolean;
  /** For a return: e-mail the label to the sender (the customer) at the sender's own e-mail on the shipment. */
  sendLabelToSender?: boolean;
  pickupDate?: string;
  customs?: {
    exportReason: string;
    termOfTrade?: string;
    currencyCode: string;
    goods: Array<{ quantity: number; content: string; countryCode: string; commodityCode?: string; unitValue: string; unitWeightGrams: number }>;
  };
}

export function shipmentBody(input: CreateShipmentInput): Record<string, unknown> {
  return compact({
    own_agreement: input.ownAgreement ?? false,
    customer_number: input.customerNumber,
    product_code: input.productCode,
    service_codes: input.serviceCodes ?? '',
    reference: input.reference,
    contents: input.contents,
    origin_shipment_id: input.originShipmentId === undefined ? undefined : Number(input.originShipmentId),
    // The parties model (the sender and receiver objects are deprecated in Shipmondo's API).
    parties: [toShipmondoParty('sender', input.sender), toShipmondoParty('receiver', input.receiver)],
    delivery_details: input.receiver.instruction ? { instruction: input.receiver.instruction } : undefined,
    parcels: input.parcels.map(toShipmondoParcel),
    service_point_id: input.servicePointId,
    automatic_select_service_point: input.automaticServicePoint,
    // The label goes only to the sender's or receiver's own e-mail on the shipment, never to a free address.
    send_label:
      input.sendLabelToSender && input.sender.email
        ? compact({ name: input.sender.name, email: input.sender.email, label_format: 'a4_pdf' })
        : input.sendLabelToReceiver && input.receiver.email
          ? compact({ name: input.receiver.name, email: input.receiver.email, label_format: 'a4_pdf' })
          : undefined,
    pickup_details: input.pickupDate ? { date: input.pickupDate } : undefined,
    customs: input.customs
      ? compact({
          export_reason: input.customs.exportReason,
          term_of_trade: input.customs.termOfTrade,
          currency_code: input.customs.currencyCode,
          goods: input.customs.goods.map(good =>
            compact({
              quantity: good.quantity,
              content: good.content,
              country_code: good.countryCode,
              commodity_code: good.commodityCode,
              unit_value: Number(good.unitValue),
              unit_weight: good.unitWeightGrams,
            }),
          ),
        })
      : undefined,
  });
}

export async function quote(
  client: UpstreamClient,
  input: {
    sender: Record<string, string | undefined>;
    receiver: Record<string, string | undefined>;
    parcels: ParcelInput[];
    productCode?: string;
    serviceCodes?: string;
  },
): Promise<unknown> {
  const where = (a: Record<string, string | undefined>) =>
    compact({ address1: a.address1, address2: a.address2, zipcode: a.zipcode, city: a.city, country_code: a.countryCode });
  const parcels = input.parcels.map(p => {
    const { content: _content, ...rest } = toShipmondoParcel(p) as Record<string, unknown>;
    return compact({ ...rest, description: p.content });
  });
  const places = { sender: where(input.sender), receiver: where(input.receiver), parcels };
  if (input.productCode !== undefined) {
    // The exact price of one product (POST /quotes), as the booking would be charged.
    return nestedFailuresAsStatus(
      await client.post('/quotes', compact({ product_code: input.productCode, service_codes: input.serviceCodes ?? '', ...places })),
    );
  }
  return nestedFailuresAsStatus(await client.post('/quotes/list', places));
}

// ---------------------------------------------------------------------------------------------------------------------
// Sales orders

/** A sales order with, when asked, its fulfillments: a combined read where a failed second part is only noted. */
export async function getSalesOrder(client: UpstreamClient, input: { salesOrderId: string; includeFulfillments?: boolean }): Promise<unknown> {
  const p = path('/sales_orders/{salesOrderId}', ['salesOrderId', input.salesOrderId]);
  const order = nestedFailuresAsStatus(await client.get(p));
  if (!input.includeFulfillments) return order;
  const fulfillments = await client
    .get(`${p}/fulfillments`)
    .then(nestedFailuresAsStatus, (error: unknown) => ({ error: nestedFailureText(error) }));
  return { order, fulfillments };
}

/** Thrown when a sales order is not deleted because something has happened to it; nothing was sent. */
export class NotDeletableError extends Error {
  constructor(reason: string) {
    super(`Refused: the sales order was not deleted, because ${reason}. Nothing was changed. Cancel it instead (update_sales_order with orderStatus "cancelled").`);
    this.name = 'NotDeletableError';
  }
}

/** The order statuses in which nothing has been done with a sales order yet. */
const DELETABLE_STATUSES = new Set(['open', 'on_hold', 'cancelled']);
/** The source name create_sales_order gives a sales order (salesOrderBody); a webshop's orders carry the shop's name. */
const API_SOURCE = 'API';

/**
 * Deletes a sales order only when it has had no effect outside the system: created through the API (not a webshop's
 * order), open, held or cancelled, no fulfillment, nothing shipped (shipped_percent present and 0), and no payment of
 * any kind linked (not even a voided one). The order is read right before the delete, and every check fails closed:
 * an answer without the expected fields is refused.
 */
export async function deleteSalesOrder(client: UpstreamClient, input: { salesOrderId: string }): Promise<unknown> {
  const p = path('/sales_orders/{salesOrderId}', ['salesOrderId', input.salesOrderId]);
  const read = await client.get(p);
  if (read === null || typeof read !== 'object' || Array.isArray(read)) throw new NotDeletableError('its state could not be read');
  const order = read as Record<string, unknown>;
  if (String(order.id) !== input.salesOrderId) throw new NotDeletableError('its state could not be read');
  const fulfillments = order.order_fulfillments;
  if (order.fulfillment_status !== 'unfulfilled' || (fulfillments !== undefined && (!Array.isArray(fulfillments) || fulfillments.length > 0))) {
    throw new NotDeletableError('it has been fulfilled or packed, or that could not be read');
  }
  if (order.shipped_percent !== 0 && order.shipped_percent !== '0') {
    throw new NotDeletableError('it has been shipped, or that could not be read');
  }
  if (typeof order.order_status !== 'string' || !DELETABLE_STATUSES.has(order.order_status)) {
    throw new NotDeletableError('it is being handled or has been sent (only an open, held or cancelled order can be deleted), or that could not be read');
  }
  if (order.source_name !== API_SOURCE) {
    throw new NotDeletableError('it came from a webshop, which would send it again or lose track of it; only an order created through the API can be deleted');
  }
  if (order.payment_status !== null && order.payment_status !== undefined) throw new NotDeletableError('a payment is linked to it');
  if (!('payment_status' in order)) throw new NotDeletableError('its payment state could not be read');
  await client.delete(p);
  return { deleted: true, salesOrderId: input.salesOrderId };
}

export interface SalesOrderLineInput {
  name: string;
  sku?: string;
  quantity: number;
  unitPriceExcludingVat: string;
  vatPercent?: string;
  unitWeightGrams?: number;
  lineType?: 'item' | 'shipping' | 'discount' | 'payment_fee' | 'gift_card' | 'duty';
  variantCode?: string;
  barcode?: string;
  bin?: string;
  discountExcludingVat?: string;
  countryOfOrigin?: string;
  commodityCode?: string;
}

export interface CreateSalesOrderInput {
  orderId: string;
  orderedAt?: string;
  currencyCode: string;
  shipTo: AddressInput;
  billTo?: AddressInput;
  lines: SalesOrderLineInput[];
  amountIncludingVat: string;
  vatAmount: string;
  orderNote?: string;
  shipmentTemplateId?: string;
  tags?: string[];
}

export function salesOrderBody(input: CreateSalesOrderInput): Record<string, unknown> {
  return compact({
    order_id: input.orderId,
    ordered_at: input.orderedAt,
    source_name: API_SOURCE,
    order_note: input.orderNote,
    shipment_template_id: input.shipmentTemplateId === undefined ? undefined : Number(input.shipmentTemplateId),
    ship_to: toShipmondoAddress(input.shipTo),
    bill_to: toShipmondoAddress(input.billTo ?? input.shipTo),
    payment_details: { currency_code: input.currencyCode, amount_including_vat: input.amountIncludingVat, vat_amount: input.vatAmount },
    order_lines: input.lines.map(line => orderLineBody(line, input.currencyCode)),
    tags: input.tags,
  });
}

/** A new order line in Shipmondo's form (POST /sales_orders, and a new line in PUT /sales_orders/{id}). */
export function orderLineBody(line: SalesOrderLineInput, currencyCode: string | undefined): Record<string, unknown> {
  return compact({
    line_type: line.lineType ?? 'item',
    item_name: line.name,
    item_sku: line.sku,
    quantity: line.quantity,
    unit_price_excluding_vat: line.unitPriceExcludingVat,
    vat_percent: line.vatPercent,
    currency_code: currencyCode,
    unit_weight: line.unitWeightGrams,
    item_variant_code: line.variantCode,
    item_barcode: line.barcode,
    item_bin: line.bin,
    discount_amount_excluding_vat: line.discountExcludingVat,
    country_code_of_origin: line.countryOfOrigin,
    customs_commodity_code: line.commodityCode,
  });
}

/** Our text for a row's error, redacted with the call's redactor. */
const describeError = (error: unknown): string => redactInScope(formatUnknownError(error));

// ---------------------------------------------------------------------------------------------------------------------
// Items

export interface ItemInput {
  sku?: string;
  name?: string;
  variantCode?: string;
  barcode?: string;
  bin?: string;
  weightGrams?: number;
  countryCodeOfOrigin?: string;
  customsCommodityCode?: string;
  customsDescription?: string;
}

export function itemBody(input: ItemInput): Record<string, unknown> {
  return compact({
    sku: input.sku,
    name: input.name,
    variant_code: input.variantCode,
    barcode: input.barcode,
    bin: input.bin,
    weight: input.weightGrams,
    country_code_of_origin: input.countryCodeOfOrigin,
    customs_commodity_code: input.customsCommodityCode,
    customs_description: input.customsDescription,
  });
}

export async function createItem(client: UpstreamClient, input: ItemInput): Promise<unknown> {
  return nestedFailuresAsStatus(await client.post('/items', itemBody(input)));
}

export async function createItems(client: UpstreamClient, input: { items: ItemInput[] }): Promise<BatchOutcome> {
  return runBatch(input.items, {
    // Two rows with the same SKU would make two items with one SKU.
    check: (item, index) => (input.items.findIndex(other => other.sku === item.sku) !== index ? 'the same SKU as an earlier row' : undefined),
    sendOne: item => rowWrite(createItem(client, item)),
    describeError,
  });
}

export { path as shipmondoPath };
