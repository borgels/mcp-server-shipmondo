// Shipmondo's own behaviour: what the tools send, the delete that only removes an order without effect, the money
// tools in the catalog, the read-only POST for quotes, and both halves of the credential kept out of results.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createShipmondoGateway, shipmondoToolCatalog } from '../src/gateway.js';
import { readOnlyClient, type UpstreamClient } from '../src/shipmondo/client.js';
import { BASE, texts } from './helpers.js';

const API_USER = 'uuuu-ssss-eeee-rrrr-1';
const API_KEY = 'tttt-gggg-wwww-vvvv-1'; // gitleaks:allow

const originalEnv = { ...process.env };
beforeEach(() => {
  for (const name of Object.keys(process.env)) if (name.startsWith('SHIPMONDO_')) delete process.env[name];
});
afterEach(() => {
  process.env = { ...originalEnv };
});

type Call = { method: string; url: string; body?: unknown };

function recording(answer: (call: Call) => { status?: number; body?: unknown }) {
  const calls: Call[] = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const call: Call = { method: init?.method ?? 'GET', url: String(input), body: init?.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(call);
    const { status = 200, body = {} } = answer(call);
    return new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  });
  const gw = createShipmondoGateway({
    apiUser: API_USER,
    apiKey: API_KEY,
    baseUrl: BASE,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    maxAttempts: 1,
    policy: { enableWrites: true },
  });
  return { gw, calls };
}

/** The booking request among the calls (the price quote comes first). */
const shipmentCall = (calls: Call[]) => calls.find(c => c.method === 'POST' && c.url === `${BASE}/shipments`);

const ADDRESS = { name: 'Demo Lager ApS', address1: 'Industrivej 1', zipcode: '5000', city: 'Odense C', countryCode: 'DK' };

describe('create_shipment', () => {
  it("sends Shipmondo's fields: product, services, parties, parcels in grams and a service point", async () => {
    const { gw, calls } = recording(() => ({ body: { id: 6011827, pkg_no: '00340434292135100142' } }));
    const result = await gw.callTool('create_shipment', {
      productCode: 'GLSDK_SD',
      serviceCodes: 'EMAIL_NT,SMS_NT',
      sender: ADDRESS,
      receiver: { ...ADDRESS, name: 'Lise Jensen', email: 'lise@example.test', instruction: 'Ved bagdøren' },
      parcels: [{ weightGrams: 1500, quantity: 2, content: 'Kaffe' }],
      servicePointId: '96112',
      reference: 'Ordre 1042',
    });
    expect(result.isError).toBeUndefined();
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ method: 'POST', url: `${BASE}/quotes` });
    expect(calls[1]).toMatchObject({ method: 'POST', url: `${BASE}/shipments` });
    expect(calls[1]?.body).toEqual({
      own_agreement: false,
      product_code: 'GLSDK_SD',
      service_codes: 'EMAIL_NT,SMS_NT',
      reference: 'Ordre 1042',
      parties: [
        { type: 'sender', name: 'Demo Lager ApS', address1: 'Industrivej 1', postal_code: '5000', city: 'Odense C', country_code: 'DK' },
        {
          type: 'receiver',
          name: 'Lise Jensen',
          address1: 'Industrivej 1',
          postal_code: '5000',
          city: 'Odense C',
          country_code: 'DK',
          email: 'lise@example.test',
        },
      ],
      delivery_details: { instruction: 'Ved bagdøren' },
      parcels: [{ quantity: 2, weight: 1500, content: 'Kaffe' }],
      service_point_id: '96112',
    });
  });

  it('refuses a field it does not know before anything is sent, so no cash on delivery account can be given', async () => {
    const { gw, calls } = recording(() => ({}));
    const result = await gw.callTool('create_shipment', {
      productCode: 'GLSDK_SD',
      sender: ADDRESS,
      receiver: ADDRESS,
      parcels: [{ weightGrams: 1 }],
      cod: { account_number: '1234' },
    });
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });
});

// An order created through the API that nothing has happened to.
const DELETABLE = {
  id: 9,
  source_name: 'API',
  order_status: 'open',
  fulfillment_status: 'unfulfilled',
  shipped_percent: 0,
  payment_status: null,
  order_fulfillments: [],
};

