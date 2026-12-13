// Shipment drafts, bulk waybills, cancelling a packing, the remaining documents as files, the booking schema and
// printing many documents (src/shipmondo/more.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createShipmondoGateway, freightBookingKeys } from '../src/gateway.js';
import { forgetBookings } from '../src/shipmondo/freight.js';
import { BASE, texts } from './helpers.js';

const API_KEY = 'tttt-gggg-wwww-vvvv-1'; // gitleaks:allow

const originalEnv = { ...process.env };
beforeEach(() => {
  for (const name of Object.keys(process.env)) if (name.startsWith('SHIPMONDO_')) delete process.env[name];
});
afterEach(() => {
  process.env = { ...originalEnv };
});

type Call = { method: string; path: string; query: URLSearchParams; body?: any };

function recording(answer: (call: Call) => { status?: number; body?: unknown; headers?: Record<string, string> }) {
  const calls: Call[] = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const call: Call = {
      method: init?.method ?? 'GET',
      path: url.pathname.replace('/api/public/v3', ''),
      query: url.searchParams,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    const { status = 200, body = {}, headers = {} } = answer(call);
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
  });
  const gw = createShipmondoGateway({
    apiUser: 'uuuu-ssss-eeee-rrrr-1',
    apiKey: API_KEY,
    baseUrl: BASE,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    maxAttempts: 1,
    policy: { enableWrites: true },
  });
  return { gw, calls };
}

const ADDRESS = { name: 'Demo Lager ApS', address1: 'Industrivej 1', zipcode: '5000', city: 'Odense C', countryCode: 'DK' };
const PDF = Buffer.from('%PDF-1.4 document').toString('base64');

