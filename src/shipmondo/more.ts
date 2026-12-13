import { z } from 'zod/v4';
import { encodePathParam } from '../path-params.js';
import { summariseShipment } from './api.js';
import { nestedFailuresAsStatus } from '../errors.js';
import type { UpstreamClient } from './client.js';
import { guarded } from './freight.js';
import { fulfillmentForm } from './forms.js';
import type { FileAnswer } from './files.js';
import { compact, toShipmondoAddress, toShipmondoParcel, toShipmondoParty, type AddressInput, type ParcelInput } from './shapes.js';

/**
 * The rest of Shipmondo's API that the everyday work needs: shipment drafts (a shipment prepared but not booked, for
 * a person to check and book in Shipmondo), bulk waybills for pallets, cancelling a packing, the remaining documents
 * as files, and a few lookups.
 */

// ---------------------------------------------------------------------------------------------------------------------
// Shipment drafts

export interface DraftInput {
  productCode?: string;
  serviceCodes?: string;
  ownAgreement?: boolean;
  customerNumber?: string;
  sender?: AddressInput;
  receiver?: AddressInput & { instruction?: string };
  parcels?: ParcelInput[];
  servicePointId?: string;
  reference?: string;
  additionalReference?: string;
  contents?: string;
}

/** The body of a shipment draft. Service codes are an array on a draft (a comma-separated string on a shipment). */
export function draftBody(input: DraftInput): Record<string, unknown> {
  const parties =
    input.sender || input.receiver
      ? [...(input.sender ? [toShipmondoParty('sender', input.sender)] : []), ...(input.receiver ? [toShipmondoParty('receiver', input.receiver)] : [])]
      : undefined;
  return compact({
    own_agreement: input.ownAgreement,
    customer_number: input.customerNumber,
    product_code: input.productCode,
    service_codes: input.serviceCodes === undefined ? undefined : input.serviceCodes.split(',').filter(code => code.length > 0),
    reference: input.reference,
    additional_reference: input.additionalReference,
    contents: input.contents,
    parties,
    delivery_details: input.receiver?.instruction ? { instruction: input.receiver.instruction } : undefined,
    // A draft's parcel names its contents `description` (a booked shipment's: `content`).
    parcels: input.parcels?.map(parcel => {
      const { content, ...rest } = toShipmondoParcel(parcel) as Record<string, unknown>;
      return compact({ ...rest, description: content });
    }),
    service_point_id: input.servicePointId,
  });
}

export async function createShipmentDraft(client: UpstreamClient, input: DraftInput): Promise<unknown> {
  return client.post('/shipment_drafts', draftBody(input));
}

export async function updateShipmentDraft(client: UpstreamClient, input: DraftInput & { draftId: string }): Promise<unknown> {
  const { draftId, ...fields } = input;
  const body = draftBody(fields);
  if (Object.keys(body).length === 0) throw new Error('Refused: give at least one field to change. Nothing was changed.');
  return client.put(`/shipment_drafts/${encodePathParam(draftId, 'draftId')}`, body);
}

/** Thrown when a shipment draft is not deleted; nothing was changed. */
export class DraftNotDeletableError extends Error {
  constructor(reason: string) {
    super(`Refused: the shipment draft was not deleted, because ${reason}. Nothing was changed.`);
    this.name = 'DraftNotDeletableError';
  }
}

/**
 * Deletes (archives) a shipment draft. A draft is a shipment that was never booked, so it has had no effect outside
 * Shipmondo; it is read right before, and a draft that cannot be read, or is not the one asked for, is refused.
 */
export async function deleteShipmentDraft(client: UpstreamClient, input: { draftId: string }): Promise<unknown> {
  const p = `/shipment_drafts/${encodePathParam(input.draftId, 'draftId')}`;
  const read = await client.get<unknown>(p);
  if (read === null || typeof read !== 'object' || Array.isArray(read)) throw new DraftNotDeletableError('it could not be read');
  if (String((read as Record<string, unknown>).id) !== input.draftId) throw new DraftNotDeletableError('it could not be read');
  await client.delete(p);
  return { deleted: true, draftId: input.draftId };
}

