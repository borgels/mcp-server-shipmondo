// Answers in a fixed form (outputSchema): a tool that declares one maps Shipmondo's response into it, lists it on the
// MCP server and in the gateway catalog, and returns its data as structuredContent in that form. An answer that does
// not fit is never refused: it goes on as text only.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createShipmondoGateway, shipmondoGatewayTools, shipmondoToolCatalog } from '../src/gateway.js';
import { amountString, summariseShipment } from '../src/shipmondo/api.js';
import { SHIPMONDO_TOOLS, mcpToolResult, OUTPUT_NOT_IN_FORM_NOTE } from '../src/tools/shipmondo.js';
import { BASE, connect, gateway, texts } from './helpers.js';

const originalEnv = { ...process.env };

beforeEach(() => {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('SHIPMONDO_')) delete process.env[name];
  }
});

afterEach(() => {
  process.env = { ...originalEnv };
});

// As in Shipmondo's documentation (GET /account/balance).
const BALANCE = { amount: 1000.5, currency_code: 'DKK', updated_at: '2026-12-08T09:00:00.000Z' };
const BALANCE_IN_FORM = { amount: '1000.50', currencyCode: 'DKK', updatedAt: '2026-12-08T09:00:00.000Z' };

// One shipment in the form of Shipmondo's documentation (GET /shipments), with made-up parties.
const SHIPMENT = {
  id: 6011827,
  created_at: '2026-12-07T13:15:02.000+01:00',
  carrier_code: 'gls',
  product_code: 'GLSDK_SD',
  price: '52.5',
  reference: 'Ordre 1042',
  order_id: '1042',
  pkg_no: '00340434292135100142',
  source_type: 'fulfillment',
  receiver: { name: 'Lise Jensen', zipcode: '8000', city: 'Aarhus C', country_code: 'DK' },
  sender: { name: 'Demo Lager ApS', zipcode: '5000', city: 'Odense C', country_code: 'DK' },
  service_point: { id: '96112', name: 'Pakkeshop Torvet' },
  parcels: [
    { quantity: 2, weight: 1500 },
    { quantity: 1, weight: 500 },
  ],
  return_shipment_id: null,
  origin_shipment_id: null,
};

const SHIPMENT_IN_FORM = {
  id: '6011827',
  createdAt: '2026-12-07T13:15:02.000+01:00',
  carrierCode: 'gls',
  productCode: 'GLSDK_SD',
  packageNumber: '00340434292135100142',
  reference: 'Ordre 1042',
  orderId: '1042',
  receiverName: 'Lise Jensen',
  receiverZipcode: '8000',
  receiverCity: 'Aarhus C',
  receiverCountry: 'DK',
  servicePointName: 'Pakkeshop Torvet',
  parcels: 3,
  weightGrams: 3500,
  price: '52.5',
  sourceType: 'fulfillment',
  isReturn: false,
  returnShipmentId: null,
};

const PAGE_HEADERS = { 'x-current-page': '1', 'x-per-page': '20', 'x-total-count': '1', 'x-total-pages': '1' };

describe('the form', () => {
  it('is declared as an object schema on the tools that have one, without format or $schema', () => {
    const balance = shipmondoGatewayTools.find(t => t.name === 'get_balance')!;
    expect(balance.outputSchema?.type).toBe('object');
    expect(balance.outputSchema?.additionalProperties).toBe(false);
    expect(JSON.stringify(balance.outputSchema)).not.toMatch(/"format"|\$schema/);
    expect(shipmondoGatewayTools.find(t => t.name === 'get_item')).not.toHaveProperty('outputSchema');
    expect(shipmondoToolCatalog.find(t => t.name === 'get_balance')?.outputSchema).toEqual(balance.outputSchema);
  });

  it('has an object root on every tool that declares one', () => {
    for (const tool of shipmondoGatewayTools.filter(t => t.outputSchema)) expect(tool.outputSchema?.type, tool.name).toBe('object');
  });

  it('writes amounts as decimal strings, never rounded', () => {
    expect(amountString(1000.5)).toBe('1000.50');
    expect(amountString(-12)).toBe('-12.00');
    expect(amountString(0.1 + 0.2)).toBe('0.30');
    expect(amountString(19.999)).toBe('19.999');
    expect(amountString('52.5')).toBe('52.5');
    expect(amountString('12.400,50')).toBeNull();
    expect(amountString(undefined)).toBeNull();
  });

  it('sums parcels and weights, and keeps null when a weight is missing', () => {
    expect(summariseShipment(SHIPMENT)).toEqual(SHIPMENT_IN_FORM);
    expect(summariseShipment({ parcels: [{ quantity: 2 }] })).toMatchObject({ parcels: 2, weightGrams: null });
    expect(summariseShipment({ origin_shipment_id: 5 })).toMatchObject({ isReturn: true });
    expect(summariseShipment(null)).toMatchObject({ id: null, parcels: null, isReturn: false });
  });
});