describe('shipment drafts', () => {
  it('create_shipment_draft sends parties and service codes as an array, and books nothing', async () => {
    const { gw, calls } = recording(() => ({ body: { id: 12 } }));
    const result = await gw.callTool('create_shipment_draft', {
      productCode: 'GLSDK_SD',
      serviceCodes: 'EMAIL_NT,SMS_NT',
      sender: ADDRESS,
      receiver: { ...ADDRESS, name: 'Lise Jensen', instruction: 'Ved bagdøren' },
      parcels: [{ weightGrams: 1000, content: 'Kaffe' }],
      reference: 'Ordre 1001',
    });
    expect(result.isError).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/shipment_drafts' });
    expect(calls[0]?.body.service_codes).toEqual(['EMAIL_NT', 'SMS_NT']);
    expect(calls[0]?.body.parties.map((p: { type: string }) => p.type)).toEqual(['sender', 'receiver']);
    expect(calls[0]?.body.delivery_details).toEqual({ instruction: 'Ved bagdøren' });
    expect(calls[0]?.body.reference).toBe('Ordre 1001');
    // A draft's parcel names its contents description.
    expect(calls[0]?.body.parcels).toEqual([{ quantity: 1, weight: 1000, description: 'Kaffe' }]);
  });

  it('update_shipment_draft sends only the fields given, and refuses an empty change', async () => {
    const { gw, calls } = recording(() => ({ body: { id: 12 } }));
    await gw.callTool('update_shipment_draft', { draftId: '12', reference: 'Ordre 1002' });
    expect(calls[0]).toMatchObject({ method: 'PUT', path: '/shipment_drafts/12', body: { reference: 'Ordre 1002' } });
    const empty = await gw.callTool('update_shipment_draft', { draftId: '12' });
    expect(empty.isError).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it('delete_shipment_draft reads the draft first and deletes it', async () => {
    const { gw, calls } = recording(() => ({ body: { id: 12 } }));
    const result = await gw.callTool('delete_shipment_draft', { draftId: '12' });
    expect(result.isError).toBeUndefined();
    expect(calls.map(c => `${c.method} ${c.path}`)).toEqual(['GET /shipment_drafts/12', 'DELETE /shipment_drafts/12']);
  });

  it('delete_shipment_draft refuses a draft that cannot be read, and deletes nothing', async () => {
    const { gw, calls } = recording(() => ({ body: { id: 99 } }));
    const result = await gw.callTool('delete_shipment_draft', { draftId: '12' });
    expect(result.isError).toBe(true);
    expect(texts(result).join(' ')).toContain('not deleted');
    expect(calls.map(c => c.method)).toEqual(['GET']);
  });
});

describe('bulk waybills', () => {
  beforeEach(() => forgetBookings());

  it('create_bulk_waybill always opens the waybill, so nothing is booked yet', async () => {
    const { gw, calls } = recording(() => ({ body: { id: 5, status: 'open' } }));
    await gw.callTool('create_bulk_waybill', {
      carrierCode: 'pdk',
      sender: ADDRESS,
      receiver: { ...ADDRESS, name: 'Kunde A/S' },
      packages: [{ productCode: 'PDK_PL', packageType: 'PALLET', amount: 2, weightGrams: 400000 }],
    });
    expect(calls[0]?.body).toMatchObject({ carrier_code: 'pdk', status: 'open', packages: [{ product_code: 'PDK_PL', package_type: 'PALLET', amount: 2, weight: 400000 }] });
    expect(calls[0]?.body.sender).toEqual({ name: 'Demo Lager ApS', address1: 'Industrivej 1', zipcode: '5000', city: 'Odense C', country_code: 'DK' });
  });

  it('create_bulk_waybill with Bring needs the terminal and the loading date, and sends the terminal as delivery', async () => {
    const { gw, calls } = recording(() => ({ body: { id: 6, status: 'open' } }));
    const packages = [{ productCode: 'BRI_PPB', packageType: 'PARCEL', amount: 1, weightGrams: 200000 }];
    const refused = await gw.callTool('create_bulk_waybill', { carrierCode: 'bring', sender: ADDRESS, receiver: ADDRESS, packages });
    expect(refused.isError).toBe(true);
    expect(calls).toHaveLength(0);
    const terminal = { ...ADDRESS, name: 'Bring Terminal', address1: 'Terminalvej 3' };
    await gw.callTool('create_bulk_waybill', { carrierCode: 'bring', sender: ADDRESS, receiver: ADDRESS, deliveryTerminal: terminal, loadingDate: '2026-12-09T08:00:00Z', packages });
    expect(calls[0]?.body.delivery).toMatchObject({ name: 'Bring Terminal', address1: 'Terminalvej 3' });
    expect(calls[0]?.body.loading).toMatchObject({ date: '2026-12-09T08:00:00Z', name: 'Demo Lager ApS' });
  });

  it('close_bulk_waybill attaches the waybill and the routing labels, and refuses closing it twice within 10 minutes', async () => {
    const { gw, calls } = recording(() => ({ body: { id: 5, status: 'closed', base64: PDF, shipment: { id: 77, label_base64: PDF } } }));
    const result = await gw.callTool('close_bulk_waybill', { waybillId: '5' });
    expect(result.isError).toBeUndefined();
    expect((result.structuredContent as { files: Array<{ name: string }> }).files.map(f => f.name)).toEqual(['bulk-waybill-5.pdf', 'routing-labels-5.pdf']);
    expect(texts(result).join(' ')).not.toContain(PDF);
    const again = await gw.callTool('close_bulk_waybill', { waybillId: '5' });
    expect(again.isError).toBe(true);
    expect(calls).toHaveLength(1);
    expect(freightBookingKeys('close_bulk_waybill', { waybillId: '5' })).toHaveLength(1);
  });
});

describe('fulfillments, files, lookups and printing', () => {
  it('cancel_fulfillment answers the fulfillment in its fixed form', async () => {
    const { gw, calls } = recording(() => ({ body: { id: 3, type: 'outbound', cancelled: true, fulfillment_lines: [] } }));
    const result = await gw.callTool('cancel_fulfillment', { fulfillmentId: '3' });
    expect(calls[0]).toMatchObject({ method: 'PUT', path: '/fulfillments/3/cancel' });
    expect(result.structuredContent).toMatchObject({ id: '3', cancelled: true });
  });

  it('get_labels asks for many shipments at once and attaches each label', async () => {
    const { gw, calls } = recording(() => ({ body: [{ id: 42, labels: [{ base64: PDF, file_format: 'pdf' }] }, { id: 43, labels: [{ base64: PDF, file_format: 'zpl' }] }] }));
    const result = await gw.callTool('get_labels', { shipmentIds: ['42', '43', '42'] });
    expect(calls[0]?.query.get('ids')).toBe('42,43');
    expect((result.structuredContent as { files: Array<{ name: string }> }).files.map(f => f.name)).toEqual(['label-42-1.pdf', 'label-43-1.zpl']);
  });

  it('get_shipment_qr_code reads the list of codes Shipmondo documents, as PNG too', async () => {
    const { gw, calls } = recording(() => ({ body: { qr_codes: [PDF, PDF] } }));
    const result = await gw.callTool('get_shipment_qr_code', { shipmentId: '42', fileFormat: 'png' });
    expect(calls[0]?.query.get('file_format')).toBe('png');
    expect((result.structuredContent as { files: Array<{ name: string; mimeType: string }> }).files).toMatchObject([
      { name: 'qr-code-42-1.png', mimeType: 'image/png' },
      { name: 'qr-code-42-2.png', mimeType: 'image/png' },
    ]);
  });

  it('get_shipment_qr_code reads the file under its format name', async () => {
    const { gw } = recording(() => ({ body: { PDF: { base64: PDF } } }));
    const result = await gw.callTool('get_shipment_qr_code', { shipmentId: '42' });
    expect((result.structuredContent as { files: Array<{ name: string }> }).files.map(f => f.name)).toEqual(['qr-code-42-1.pdf']);
  });

  it('get_shipment_waybill and get_letter_waybill attach a PDF', async () => {
    const { gw, calls } = recording(() => ({ body: { base64: PDF } }));
    const one = await gw.callTool('get_shipment_waybill', { shipmentId: '42' });
    expect((one.structuredContent as { files: Array<{ name: string }> }).files[0]?.name).toBe('waybill-42.pdf');
    const letters = await gw.callTool('get_letter_waybill', { carrierCode: 'bring', from: '2026-12-08T00:00:00Z', to: '2026-12-08T23:59:59Z', bags: 2 });
    expect((letters.structuredContent as { files: Array<{ name: string }> }).files[0]?.name).toBe('letter-waybill-bring-2026-12-08.pdf');
    expect(calls[1]?.query.get('bag_quantity')).toBe('2');
  });

  it('get_shipment_requirements is a read: a POST that books nothing, allowed without writes', async () => {
    const calls: string[] = [];
    const bodies: unknown[] = [];
    const gw = createShipmondoGateway({
      apiUser: 'uuuu-ssss-eeee-rrrr-1',
      apiKey: API_KEY,
      baseUrl: BASE,
      maxAttempts: 1,
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        calls.push(`${init?.method} ${new URL(String(input)).pathname}`);
        bodies.push(JSON.parse(String(init?.body)));
        return Response.json({ type: 'object', required: ['parties'] });
      }) as typeof fetch,
    });
    const result = await gw.callTool('get_shipment_requirements', { productCode: 'GLSDK_SD', serviceCodes: 'EMAIL_NT,SMS_NT', senderCountry: 'DK', receiverCountry: 'DE' });
    expect(result.isError).toBeUndefined();
    expect(calls).toEqual(['POST /api/public/v3/shipments/schema']);
    expect(bodies[0]).toEqual({
      own_agreement: false,
      product_code: 'GLSDK_SD',
      service_codes: ['EMAIL_NT', 'SMS_NT'],
      parties: [
        { type: 'sender', country_code: 'DK' },
        { type: 'receiver', country_code: 'DE' },
      ],
    });
  });

  it('print_documents sends the jobs in order to one computer', async () => {
    const { gw, calls } = recording(() => ({ body: [{ id: 1 }, { id: 2 }] }));
    await gw.callTool('print_documents', {
      hostName: 'LAGER-PC',
      jobs: [
        { documentType: 'shipment', documentId: '42', printerName: 'Zebra', labelFormat: '10x19_zpl' },
        { documentType: 'sales_order', documentId: '9', printerName: 'Laser', labelFormat: 'a4_pdf' },
      ],
    });
    expect(calls[0]?.body).toEqual({
      host_name: 'LAGER-PC',
      print_jobs: [
        { document_type: 'shipment', document_id: 42, printer_name: 'Zebra', label_format: '10x19_zpl' },
        { document_type: 'sales_order', document_id: 9, printer_name: 'Laser', label_format: 'a4_pdf' },
      ],
    });
  });
});

