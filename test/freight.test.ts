// Buying freight (src/shipmondo/freight.ts): the tools that book are marked costsMoney, give the price, refuse a
// repeated booking within 10 minutes unless allowed, keep to the limits per call, and cancelling says whether the
// freight was refunded.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createShipmondoGateway, freightBookingKeys, shipmondoFreightGuards, shipmondoToolCatalog } from '../src/gateway.js';
import { MAX_BOOKINGS_PER_CALL, MAX_BOOKINGS_PER_WINDOW, MAX_PARCELS_PER_SHIPMENT } from '../src/shipmondo/freight.js';
import { BASE, texts } from './helpers.js';

const API_KEY = 'tttt-gggg-wwww-vvvv-1'; // gitleaks:allow

const originalEnv = { ...process.env };
beforeEach(() => {
  for (const name of Object.keys(process.env)) if (name.startsWith('SHIPMONDO_')) delete process.env[name];
});
afterEach(() => {
  process.env = { ...originalEnv };
});

type Call = { method: string; path: string; body?: unknown };

function recording(answer: (call: Call) => { status?: number; body?: unknown }, apiUser = 'uuuu-ssss-eeee-rrrr-1') {
  const calls: Call[] = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const call: Call = {
      method: init?.method ?? 'GET',
      path: new URL(String(input)).pathname.replace('/api/public/v3', ''),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    const { status = 200, body = {} } = answer(call);
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  });
  const gw = createShipmondoGateway({
    apiUser,
    apiKey: API_KEY,
    baseUrl: BASE,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    maxAttempts: 1,
    policy: { enableWrites: true },
  });
  return { gw, calls };
}

const ADDRESS = { name: 'Demo Lager ApS', address1: 'Industrivej 1', zipcode: '5000', city: 'Odense C', countryCode: 'DK' };
const RECEIVER = { name: 'Lise Jensen', address1: 'Skovvej 2', zipcode: '8000', city: 'Aarhus C', countryCode: 'DK' };
const SHIPMENT = { productCode: 'GLSDK_SD', sender: ADDRESS, receiver: RECEIVER, parcels: [{ weightGrams: 1500 }], reference: 'Ordre 1042' };

const shipmondo = (call: Call) => {
  if (call.path === '/quotes') return { body: { product_code: 'GLSDK_SD', price: 59.5, price_before_vat: 47.6, currency_code: 'DKK' } };
  if (call.path === '/shipments') return { body: { id: 6011827, pkg_no: '00340434292135100142', price: '59.50', carrier_code: 'gls', product_code: 'GLSDK_SD' } };
  return { body: {} };
};
const bookings = (calls: Call[]) => calls.filter(c => c.method === 'POST' && c.path !== '/quotes');

describe('the catalog', () => {
  it('marks exactly the tools that buy freight with costsMoney, and each of them moves money', () => {
    const costs = shipmondoToolCatalog.filter(entry => entry.costsMoney).map(entry => entry.name).sort();
    expect(costs).toEqual(['close_bulk_waybill', 'create_return_label', 'create_shipment', 'ship_fulfillment', 'ship_sales_order', 'ship_sales_orders']);
    for (const entry of shipmondoToolCatalog.filter(e => e.costsMoney)) {
      expect(entry.movesMoney).toBe(true);
      expect(entry.riskLevel).not.toBe('read');
      expect(JSON.stringify(entry.inputSchema)).toContain('allowDuplicate');
    }
  });

  it('caps a batch of bookings at the limit per call', () => {
    expect(shipmondoToolCatalog.find(e => e.name === 'ship_sales_orders')?.batch?.maxItems).toBe(MAX_BOOKINGS_PER_CALL);
  });
});

