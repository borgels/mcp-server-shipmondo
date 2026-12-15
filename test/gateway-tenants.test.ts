import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_KEY_HEADER, ShipmondoClient } from '../src/shipmondo/client.js';
import { forgetBookings } from '../src/shipmondo/freight.js';
import { createShipmondoGateway, shipmondoGatewayTools, shipmondoToolCatalog, type GatewayJsonObject } from '../src/gateway.js';
import { SHIPMONDO_TOOLS } from '../src/tools/shipmondo.js';
import { BASE, auditLines, connect, stubFetch, texts } from './helpers.js';

const originalEnv = { ...process.env };
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'shipmondo-mcp-'));
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('SHIPMONDO_')) {
      delete process.env[name];
    }
  }
});

afterEach(() => {
  process.env = { ...originalEnv };
  rmSync(dir, { recursive: true, force: true });
});

/** Placeholder credentials, built at runtime: long enough to be redacted by value. */
const fakeKey = (label: string) => `${label}-${'x'.repeat(12)}`;
// Keys with no piece of six characters in common: the redactor also removes any such piece of its own key.
const KEY_A = 'alpha-0123456789-kq';
const KEY_B = 'bravo-zyxwvutsrq-MP';
const ENV_KEY = 'envkey-ABCDEFGHIJ-77';

/** Upstream that answers every request with an error body echoing `echo`. */
function echoingFetch(echo: string) {
  return vi.fn(
    async () =>
      new Response(`upstream rejected credentials ${echo}`, { status: 400, headers: { 'content-type': 'text/plain' } }),
  ) as unknown as typeof fetch;
}

function headersOf(init?: RequestInit): Record<string, string> {
  return (init?.headers ?? {}) as Record<string, string>;
}

describe('explicit gateway credentials', () => {
  it('requires apiUser and apiKey, defaults baseUrl to the production API, and ignores the environment', () => {
    process.env.SHIPMONDO_API_KEY = ENV_KEY;
    process.env.SHIPMONDO_API_USER = 'env-user-0123456789';
    process.env.SHIPMONDO_BASE_URL = BASE;

    expect(() => createShipmondoGateway({ apiUser: 'uuuu-ssss-eeee-rrrr-1', baseUrl: BASE } as never)).toThrow(/requires options\.apiKey/);
    expect(() => createShipmondoGateway({ apiKey: KEY_A, baseUrl: BASE } as never)).toThrow(/requires options\.apiUser/);
    expect(() => createShipmondoGateway({ apiUser: 'uuuu-ssss-eeee-rrrr-1', apiKey: KEY_A })).not.toThrow();
    expect(() => createShipmondoGateway({ apiUser: 'uuuu-ssss-eeee-rrrr-1', apiKey: KEY_A, baseUrl: '' })).toThrow(/requires options\.baseUrl/);
    expect(() => createShipmondoGateway({ apiUser: 'uuuu-ssss-eeee-rrrr-1', apiKey: '  ', baseUrl: BASE })).toThrow(/requires options\.apiKey/);
    expect(() => createShipmondoGateway(undefined as never)).toThrow(/requires options\.apiKey/);
  });

  it('never reads credential variables from process.env, even when they are set', async () => {
    const reads = new Set<string>();
    const env = { ...process.env, SHIPMONDO_API_KEY: ENV_KEY, SHIPMONDO_BASE_URL: BASE };
    process.env = new Proxy(env, {
      get(target, property, receiver) {
        if (typeof property === 'string') {
          reads.add(property);
        }
        return Reflect.get(target, property, receiver);
      },
    });

    expect(() => createShipmondoGateway({ apiUser: 'uuuu-ssss-eeee-rrrr-1', baseUrl: BASE } as never)).toThrow(/requires options\.apiKey/);

    const fetchImpl = stubFetch({ [`GET ${BASE}/items/i1`]: { body: { id: 'i1' } } });
    const gw = createShipmondoGateway({ apiUser: 'uuuu-ssss-eeee-rrrr-1', apiKey: KEY_A, baseUrl: BASE, fetchImpl: fetchImpl as unknown as typeof fetch });
    const result = await gw.callTool('get_item', { itemId: 'i1' });
    expect(result.isError).toBeUndefined();
    expect(headersOf(fetchImpl.mock.calls[0]?.[1])[API_KEY_HEADER]).toBe(`Basic ${Buffer.from(`uuuu-ssss-eeee-rrrr-1:${KEY_A}`).toString('base64')}`);

    expect(reads.has('SHIPMONDO_API_KEY')).toBe(false);
    expect(reads.has('SHIPMONDO_API_USER')).toBe(false);
    expect(reads.has('SHIPMONDO_BASE_URL')).toBe(false);
  });

  it('still reads credentials from the environment in the standalone client', async () => {
    process.env.SHIPMONDO_API_KEY = ENV_KEY;
    process.env.SHIPMONDO_BASE_URL = BASE;
    const fetchImpl = vi.fn(async () => Response.json({})) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
    await new ShipmondoClient({ apiUser: 'uuuu-ssss-eeee-rrrr-1', fetchImpl }).get('/items/1');
    expect(headersOf(fetchImpl.mock.calls[0]?.[1] as RequestInit)[API_KEY_HEADER]).toBe(`Basic ${Buffer.from(`uuuu-ssss-eeee-rrrr-1:${ENV_KEY}`).toString('base64')}`);
  });
});