describe('the shipping overview and the paid orders to ship', () => {
  it('get_shipping_overview counts shipments, returns, parcels and prices per carrier and country, in hundredths', async () => {
    const shipments = [
      { id: 1, carrier_code: 'gls', price: '49.95', parcels: [{ quantity: 1, weight: 1000 }], receiver: { country_code: 'DK' } },
      { id: 2, carrier_code: 'gls', price: '0.10', parcels: [{ quantity: 2, weight: 500 }], receiver: { country_code: 'SE' } },
      { id: 3, carrier_code: 'post_nord', price: 0.2, parcels: [{ quantity: 1, weight: 500 }], receiver: { country_code: 'DK' }, origin_shipment_id: 9 },
      { id: 4, carrier_code: 'dao', parcels: [{ quantity: 1, weight: 500 }], receiver: { country_code: 'DK' } },
    ];
    const { gw, calls } = recording(() => ({ body: shipments, headers: { 'x-total-pages': '1', 'x-current-page': '1', 'x-total-count': '4', 'x-per-page': '50' } }));
    const result = await gw.callTool('get_shipping_overview', { from: '2026-12-08', to: '2026-12-08' });
    expect(result.isError).toBeUndefined();
    expect(calls[0]?.query.get('created_at_min')).toBe('2026-12-08');
    // A bare end date includes the whole day: Shipmondo reads a date as the start of that day.
    expect(calls[0]?.query.get('created_at_max')).toBe('2026-12-09');
    const data = result.structuredContent as Record<string, any>;
    expect(data).toMatchObject({ shipments: 4, returns: 1, parcels: 5, price: '50.25', shipmentsWithoutPrice: 1, complete: true });
    expect(data.byCarrier[0]).toEqual({ key: 'gls', shipments: 2, parcels: 3, price: '50.05' });
    expect(data.byReceiverCountry.map((g: { key: string }) => g.key)).toEqual(['DK', 'SE']);
  });

  it('list_unshipped_orders keeps only paid orders when asked', async () => {
    const rows = [
      { id: 1, order_status: 'open', shipped_percent: 0, payment_status: 'paid' },
      { id: 2, order_status: 'open', shipped_percent: 0, payment_status: 'authorized' },
      { id: 3, order_status: 'open', shipped_percent: 0, payment_status: null },
      { id: 4, order_status: 'open', shipped_percent: 0, payment_status: 'marked_as_paid' },
    ];
    const { gw } = recording(() => ({ body: rows }));
    const paid = await gw.callTool('list_unshipped_orders', { pages: 1, payment: 'paid' });
    expect((paid.structuredContent as { orders: Array<{ id: string }> }).orders.map(o => o.id)).toEqual(['1', '4']);
    const reserved = await gw.callTool('list_unshipped_orders', { pages: 1, payment: 'paid_or_authorized' });
    expect((reserved.structuredContent as { orders: Array<{ id: string }> }).orders.map(o => o.id)).toEqual(['1', '2', '4']);
  });
});