describe('create_shipment', () => {
  it('asks the exact price first and gives it with the price charged', async () => {
    const { gw, calls } = recording(shipmondo);
    const result = await gw.callTool('create_shipment', SHIPMENT);
    expect(result.isError).toBeUndefined();
    expect(calls.map(c => `${c.method} ${c.path}`)).toEqual(['POST /quotes', 'POST /shipments']);
    expect(calls[0]?.body).toMatchObject({ product_code: 'GLSDK_SD', receiver: { zipcode: '8000', country_code: 'DK' }, parcels: [{ quantity: 1, weight: 1500 }] });
    const data = result.structuredContent as Record<string, any>;
    expect(data.booked).toBe(true);
    expect(data.quote).toEqual({ priceIncludingVat: '59.50', priceExcludingVat: '47.60', currencyCode: 'DKK' });
    expect(data.shipment).toMatchObject({ id: '6011827', price: '59.50', packageNumber: '00340434292135100142' });
    expect(data.costNote).toMatch(/Freight was bought/);
  });

  it('still books when the quote fails, and says the quote is missing', async () => {
    const { gw, calls } = recording(call => (call.path === '/quotes' ? { status: 500 } : shipmondo(call)));
    const result = await gw.callTool('create_shipment', SHIPMENT);
    expect(result.isError).toBeUndefined();
    expect(bookings(calls)).toHaveLength(1);
    expect((result.structuredContent as Record<string, unknown>).quote).toBeNull();
  });

  it('refuses the same booking within 10 minutes, and books it again only when allowed', async () => {
    const { gw, calls } = recording(shipmondo);
    expect((await gw.callTool('create_shipment', SHIPMENT)).isError).toBeUndefined();
    const again = await gw.callTool('create_shipment', SHIPMENT);
    expect(again.isError).toBe(true);
    expect(texts(again)[0]).toMatch(/less than 10 minutes ago.*Nothing was booked/);
    expect(bookings(calls)).toHaveLength(1);
    // Spelling and spacing do not make it another booking.
    const respelled = await gw.callTool('create_shipment', { ...SHIPMENT, receiver: { ...RECEIVER, name: ' LISE  jensen ' } });
    expect(respelled.isError).toBe(true);
    expect((await gw.callTool('create_shipment', { ...SHIPMENT, allowDuplicate: true })).isError).toBeUndefined();
    expect(bookings(calls)).toHaveLength(2);
    // Another order (reference) for the same receiver is another booking.
    expect((await gw.callTool('create_shipment', { ...SHIPMENT, reference: 'Ordre 1043' })).isError).toBeUndefined();
    expect(bookings(calls)).toHaveLength(3);
  });

  it('lets a booking Shipmondo refused be repeated, but not one whose outcome is unknown', async () => {
    let status = 422;
    const { gw, calls } = recording(call => (call.path === '/shipments' ? { status, body: { error: 'Receiver zipcode is invalid' } } : shipmondo(call)));
    expect((await gw.callTool('create_shipment', SHIPMENT)).isError).toBe(true);
    status = 502;
    expect((await gw.callTool('create_shipment', SHIPMENT)).isError).toBe(true);
    expect(bookings(calls)).toHaveLength(2);
    const third = await gw.callTool('create_shipment', SHIPMENT);
    expect(texts(third)[0]).toMatch(/less than 10 minutes ago/);
    expect(bookings(calls)).toHaveLength(2);
  });

  it('keeps the guard per account', async () => {
    const a = recording(shipmondo, 'uuuu-ssss-eeee-rrrr-1');
    const b = recording(shipmondo, 'uuuu-ssss-eeee-rrrr-2');
    expect((await a.gw.callTool('create_shipment', SHIPMENT)).isError).toBeUndefined();
    expect((await b.gw.callTool('create_shipment', SHIPMENT)).isError).toBeUndefined();
  });

  it(`refuses more than ${MAX_PARCELS_PER_SHIPMENT} parcels before anything is sent`, async () => {
    const { gw, calls } = recording(shipmondo);
    const result = await gw.callTool('create_shipment', { ...SHIPMENT, parcels: [{ weightGrams: 1000, quantity: 6 }, { weightGrams: 1000, quantity: 5 }] });
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toMatch(/at most 10 parcels/);
    expect(calls).toHaveLength(0);
  });
});

describe('booking through a template', () => {
  const order = { id: 9, order_fulfillments: [{ id: 1, shipment_id: 501, cancelled: false }, { id: 2, shipment_id: 400, cancelled: true }] };
  const answer = (call: Call) => {
    if (call.path === '/sales_orders/9/create_shipment') return { body: order };
    if (call.path === '/fulfillments/3/create_shipment') return { body: { id: 3, shipment_id: 502 } };
    if (call.path.startsWith('/shipments/')) return { body: { id: Number(call.path.split('/')[2]), price: '49.00', carrier_code: 'post_nord' } };
    return { body: {} };
  };

  it('ship_sales_order gives each shipment of the order with its price, and refuses a repeat', async () => {
    const { gw, calls } = recording(answer);
    const result = await gw.callTool('ship_sales_order', { salesOrderId: '9' });
    expect(result.isError).toBeUndefined();
    const data = result.structuredContent as { shipments: Array<Record<string, unknown>> };
    expect(data.shipments).toHaveLength(1);
    expect(data.shipments[0]).toMatchObject({ id: '501', price: '49.00' });
    expect((await gw.callTool('ship_sales_order', { salesOrderId: '9' })).isError).toBe(true);
    expect(calls.filter(c => c.method === 'POST')).toHaveLength(1);
  });

  it('ship_fulfillment gives its shipment with the price', async () => {
    const { gw } = recording(answer);
    const result = await gw.callTool('ship_fulfillment', { fulfillmentId: '3' });
    expect((result.structuredContent as { shipments: unknown[] }).shipments[0]).toMatchObject({ id: '502', price: '49.00' });
  });

  it(`ship_sales_orders takes at most ${MAX_BOOKINGS_PER_CALL} rows and does not resend a row booked a moment ago`, async () => {
    const { gw, calls } = recording(answer);
    const tooMany = await gw.callTool('ship_sales_orders', { items: Array.from({ length: MAX_BOOKINGS_PER_CALL + 1 }, (_, i) => ({ salesOrderId: String(i + 1) })) });
    expect(tooMany.isError).toBe(true);
    expect(calls).toHaveLength(0);
    await gw.callTool('ship_sales_order', { salesOrderId: '9' });
    const batch = await gw.callTool('ship_sales_orders', { items: [{ salesOrderId: '9' }, { salesOrderId: '10' }] });
    const outcome = batch.structuredContent as { items: Array<{ status: string; reason?: string }> };
    expect(outcome.items[0]?.status).toBe('failed');
    expect(outcome.items[0]?.reason).toMatch(/less than 10 minutes ago/);
    expect(calls.filter(c => c.path === '/sales_orders/9/create_shipment')).toHaveLength(1);
    const allowed = await gw.callTool('ship_sales_orders', { items: [{ salesOrderId: '9' }], allowDuplicate: true });
    expect((allowed.structuredContent as { ok: number }).ok).toBe(1);
  });
});