describe('the gateway', () => {
  it('returns the data in the form as structuredContent and as text', async () => {
    const { gw } = gateway({ [`GET ${BASE}/account/balance`]: { body: BALANCE } });
    const result = await gw.callTool('get_balance', {});
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual(BALANCE_IN_FORM);
    const tool = SHIPMONDO_TOOLS.find(t => t.name === 'shipmondo_get_balance')!;
    expect(tool.outputSchema!.safeParse(result.structuredContent).success).toBe(true);
    expect(texts(result)[0]).toContain(JSON.stringify(BALANCE_IN_FORM));
  });

  it('keeps the form for a field Shipmondo did not give: null, never left out', async () => {
    const { gw } = gateway({ [`GET ${BASE}/account/balance`]: { body: {} } });
    const result = await gw.callTool('get_balance', {});
    expect(result.structuredContent).toEqual({ amount: null, currencyCode: null, updatedAt: null });
  });

  it('lists shipments in the short form with the page from the headers', async () => {
    const seen: string[] = [];
    const fetchImpl = async (url: string | URL | Request) => {
      seen.push(String(url));
      return new Response(JSON.stringify([SHIPMENT]), { status: 200, headers: { 'content-type': 'application/json', ...PAGE_HEADERS } });
    };
    const gw = createShipmondoGateway({ apiUser: 'uuuu-ssss-eeee-rrrr-1', apiKey: 'tttt-gggg-wwww-vvvv-1', baseUrl: BASE, fetchImpl: fetchImpl as typeof fetch });
    const result = await gw.callTool('list_shipments', { orderId: '1042', perPage: 10 });
    expect(seen).toEqual([`${BASE}/shipments?order_id=1042&per_page=10`]);
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({ shipments: [SHIPMENT_IN_FORM], page: 1, totalPages: 1, totalCount: 1 });
    const tool = SHIPMONDO_TOOLS.find(t => t.name === 'shipmondo_list_shipments')!;
    expect(tool.outputSchema!.safeParse(result.structuredContent).success).toBe(true);
  });

  it('answers the connection check with the account name only', async () => {
    const { gw } = gateway({ [`GET ${BASE}/account/`]: { body: { name: 'Demo Lager ApS', country_code: 'DK', vat_no: '12345678' } } });
    const result = await gw.callTool('check_connection', {});
    expect(result.structuredContent).toEqual({ connected: true, accountName: 'Demo Lager ApS', countryCode: 'DK' });
  });
});

describe('the MCP server', () => {
  it('lists the form and returns structuredContent the SDK client checks against it', async () => {
    const { mcpClient } = await connect({ [`GET ${BASE}/account/balance`]: { body: BALANCE } });
    const { tools } = await mcpClient.listTools();
    expect(tools.find(t => t.name === 'shipmondo_get_balance')?.outputSchema?.type).toBe('object');
    expect(tools.find(t => t.name === 'shipmondo_get_item')?.outputSchema).toBeUndefined();
    const result = await mcpClient.callTool({ name: 'shipmondo_get_balance', arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual(BALANCE_IN_FORM);
    expect(texts(result)[0]).toBe(JSON.stringify(BALANCE_IN_FORM));
  });

  it('passes an answer that does not fit on as text only, never refused', () => {
    const tool = SHIPMONDO_TOOLS.find(t => t.name === 'shipmondo_get_balance')!;
    const wrong = { ...BALANCE_IN_FORM, amount: 1000.5 };
    const result = mcpToolResult(tool, wrong);
    expect(result).not.toHaveProperty('structuredContent');
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toBe(OUTPUT_NOT_IN_FORM_NOTE);
    expect(texts(result)[1]).toBe(JSON.stringify(wrong));
  });

  it('leaves a tool without a form as it was: text only', () => {
    const tool = SHIPMONDO_TOOLS.find(t => t.name === 'shipmondo_get_item')!;
    expect(mcpToolResult(tool, { id: 'i1' })).not.toHaveProperty('structuredContent');
  });
});