// ---------------------------------------------------------------------------------------------------------------------
// Bulk waybills (pallets)

export interface WaybillPackage {
  productCode: string;
  packageType: 'PARCEL' | 'PALLET';
  amount: number;
  weightGrams: number;
}

const toPackage = (p: WaybillPackage) => ({ product_code: p.productCode, package_type: p.packageType, amount: p.amount, weight: p.weightGrams });

const where = (a: AddressInput) => {
  const { name, address1, address2, zipcode, city, country_code } = toShipmondoAddress(a) as Record<string, unknown>;
  return compact({ name, address1, address2, zipcode, city, country_code });
};

/**
 * Creates a bulk waybill as open: nothing is booked and nothing costs money until it is closed
 * (close_bulk_waybill), so the pallets can still be added and counted.
 */
export async function createBulkWaybill(
  client: UpstreamClient,
  input: {
    carrierCode: 'bring' | 'pdk';
    customerNumber?: string;
    sender: AddressInput;
    receiver: AddressInput;
    deliveryTerminal?: AddressInput;
    loadingDate?: string;
    packages: WaybillPackage[];
  },
): Promise<unknown> {
  if (input.carrierCode === 'bring' && (!input.loadingDate || !input.deliveryTerminal)) {
    throw new Error(
      "Refused: a Bring bulk waybill needs the loading date and the Bring terminal the pallets are delivered to (deliveryTerminal). Nothing was created.",
    );
  }
  return client.post(
    '/waybills',
    compact({
      carrier_code: input.carrierCode,
      customer_number: input.customerNumber,
      status: 'open',
      sender: where(input.sender),
      receiver: where(input.receiver),
      loading: input.loadingDate ? { ...where(input.sender), date: input.loadingDate } : undefined,
      delivery: input.deliveryTerminal ? where(input.deliveryTerminal) : undefined,
      packages: input.packages.map(toPackage),
    }),
  );
}

const base64Of = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const clean = value.replace(/\s+/g, '');
  return clean.length > 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(clean) ? clean : null;
};

/**
 * Closes an open bulk waybill: Shipmondo books the routing labels (freight) and answers the waybill and the labels as
 * PDF files. Under the freight guards: the same waybill is not closed twice within 10 minutes, and it counts as one
 * booking for the account's limit.
 */
export async function closeBulkWaybill(
  client: UpstreamClient,
  input: { waybillId: string; labelFormat?: '10x19_pdf' | 'a4_pdf'; packages?: WaybillPackage[]; allowDuplicate?: boolean },
): Promise<FileAnswer> {
  const id = encodePathParam(input.waybillId, 'waybillId');
  return guarded(client, ['bulk_waybill', input.waybillId], 'this bulk waybill', input.allowDuplicate, async () => {
    const answer = (await client.put(
      `/waybills/${id}/close`,
      compact({ label_format: input.labelFormat, packages: input.packages?.map(toPackage) }),
    )) as Record<string, unknown> | null;
    const files: FileAnswer['files'] = [];
    const add = (blob: string | null, name: string) => {
      if (blob) files.push({ uri: `shipmondo://waybills/${id}/${name}`, name, mimeType: 'application/pdf', blob });
    };
    add(base64Of(answer?.base64), `bulk-waybill-${id}.pdf`);
    add(base64Of((answer?.shipment as Record<string, unknown> | undefined)?.label_base64), `routing-labels-${id}.pdf`);
    add(base64Of(answer?.invoice_base64), `waybill-invoice-${id}.pdf`);
    return { files };
  });
}

export async function addLoadCarrier(client: UpstreamClient, input: { waybillId: string; packageType: string }): Promise<unknown> {
  return client.post(`/waybills/${encodePathParam(input.waybillId, 'waybillId')}/load_carriers`, { package_type: input.packageType });
}