describe('delete_sales_order', () => {
  for (const status of ['on_hold', 'cancelled']) {
    it(`deletes an order that is ${status}`, async () => {
      const { gw, calls } = recording(call => (call.method === 'GET' ? { body: { ...DELETABLE, order_status: status } } : { status: 204 }));
      expect((await gw.callTool('delete_sales_order', { salesOrderId: '9' })).isError).toBeUndefined();
      expect(calls.map(c => c.method)).toEqual(['GET', 'DELETE']);
    });
  }

  it('reads the order and deletes it when nothing has happened to it', async () => {
    const { gw, calls } = recording(call =>
      call.method === 'GET'
        ? { body: DELETABLE }
        : { status: 204 },
    );
    const result = await gw.callTool('delete_sales_order', { salesOrderId: '9' });
    expect(result.isError).toBeUndefined();
    expect(calls.map(c => `${c.method} ${c.url}`)).toEqual([`GET ${BASE}/sales_orders/9`, `DELETE ${BASE}/sales_orders/9`]);
    expect(result.structuredContent).toEqual({ deleted: true, salesOrderId: '9' });
  });

  for (const [what, order] of [
    ['packed', { fulfillment_status: 'partially_fulfilled', order_fulfillments: [{ id: 1 }] }],
    ['shipped', { fulfillment_status: 'unfulfilled', shipped_percent: 50 }],
    ['paid', { fulfillment_status: 'unfulfilled', payment_status: 'paid' }],
    ['authorized', { fulfillment_status: 'unfulfilled', payment_status: 'authorized' }],
    ['voided', { fulfillment_status: 'unfulfilled', shipped_percent: 0, payment_status: 'voided', order_fulfillments: [] }],
    ['unreadable (no fields)', {}],
    ['unreadable (no payment state)', { fulfillment_status: 'unfulfilled', shipped_percent: 0, order_fulfillments: [] }],
  ] as const) {
    it(`refuses an order that is ${what}, and sends no delete`, async () => {
      const { gw, calls } = recording(() => ({ body: { id: 9, ...order } }));
      const result = await gw.callTool('delete_sales_order', { salesOrderId: '9' });
      expect(result.isError).toBe(true);
      expect(texts(result)[0]).toContain('Refused: the sales order was not deleted');
      expect(calls.every(c => c.method === 'GET')).toBe(true);
    });
  }

  for (const [what, change, reason] of [
    ['from a webshop', { source_name: 'Demo Webshop' }, /came from a webshop/],
    ['without a source', { source_name: undefined }, /came from a webshop/],
    ['being processed', { order_status: 'processing' }, /being handled or has been sent/],
    ['packed', { order_status: 'packed' }, /being handled or has been sent/],
    ['sent', { order_status: 'sent' }, /being handled or has been sent/],
    ['without a status', { order_status: undefined }, /being handled or has been sent/],
    ['without shipped_percent', { shipped_percent: undefined }, /has been shipped, or that could not be read/],
  ] as const) {
    it(`refuses an otherwise untouched order ${what}`, async () => {
      const { gw, calls } = recording(() => ({ body: { ...DELETABLE, ...change } }));
      const result = await gw.callTool('delete_sales_order', { salesOrderId: '9' });
      expect(result.isError).toBe(true);
      expect(texts(result)[0]).toMatch(reason);
      expect(calls.every(c => c.method === 'GET')).toBe(true);
    });
  }
});

it('refuses a delete when the answer is for another order', async () => {
  const { gw, calls } = recording(() => ({ body: { id: 10, fulfillment_status: 'unfulfilled', shipped_percent: 0, payment_status: null } }));
  const result = await gw.callTool('delete_sales_order', { salesOrderId: '9' });
  expect(result.isError).toBe(true);
  expect(calls.every(c => c.method === 'GET')).toBe(true);
});

describe('send_label', () => {
  it("sends the label only to the receiver's own e-mail, as Shipmondo's object", async () => {
    const { gw, calls } = recording(() => ({ body: { id: 1 } }));
    await gw.callTool('create_shipment', {
      productCode: 'GLSDK_SD',
      sender: ADDRESS,
      receiver: { ...ADDRESS, name: 'Lise Jensen', email: 'lise@example.test' },
      parcels: [{ weightGrams: 1 }],
      sendLabelToReceiver: true,
    });
    expect((shipmentCall(calls)?.body as Record<string, unknown>).send_label).toEqual({ name: 'Lise Jensen', email: 'lise@example.test', label_format: 'a4_pdf' });
  });

  it('sends nothing without the e-mail', async () => {
    const { gw, calls } = recording(() => ({ body: { id: 1 } }));
    await gw.callTool('create_shipment', { productCode: 'GLSDK_SD', sender: ADDRESS, receiver: ADDRESS, parcels: [{ weightGrams: 1 }], sendLabelToReceiver: true });
    expect(shipmentCall(calls)?.body).not.toHaveProperty('send_label');
  });
});