describe('cancel_shipment', () => {
  for (const [refunded, expected] of [
    [true, /has been refunded/],
    [false, /NOT been refunded\. .*must be refunded in Shipmondo/],
    [undefined, /did not say whether the freight was refunded/],
  ] as const) {
    it(`says plainly when refunded is ${String(refunded)}`, async () => {
      const { gw } = recording(() => ({ body: { cancelled: true, cancelled_at_carrier: true, ...(refunded === undefined ? {} : { refunded }) } }));
      const result = await gw.callTool('cancel_shipment', { shipmentId: '6011827' });
      const data = result.structuredContent as Record<string, unknown>;
      expect(data.cancelled).toBe(true);
      expect(data.refunded).toBe(refunded ?? null);
      expect(String(data.refundNote)).toMatch(expected);
    });
  }
});

describe('the guards across calls', () => {
  it('lets only one of two equal bookings made at the same time through', async () => {
    const { gw, calls } = recording(shipmondo);
    const [a, b] = await Promise.all([gw.callTool('create_shipment', SHIPMENT), gw.callTool('create_shipment', SHIPMENT)]);
    expect([a.isError, b.isError].filter(Boolean)).toHaveLength(1);
    expect(bookings(calls)).toHaveLength(1);
    const refused = a.isError ? a : b;
    expect(texts(refused)[0]).toMatch(/being booked right now|less than 10 minutes ago/);
  });

  it(`books at most ${MAX_BOOKINGS_PER_WINDOW} shipments per 10 minutes on one account, over many calls`, async () => {
    const { gw, calls } = recording(shipmondo);
    for (let i = 0; i < MAX_BOOKINGS_PER_WINDOW; i += 1) {
      expect((await gw.callTool('create_shipment', { ...SHIPMENT, reference: `Ordre ${i}` })).isError).toBeUndefined();
    }
    const over = await gw.callTool('create_shipment', { ...SHIPMENT, reference: 'Ordre 999' });
    expect(over.isError).toBe(true);
    expect(texts(over)[0]).toMatch(/booked 25 shipments through this server in the last 10 minutes/);
    const batch = await gw.callTool('ship_sales_orders', { items: [{ salesOrderId: '1' }] });
    expect(batch.isError).toBe(true);
    expect(bookings(calls)).toHaveLength(MAX_BOOKINGS_PER_WINDOW);
  });

  it('does not count a booking Shipmondo refused', async () => {
    const { gw } = recording(call => (call.path === '/shipments' ? { status: 422, body: { error: 'Invalid' } } : shipmondo(call)));
    for (let i = 0; i < MAX_BOOKINGS_PER_WINDOW + 3; i += 1) {
      expect(texts(await gw.callTool('create_shipment', { ...SHIPMENT, reference: `R${i}` }))[0]).not.toMatch(/in the last 10 minutes/);
    }
  });

  it('a batch larger than what is left of the window is refused whole', async () => {
    const { gw, calls } = recording(shipmondo);
    for (let i = 0; i < 20; i += 1) await gw.callTool('create_shipment', { ...SHIPMENT, reference: `Ordre ${i}` });
    const before = calls.length;
    const batch = await gw.callTool('ship_sales_orders', { items: Array.from({ length: 6 }, (_, i) => ({ salesOrderId: String(i + 1) })) });
    expect(batch.isError).toBe(true);
    expect(texts(batch)[0]).toMatch(/may book 5 more shipments/);
    expect(calls.length).toBe(before);
  });

  it('exposes the guards and the booking keys, so a host can hold them across processes', () => {
    expect(shipmondoFreightGuards).toMatchObject({ duplicateWindowMs: 600_000, maxBookingsPerWindow: 25, maxParcelsPerShipment: 10, heldPer: 'process' });
    const one = freightBookingKeys('create_shipment', SHIPMENT);
    expect(one).toHaveLength(1);
    expect(one[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(freightBookingKeys('shipmondo_create_shipment', { ...SHIPMENT, receiver: { ...RECEIVER, name: 'lise  JENSEN' } })).toEqual(one);
    expect(freightBookingKeys('create_shipment', { ...SHIPMENT, reference: 'other' })).not.toEqual(one);
    expect(freightBookingKeys('ship_sales_orders', { items: [{ salesOrderId: '1' }, { salesOrderId: '2' }] })).toHaveLength(2);
    expect(freightBookingKeys('list_shipments', {})).toEqual([]);
  });
});