// ---------------------------------------------------------------------------------------------------------------------
// Fulfillments

/** Cancels a fulfillment (a registered packing that has not been shipped); the answer is the fulfillment's fixed form. */
export async function cancelFulfillment(client: UpstreamClient, input: { fulfillmentId: string }): Promise<unknown> {
  return fulfillmentForm(await client.put(`/fulfillments/${encodePathParam(input.fulfillmentId, 'fulfillmentId')}/cancel`));
}

// ---------------------------------------------------------------------------------------------------------------------
// Documents as files

const MIME: Readonly<Record<string, { mimeType: string; extension: string }>> = {
  pdf: { mimeType: 'application/pdf', extension: 'pdf' },
  png: { mimeType: 'image/png', extension: 'png' },
  zpl: { mimeType: 'application/zpl', extension: 'zpl' },
};

/** The waybill (consignment note) of one shipment, where the carrier gives one. */
export async function shipmentWaybill(client: UpstreamClient, input: { shipmentId: string }): Promise<FileAnswer> {
  const id = encodePathParam(input.shipmentId, 'shipmentId');
  const blob = base64Of(((await client.get<unknown>(`/shipments/${id}/waybills`)) as Record<string, unknown> | null)?.base64);
  if (!blob) return { files: [] };
  const name = `waybill-${id}.pdf`;
  return { files: [{ uri: `shipmondo://shipments/${id}/waybills/${name}`, name, mimeType: 'application/pdf', blob }] };
}

/** The waybill of letter products handed over in a period. */
export async function letterWaybill(
  client: UpstreamClient,
  input: { carrierCode: string; from: string; to: string; bags?: number; containers?: number },
): Promise<FileAnswer> {
  // Sent once: with bags or containers it closes the open order with the carrier, so a lost answer is not asked again.
  const answer = (await client.getOnce<unknown>('/documents/waybill', {
    carrier_code: input.carrierCode,
    from_time: input.from,
    to_time: input.to,
    bag_quantity: input.bags,
    container_quantity: input.containers,
  })) as Record<string, unknown> | null;
  const blob = base64Of(answer?.base64);
  if (!blob) return { files: [] };
  const name = `letter-waybill-${input.carrierCode}-${input.from.slice(0, 10)}.pdf`;
  return { files: [{ uri: `shipmondo://documents/waybill/${name}`, name, mimeType: 'application/pdf', blob }] };
}

/** The QR code of a shipment booked with the QR code service (the customer shows it instead of a printed label). */
export async function shipmentQrCode(client: UpstreamClient, input: { shipmentId: string; fileFormat?: 'pdf' | 'png' }): Promise<FileAnswer> {
  const id = encodePathParam(input.shipmentId, 'shipmentId');
  const format = input.fileFormat ?? 'pdf';
  const answer = (await client.get<unknown>(`/shipments/${id}/qr_code`, { file_format: format })) as Record<string, unknown> | null;
  const kind = MIME[format] ?? MIME.pdf!;
  const files: FileAnswer['files'] = [];
  // Shipmondo answers the codes as qr_codes (a list of base64), or the file under its format's name (PDF or PNG), as
  // base64 or as an object holding base64.
  const values = Array.isArray(answer?.qr_codes) ? (answer.qr_codes as unknown[]) : Object.values(answer ?? {});
  for (const value of values) {
    const blob = base64Of(value) ?? base64Of((value as Record<string, unknown> | null)?.base64);
    if (!blob) continue;
    const name = `qr-code-${id}-${files.length + 1}.${kind.extension}`;
    files.push({ uri: `shipmondo://shipments/${id}/qr_code/${name}`, name, mimeType: kind.mimeType, blob });
  }
  return { files };
}

/** The most shipments whose labels one call fetches. */
export const MAX_SHIPMENTS_PER_LABEL_CALL = 25;