describe('per-instance redaction', () => {
  it('redacts each instance’s own key in its tool results', async () => {
    const a = createShipmondoGateway({ apiUser: 'uuuu-ssss-eeee-rrrr-1', apiKey: KEY_A, baseUrl: BASE, fetchImpl: echoingFetch(KEY_A) });
    const b = createShipmondoGateway({ apiUser: 'uuuu-ssss-eeee-rrrr-1', apiKey: KEY_B, baseUrl: BASE, fetchImpl: echoingFetch(KEY_B) });

    const resultA = texts(await a.callTool('get_item', { itemId: 'i1' })).join(' ');
    const resultB = texts(await b.callTool('get_item', { itemId: 'i1' })).join(' ');
    // The echoing error body is never read into the result; the key is not there in any form.
    expect(resultA).not.toContain(KEY_A);
    expect(resultB).not.toContain(KEY_B);
  });

  it('keeps redactors separate: an instance holds only its own secrets', () => {
    const a = new ShipmondoClient({ apiUser: 'uuuu-ssss-eeee-rrrr-1', apiKey: KEY_A, baseUrl: BASE, credentialEnv: {} });
    const b = new ShipmondoClient({ apiUser: 'uuuu-ssss-eeee-rrrr-1', apiKey: KEY_B, baseUrl: BASE, credentialEnv: {} });
    expect(a.redactor.hasSecret(KEY_A)).toBe(true);
    expect(a.redactor.hasSecret(KEY_B)).toBe(false);
    expect(b.redactor.hasSecret(KEY_B)).toBe(true);
    expect(b.redactor.hasSecret(KEY_A)).toBe(false);
    // B neither knows nor needs A's key: its text is only redacted for its own.
    expect(b.redactor.redact(`a=${KEY_A} b ${KEY_B}`)).toBe(`a=${KEY_A} b ‹redacted›`);
  });

  it('does not accumulate keys of earlier instances', () => {
    for (let index = 0; index < 200; index += 1) {
      createShipmondoGateway({ apiUser: 'uuuu-ssss-eeee-rrrr-1', apiKey: `short-lived-key-${index}`, baseUrl: BASE });
    }
    const fresh = new ShipmondoClient({ apiUser: 'uuuu-ssss-eeee-rrrr-1', apiKey: KEY_A, baseUrl: BASE, credentialEnv: {} });
    expect(fresh.redactor.redact('short-lived-key-7')).toBe('short-lived-key-7');
    // 200 gateways, each checking its key against the tool list: slow on a busy runner.
  }, 30_000);

  it('redacts audit records with the key of the instance that ran the call', async () => {
    process.env.SHIPMONDO_AUDIT_LOG = join(dir, 'audit.jsonl');
    const failing = (key: string) =>
      vi.fn(async () => {
        throw new TypeError(`connection refused while sending ${key}`);
      }) as unknown as typeof fetch;
    const a = createShipmondoGateway({ apiUser: 'uuuu-ssss-eeee-rrrr-1', apiKey: KEY_A, baseUrl: BASE, fetchImpl: failing(KEY_A), maxAttempts: 1 });
    const b = createShipmondoGateway({ apiUser: 'uuuu-ssss-eeee-rrrr-1', apiKey: KEY_B, baseUrl: BASE, fetchImpl: failing(KEY_B), maxAttempts: 1 });
    await a.callTool('get_item', { itemId: 'i1' }, { requestId: 'a' });
    await b.callTool('get_item', { itemId: 'i1' }, { requestId: 'b' });

    const errors = auditLines(process.env.SHIPMONDO_AUDIT_LOG).filter(line => line.action === 'error');
    expect(errors.map(line => line.requestId)).toEqual(['a', 'b']);
    const log = JSON.stringify(errors);
    expect(log).not.toContain(KEY_A);
    expect(log).not.toContain(KEY_B);
  });

  it('redacts with the server client’s key on the MCP path', async () => {
    const tool = SHIPMONDO_TOOLS.find(t => t.name === 'shipmondo_get_item')!;
    const original = tool.handler;
    tool.handler = async () => {
      throw new Error('failed with test-api-key');
    };
    try {
      const { mcpClient } = await connect();
      const result = await mcpClient.callTool({ name: 'shipmondo_get_item', arguments: { itemId: 'i1' } });
      expect(texts(result).join(' ')).not.toContain('test-api-key');
    } finally {
      tool.handler = original;
    }
  });

  it('lets a dropped instance and its key be garbage collected', async () => {
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc') as () => void;
    let gateway: ReturnType<typeof createShipmondoGateway> | undefined = createShipmondoGateway({ apiUser: 'uuuu-ssss-eeee-rrrr-1',
      apiKey: fakeKey('collectable'),
      baseUrl: BASE,
    });
    const ref = new WeakRef(gateway);
    gateway = undefined;
    for (let attempt = 0; attempt < 10 && ref.deref(); attempt += 1) {
      await new Promise(resolve => setImmediate(resolve));
      gc();
    }
    expect(ref.deref()).toBeUndefined();
  });
});