describe('the letter waybill is a change', () => {
  it('is refused when writes are off, since giving bags or containers closes the order with the carrier', async () => {
    const calls: string[] = [];
    const gw = createShipmondoGateway({
      apiUser: 'uuuu-ssss-eeee-rrrr-1',
      apiKey: API_KEY,
      baseUrl: BASE,
      maxAttempts: 1,
      fetchImpl: (async (input: string | URL | Request) => {
        calls.push(String(input));
        return Response.json({ base64: PDF });
      }) as typeof fetch,
    });
    const result = await gw.callTool('get_letter_waybill', { carrierCode: 'deutsche_post', from: '2026-12-08T00:00:00Z', to: '2026-12-08T23:59:59Z', bags: 2 });
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });
});

describe('the letter waybill is sent once', () => {
  it('is not asked again when the answer is lost, even with retries on', async () => {
    let calls = 0;
    const gw = createShipmondoGateway({
      apiUser: 'uuuu-ssss-eeee-rrrr-1',
      apiKey: API_KEY,
      baseUrl: BASE,
      maxAttempts: 3,
      retryBaseDelayMs: 0,
      policy: { enableWrites: true },
      fetchImpl: (async () => {
        calls += 1;
        return new Response('bad gateway', { status: 502 });
      }) as typeof fetch,
    });
    const result = await gw.callTool('get_letter_waybill', { carrierCode: 'deutsche_post', from: '2026-12-08T00:00:00Z', to: '2026-12-08T23:59:59Z', bags: 1 });
    expect(result.isError).toBe(true);
    expect(calls).toBe(1);
  });
});

describe('the shipping overview reads on and says when it stopped', () => {
  it('pages through, and is not complete when there were more pages than it reads', async () => {
    const row = { id: 1, carrier_code: 'gls', price: '10.00', parcels: [{ quantity: 1, weight: 100 }], receiver: { country_code: 'DK' } };
    const pages: string[] = [];
    const { gw } = recording(call => {
      pages.push(call.query.get('page') ?? '');
      return { body: Array.from({ length: 50 }, () => row), headers: { 'x-total-pages': '30' } };
    });
    const result = await gw.callTool('get_shipping_overview', { from: '2026-11-01T00:00:00Z', to: '2026-11-30T23:59:59Z' });
    const data = result.structuredContent as Record<string, any>;
    expect(pages).toEqual(['1', '2', '3', '4', '5', '6', '7', '8', '9', '10']);
    expect(data).toMatchObject({ shipments: 500, complete: false, price: '5000.00' });
  });
});