/** The labels of many shipments in one call, to print a day's labels at once. */
export async function labelsForShipments(client: UpstreamClient, input: { shipmentIds: string[]; labelFormat?: string }): Promise<FileAnswer> {
  const ids = [...new Set(input.shipmentIds)].map(id => encodePathParam(id, 'shipmentId'));
  const answer = await client.get<unknown>('/labels', { ids: ids.join(','), label_format: input.labelFormat });
  const files: FileAnswer['files'] = [];
  for (const entry of Array.isArray(answer) ? answer : []) {
    const e = (typeof entry === 'object' && entry !== null ? entry : {}) as Record<string, unknown>;
    const shipmentId = typeof e.id === 'number' && Number.isSafeInteger(e.id) ? String(e.id) : 'shipments';
    (Array.isArray(e.labels) ? e.labels : []).forEach((label, index) => {
      const l = (typeof label === 'object' && label !== null ? label : {}) as Record<string, unknown>;
      const blob = base64Of(l.base64);
      if (!blob) return;
      const kind = MIME[typeof l.file_format === 'string' ? l.file_format : 'pdf'] ?? MIME.pdf!;
      const name = `label-${shipmentId}-${index + 1}.${kind.extension}`;
      files.push({ uri: `shipmondo://labels/${name}`, name, mimeType: kind.mimeType, blob });
    });
  }
  return { files };
}

// ---------------------------------------------------------------------------------------------------------------------
// Lookups and printing

/** The fields a shipment needs for a product, route and services: Shipmondo's JSON Schema of the booking. Books nothing. */
export async function shipmentRequirements(
  client: UpstreamClient,
  input: { productCode: string; ownAgreement?: boolean; serviceCodes?: string; senderCountry: string; receiverCountry: string },
): Promise<unknown> {
  return nestedFailuresAsStatus(
    await client.post('/shipments/schema', {
      own_agreement: input.ownAgreement ?? false,
      product_code: input.productCode,
      service_codes: (input.serviceCodes ?? '').split(',').filter(code => code.length > 0),
      parties: [
        { type: 'sender', country_code: input.senderCountry },
        { type: 'receiver', country_code: input.receiverCountry },
      ],
    }),
  );
}

export interface PrintJob {
  documentType: 'shipment' | 'sales_order' | 'fulfillment' | 'proforma' | 'waybill';
  documentId: string;
  printerName: string;
  labelFormat: string;
}

/** The most documents one print batch sends. */
export const MAX_PRINT_JOBS = 50;