/** Sample input per tool, used to check each tool's declared upstream requests. */
const ADDRESS: GatewayJsonObject = { name: 'Demo Lager ApS', address1: 'Industrivej 1', zipcode: '5000', city: 'Odense C', countryCode: 'DK' };
const SAMPLE_INPUTS: Record<string, GatewayJsonObject> = {
  check_connection: {},
  get_account: {},
  get_balance: {},
  list_balance_movements: { createdFrom: '2026-11-01' },
  list_payment_requests: {},
  list_staff_accounts: {},
  list_shipments: { orderId: '1001' },
  get_shipment: { shipmentId: '42' },
  get_shipment_labels: { shipmentId: '42', labelFormat: '10x19_pdf' },
  get_end_of_day_list: { carrierCode: 'gls', from: '2026-12-01', to: '2026-12-01' },
  create_shipment: { productCode: 'GLSDK_SD', sender: ADDRESS, receiver: ADDRESS, parcels: [{ weightGrams: 1000 }] },
  cancel_shipment: { shipmentId: '42' },
  print_document: { documentType: 'shipment', documentId: '42', hostName: 'LAGER-PC', printerName: 'Zebra', labelFormat: '10x19_zpl' },
  list_carriers: { receiverCountry: 'DK' },
  list_shipping_products: { carrierCode: 'gls' },
  list_package_types: {},
  get_shipping_quotes: {
    sender: { address1: 'Industrivej 1', zipcode: '5000', city: 'Odense C', countryCode: 'DK' },
    receiver: { address1: 'Torvet 2', zipcode: '8000', city: 'Aarhus C', countryCode: 'DK' },
    parcels: [{ weightGrams: 2000 }],
  },
  find_pickup_points: { carrierCode: 'gls', countryCode: 'DK', zipcode: '8000' },
  list_pickup_requests: {},
  create_pickup_request: {
    carrierCode: 'ups',
    shipmentIds: ['42'],
    readyBy: '2026-12-09T08:00:00Z',
    closedBy: '2026-12-09T15:00:00Z',
    packageLocation: 'Ved porten',
    pickupAddress: { companyName: 'Demo Lager ApS', contactName: 'Lagerchef', contactPhone: '12345678', address1: 'Industrivej 1', zipcode: '5000', city: 'Odense C', countryCode: 'DK' },
  },
  list_return_portals: {},
  list_return_shipments: { returnPortalId: '7' },
  list_sales_orders: { orderId: '1001' },
  list_unshipped_orders: { pages: 2 },
  find_order: { orderNumber: '1001' },
  get_proforma_invoice: { shipmentId: '42' },
  get_pick_lists: { salesOrderIds: ['9'] },
  get_packing_slips: { salesOrderIds: ['9'] },
  create_return_label: { shipmentId: '42', productCode: 'GLSDK_SR' },
  get_sales_order: { salesOrderId: '9', includeFulfillments: true },
  list_packagings: {},
  list_shipment_templates: {},
  list_shipment_drafts: {},
  create_sales_order: {
    orderId: 'T-1001',
    currencyCode: 'DKK',
    shipTo: ADDRESS,
    lines: [{ name: 'Kaffe', quantity: 2, unitPriceExcludingVat: '40.00' }],
    amountIncludingVat: '100.00',
    vatAmount: '20.00',
  },
  update_sales_order: { salesOrderId: '9', orderStatus: 'on_hold' },
  update_delivery_address: { salesOrderId: '9', shipTo: ADDRESS },
  update_service_point: {
    salesOrderId: '9',
    servicePoint: { id: '95558', name: 'Kiosken', address1: 'Vestergade 1', zipcode: '8000', city: 'Aarhus C', countryCode: 'DK' },
  },
  update_order_lines: { salesOrderId: '9', change: [{ lineId: '5', quantity: 0 }], add: [{ name: 'Kaffe', quantity: 1, unitPriceExcludingVat: '40.00' }] },
  set_sales_order_note: { salesOrderId: '9', note: 'Ring før levering' },
  hold_sales_order: { salesOrderId: '9' },
  resume_sales_order: { salesOrderId: '9' },
  ship_sales_order: { salesOrderId: '9' },
  ship_sales_orders: { items: [{ salesOrderId: '9' }] },
  create_fulfillment: { salesOrderId: '9', lines: [{ orderLineId: '5', quantity: 1 }] },
  ship_fulfillment: { fulfillmentId: '3' },
  mark_sales_order_paid: { salesOrderId: '9' },
  delete_sales_order: { salesOrderId: '9' },
  capture_payment: { salesOrderId: '9', amount: '100.00' },
  refund_payment: { salesOrderId: '9' },
  void_payment: { salesOrderId: '9' },
  list_items: { sku: 'KAF-1' },
  get_item: { itemId: 'i1' },
  create_item: { sku: 'KAF-1', name: 'Kaffe' },
  create_items: { items: [{ sku: 'KAF-1', name: 'Kaffe' }] },
  update_item: { itemId: '11', bin: 'A-01-03' },
  get_statistics: { kind: 'shipments', dateFrom: '2026-11-01', dateTo: '2026-11-30', groupBy: 'carrier_code' },
  get_statistics_options: {},
  list_printers: {},
  list_bulk_waybills: {},
  list_bookkeeping_integrations: {},
  list_payment_gateways: {},
  get_shipping_overview: { from: '2026-12-08', to: '2026-12-08' },
  get_shipment_draft: { draftId: '12' },
  create_shipment_draft: { productCode: 'GLSDK_SD', sender: ADDRESS, receiver: ADDRESS, parcels: [{ weightGrams: 1000 }] },
  update_shipment_draft: { draftId: '12', reference: 'Ordre 1001' },
  delete_shipment_draft: { draftId: '9' },
  get_bulk_waybill: { waybillId: '5' },
  create_bulk_waybill: { carrierCode: 'pdk', sender: ADDRESS, receiver: ADDRESS, packages: [{ productCode: 'PDK_PL', packageType: 'PALLET', amount: 2, weightGrams: 400000 }] },
  close_bulk_waybill: { waybillId: '5' },
  list_load_carriers: { waybillId: '5' },
  add_load_carrier: { waybillId: '5', packageType: 'PALLET' },
  cancel_fulfillment: { fulfillmentId: '3' },
  get_labels: { shipmentIds: ['42', '43'] },
  get_shipment_waybill: { shipmentId: '42' },
  get_letter_waybill: { carrierCode: 'bring', from: '2026-12-01T00:00:00Z', to: '2026-12-01T23:59:59Z' },
  get_shipment_qr_code: { shipmentId: '42' },
  get_shipment_requirements: { productCode: 'GLSDK_SD', senderCountry: 'DK', receiverCountry: 'DE' },
  list_service_point_types: { productCode: 'GLSDK_SD', countryCode: 'DK' },
  get_tracking_coverage: { carrierCode: 'gls' },
  print_documents: { hostName: 'LAGER-PC', jobs: [{ documentType: 'shipment', documentId: '42', printerName: 'Zebra', labelFormat: '10x19_zpl' }] },
};