describe('the catalog', () => {
  it('marks exactly the payment gateway changes and the freight bookings as moving money', () => {
    expect(shipmondoToolCatalog.filter(e => e.movesMoney).map(e => e.name).sort()).toEqual([
      'capture_payment',
      'close_bulk_waybill',
      'create_return_label',
      'create_shipment',
      'refund_payment',
      'ship_fulfillment',
      'ship_sales_order',
      'ship_sales_orders',
      'void_payment',
    ]);
    for (const entry of shipmondoToolCatalog) expect(entry.requiresConfirmation).toBe(entry.movesMoney);
  });

  it('has no tool that takes an account number, a bank detail or a receiver of money', () => {
    const text = JSON.stringify(shipmondoToolCatalog.map(e => e.inputSchema));
    expect(text).not.toMatch(/account_?number|iban|bank|"cod"/i);
  });

  it('offers no webhook, setting or carrier agreement tool', () => {
    for (const entry of shipmondoToolCatalog) {
      for (const op of entry.upstream) expect(op.path).not.toMatch(/webhook|setups|staff_accounts\/\{|frontend/);
    }
  });
});

describe('the read-only client', () => {
  it('allows the quote POST and nothing else', async () => {
    const inner = {
      get: async () => 'got',
      getOnce: async () => 'got once',
      getPage: async () => ({ items: [], page: 1, perPage: 20, totalCount: 0, totalPages: 1 }),
      post: async () => 'posted',
      patch: async () => 'patched',
      put: async () => 'put',
      delete: async () => 'deleted',
    } as unknown as UpstreamClient;
    const view = readOnlyClient(inner, 'shipmondo_get_shipping_quotes');
    await expect(view.post('/quotes/list', {})).resolves.toBe('posted');
    await expect(view.post('/shipments', {})).rejects.toThrow('refused');
    await expect(view.put('/shipments/1/cancel')).rejects.toThrow('refused');
    await expect(view.delete('/sales_orders/1')).rejects.toThrow('refused');
  });

  it('gets quotes without being a write', async () => {
    const { gw, calls } = recording(() => ({ body: [{ carrier_code: 'gls', product_code: 'GLSDK_SD', price: '52.50', currency_code: 'DKK' }] }));
    const result = await gw.callTool('get_shipping_quotes', {
      sender: { address1: 'Industrivej 1', zipcode: '5000', city: 'Odense C', countryCode: 'DK' },
      receiver: { address1: 'Torvet 2', zipcode: '8000', city: 'Aarhus C', countryCode: 'DK' },
      parcels: [{ weightGrams: 2000, content: 'Kaffe' }],
    });
    expect(result.isError).toBeUndefined();
    expect(calls[0]?.body).toEqual({
      sender: { address1: 'Industrivej 1', zipcode: '5000', city: 'Odense C', country_code: 'DK' },
      receiver: { address1: 'Torvet 2', zipcode: '8000', city: 'Aarhus C', country_code: 'DK' },
      parcels: [{ quantity: 1, weight: 2000, description: 'Kaffe' }],
    });
  });
});

describe('the credential', () => {
  it('removes the API user and the API key, whole, from what goes back', async () => {
    const { gw } = recording(() => ({ body: { id: 1, note: `user ${API_USER} key ${API_KEY}` } }));
    const result = await gw.callTool('get_shipment', { shipmentId: '1' });
    const text = JSON.stringify(result);
    expect(text).not.toContain(API_USER);
    expect(text).not.toContain(API_KEY);
  });

  it('sends HTTP Basic with the user and the key', async () => {
    const seen: string[] = [];
    const gw = createShipmondoGateway({
      apiUser: API_USER,
      apiKey: API_KEY,
      baseUrl: BASE,
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        seen.push(String((init?.headers as Record<string, string>).Authorization));
        return Response.json({ name: 'Demo' });
      }) as unknown as typeof fetch,
    });
    await gw.callTool('check_connection', {});
    expect(seen).toEqual([`Basic ${Buffer.from(`${API_USER}:${API_KEY}`).toString('base64')}`]);
  });
});