export async function printDocuments(client: UpstreamClient, input: { hostName: string; jobs: PrintJob[] }): Promise<unknown> {
  return nestedFailuresAsStatus(
    await client.post('/print_jobs/batch', {
      host_name: input.hostName,
      print_jobs: input.jobs.map(job => ({
        document_type: job.documentType,
        document_id: Number(job.documentId),
        printer_name: job.printerName,
        label_format: job.labelFormat,
      })),
    }),
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// What was shipped in a period

/** Rows per page when the overview pages through shipments. */
export const OVERVIEW_PAGE_SIZE = 50;
/** The most pages one overview reads. */
export const MAX_OVERVIEW_PAGES = 10;

const group = z.strictObject({
  key: z.string(),
  shipments: z.number(),
  parcels: z.number(),
  price: z.string().describe('Sum of the shipments’ prices as Shipmondo gave them, as a decimal string.'),
});

export const overviewOutputShape = {
  from: z.string(),
  to: z.string(),
  shipments: z.number().describe('Shipments booked in the period that were read (returns included).'),
  returns: z.number(),
  parcels: z.number(),
  price: z.string().describe('Sum of the prices of the shipments read, as a decimal string.'),
  shipmentsWithoutPrice: z.number().describe('Shipments whose price Shipmondo did not give; not in price.'),
  byCarrier: z.array(group),
  byReceiverCountry: z.array(group),
  shipmentsRead: z.number(),
  complete: z.boolean().describe('False when there were more shipments than one call reads: narrow the period.'),
  priceNote: z.string(),
};

/** A decimal string as hundredths; null for anything else. Sums are kept in hundredths, never in floating point. */
function hundredths(value: string | null): number | null {
  if (value === null) return null;
  const m = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(value);
  if (!m) return null;
  const n = Number(m[2]) * 100 + Number((m[3] ?? '').padEnd(2, '0'));
  return m[1] === '-' ? -n : n;
}
const asDecimal = (cents: number) => `${cents < 0 ? '-' : ''}${Math.floor(Math.abs(cents) / 100)}.${String(Math.abs(cents) % 100).padStart(2, '0')}`;

/**
 * What was shipped in a period, counted by the server: shipments, returns and parcels, the sum of the prices, per
 * carrier and per receiver country. Reads the shipments created in the period (at most MAX_OVERVIEW_PAGES pages of
 * OVERVIEW_PAGE_SIZE) and says when there were more.
 */
/** The day after a date (YYYY-MM-DD), so a date given as the end of a period includes the whole day. */
function dayAfter(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

export async function shippingOverview(client: UpstreamClient, input: { from: string; to: string }): Promise<unknown> {
  // Shipmondo reads a bare date as the start of that day, so a period ending on a date ends at the start of the next one.
  const until = /^\d{4}-\d{2}-\d{2}$/.test(input.to) ? dayAfter(input.to) : input.to;
  type Acc = { shipments: number; parcels: number; cents: number };
  const byCarrier = new Map<string, Acc>();
  const byCountry = new Map<string, Acc>();
  let shipments = 0;
  let returns = 0;
  let parcels = 0;
  let cents = 0;
  let withoutPrice = 0;
  let complete = false;
  const add = (map: Map<string, Acc>, key: string, p: number, c: number) => {
    const acc = map.get(key) ?? { shipments: 0, parcels: 0, cents: 0 };
    acc.shipments += 1;
    acc.parcels += p;
    acc.cents += c;
    map.set(key, acc);
  };
  for (let page = 1; page <= MAX_OVERVIEW_PAGES; page += 1) {
    const result = await client.getPage<unknown>('/shipments', { created_at_min: input.from, created_at_max: until, page, per_page: OVERVIEW_PAGE_SIZE });
    const rows = Array.isArray(result.items) ? result.items : [];
    for (const row of rows) {
      const s = summariseShipment(row);
      const p = s.parcels ?? 0;
      const c = hundredths(s.price);
      shipments += 1;
      parcels += p;
      if (s.isReturn) returns += 1;
      if (c === null) withoutPrice += 1;
      else cents += c;
      add(byCarrier, s.carrierCode ?? 'unknown', p, c ?? 0);
      add(byCountry, s.receiverCountry ?? 'unknown', p, c ?? 0);
    }
    if (rows.length < OVERVIEW_PAGE_SIZE || (result.totalPages !== null && page >= result.totalPages)) {
      complete = true;
      break;
    }
  }
  const groups = (map: Map<string, Acc>) =>
    [...map.entries()]
      .sort((a, b) => b[1].shipments - a[1].shipments || a[0].localeCompare(b[0]))
      .map(([key, acc]) => ({ key, shipments: acc.shipments, parcels: acc.parcels, price: asDecimal(acc.cents) }));
  return {
    from: input.from,
    to: input.to,
    shipments,
    returns,
    parcels,
    price: asDecimal(cents),
    shipmentsWithoutPrice: withoutPrice,
    byCarrier: groups(byCarrier),
    byReceiverCountry: groups(byCountry),
    shipmentsRead: shipments,
    complete,
    priceNote:
      'The price is what Shipmondo gave on each shipment when it was booked (including VAT as Shipmondo states it), not what has been invoiced; cancelled shipments may be refunded later (list_balance_movements).',
  };
}