describe('tool catalog', () => {
  it('lists every registered tool, matching the gateway definitions', async () => {
    expect(shipmondoToolCatalog.map(entry => entry.name)).toEqual(shipmondoGatewayTools.map(tool => tool.name));
    for (const entry of shipmondoToolCatalog) {
      const { upstream, broad, movesMoney, requiresConfirmation, costsMoney, ...definition } = entry;
      expect(typeof costsMoney).toBe('boolean');
      expect(requiresConfirmation).toBe(movesMoney);
      expect(typeof broad).toBe('boolean');
      if (broad) expect(entry.riskLevel).toBe('read');
      expect(definition).toEqual(shipmondoGatewayTools.find(tool => tool.name === entry.name));
      expect(upstream.length).toBeGreaterThan(0);
      for (const operation of upstream) {
        // A read is a GET, or the price quote, which is a POST that changes nothing.
        expect(operation.access === 'read' ? operation.method === 'GET' || ['/quotes/list', '/quotes', '/shipments/schema'].includes(operation.path) : true).toBe(true);
        if (entry.riskLevel === 'read') {
          expect(operation.access).toBe('read');
        }
      }
    }

    const { mcpClient } = await connect();
    const { tools } = await mcpClient.listTools();
    expect(tools.map(tool => tool.name).sort()).toEqual(
      shipmondoToolCatalog.map(entry => `shipmondo_${entry.name}`).sort(),
    );
    for (const tool of tools) {
      const entry = shipmondoToolCatalog.find(e => `shipmondo_${e.name}` === tool.name)!;
      expect(entry.title).toBe(tool.title);
      expect(entry.description).toBe(tool.description);
      expect(Object.keys(entry.inputSchema.properties as object).sort()).toEqual(
        Object.keys(tool.inputSchema.properties ?? {}).sort(),
      );
    }
  });

  it('is deeply frozen', () => {
    expect(Object.isFrozen(shipmondoToolCatalog)).toBe(true);
    const visit = (value: unknown) => {
      if (typeof value === 'object' && value !== null) {
        expect(Object.isFrozen(value)).toBe(true);
        Object.values(value).forEach(visit);
      }
    };
    visit(shipmondoToolCatalog);
    expect(() => {
      (shipmondoToolCatalog[0] as { name: string }).name = 'changed';
    }).toThrow(TypeError);
  });

  it('declares exactly the upstream requests each tool makes', async () => {
    process.env.SHIPMONDO_ENABLE_WRITES = 'true';
    for (const entry of shipmondoToolCatalog) {
      // Each tool on its own: one sample's booking must not count as a repeat of another's.
      forgetBookings();
      const input = SAMPLE_INPUTS[entry.name];
      expect(input, `sample input for ${entry.name}`).toBeDefined();
      // A sales order nothing has happened to, so the delete's own read lets it through.
      const fetchImpl = vi.fn(async () =>
        Response.json({
          ok: true,
          id: 9,
          source_name: 'API',
          order_status: 'open',
          fulfillment_status: 'unfulfilled',
          shipped_percent: 0,
          payment_status: null,
          order_fulfillments: [],
          order_lines: [{ id: 5 }],
          // A shipment a return label can be made from.
          parties: [
            { type: 'sender', name: 'Demo Lager ApS', address1: 'Industrivej 1', postal_code: '5000', city: 'Odense C', country_code: 'DK' },
            { type: 'receiver', name: 'Lise Jensen', address1: 'Skovvej 2', postal_code: '8000', city: 'Aarhus C', country_code: 'DK', email: 'lise@example.com' },
          ],
          parcels: [{ quantity: 1, weight: 1000 }],
        }),
      );
      const gw = createShipmondoGateway({ apiUser: 'uuuu-ssss-eeee-rrrr-1', apiKey: KEY_A, baseUrl: BASE, fetchImpl: fetchImpl as unknown as typeof fetch });
      const result = await gw.callTool(entry.name, input!);
      expect(result.isError, texts(result).join(' ')).toBeUndefined();

      const declared = entry.upstream.map(op => ({
        method: op.method,
        path: op.path.replace(/\{(\w+)\}/g, (_, name: string) => {
          const row = Array.isArray(input!.items) ? (input!.items[0] as GatewayJsonObject) : {};
          return encodeURIComponent(String(input![name] ?? row[name] ?? ''));
        }),
      }));
      const made = (fetchImpl.mock.calls as unknown as Array<[string, RequestInit]>).map(([url, init]) => ({
        method: init.method,
        path: new URL(url).pathname.slice(new URL(BASE).pathname.length),
      }));
      for (const request of made) {
        expect(declared, `${entry.name} made ${request.method} ${request.path}`).toContainEqual(request);
      }
    }
  });
});
