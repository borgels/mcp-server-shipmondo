// Payments through the order's payment gateway (src/shipmondo/payments.ts): the order form gives the amounts
// authorized, captured and refunded, the answer of a capture, refund or void says what was asked and the amounts after
// it, the same capture or refund is not repeated within 10 minutes, and no tool that moves money can choose who gets it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createShipmondoGateway, paymentRepeatKeys, shipmondoToolCatalog } from '../src/gateway.js';
import { forgetBookings } from '../src/shipmondo/freight.js';
import { BASE, texts } from './helpers.js';

const API_KEY = 'tttt-gggg-wwww-vvvv-1'; // gitleaks:allow

const originalEnv = { ...process.env };
beforeEach(() => {
  for (const name of Object.keys(process.env)) if (name.startsWith('SHIPMONDO_')) delete process.env[name];
  forgetBookings();
});
afterEach(() => {
  process.env = { ...originalEnv };
});

type Call = { method: string; path: string; body?: any };

function recording(answer: (call: Call) => { status?: number; body?: unknown }) {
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
    apiUser: 'uuuu-ssss-eeee-rrrr-1',
    apiKey: API_KEY,
    baseUrl: BASE,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    maxAttempts: 1,
    policy: { enableWrites: true },
  });
  return { gw, calls };
}

const ORDER = {
  id: 9,
  order_id: '1042',
  order_status: 'packed',
  payment_status: 'partially_paid',
  payment_details: {
    currency_code: 'DKK',
    amount_including_vat: '500.00',
    vat_amount: '100.00',
    authorized_amount: '500.00',
    captured_amount: '200.00',
    refunded_amount: '0.00',
  },
};
const answers = () => ({ body: ORDER });
const posts = (calls: Call[]) => calls.filter(c => c.method === 'POST');

describe('the order form', () => {
  it('gives the amounts authorized, captured and refunded as decimal strings', async () => {
    const { gw } = recording(answers);
    const result = await gw.callTool('get_sales_order', { salesOrderId: '9' });
    const order = (result.structuredContent as { order: Record<string, unknown> }).order;
    expect(order).toMatchObject({ currencyCode: 'DKK', authorizedAmount: '500.00', capturedAmount: '200.00', refundedAmount: '0.00' });
  });
});

describe('capture, refund and void', () => {
  it('say what was asked and the amounts after the change', async () => {
    const { gw, calls } = recording(answers);
    const captured = await gw.callTool('capture_payment', { salesOrderId: '9', amount: '200.00' });
    expect(captured.isError).toBeUndefined();
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/sales_orders/9/capture', body: { amount: '200.00' } });
    expect((captured.structuredContent as { payment: unknown }).payment).toEqual({
      action: 'capture',
      amountRequested: '200.00',
      currencyCode: 'DKK',
      authorizedAmount: '500.00',
      capturedAmount: '200.00',
      refundedAmount: '0.00',
      paymentStatus: 'partially_paid',
    });
    const refunded = await gw.callTool('refund_payment', { salesOrderId: '9' });
    expect((refunded.structuredContent as { payment: { amountRequested: unknown } }).payment.amountRequested).toBeNull();
    const voided = await gw.callTool('void_payment', { salesOrderId: '9' });
    expect((voided.structuredContent as { payment: { action: string } }).payment.action).toBe('void');
  });

  it('refuse the same capture within 10 minutes, and let it through with allowDuplicate', async () => {
    const { gw, calls } = recording(answers);
    expect((await gw.callTool('capture_payment', { salesOrderId: '9', amount: '200' })).isError).toBeUndefined();
    const again = await gw.callTool('capture_payment', { salesOrderId: '9', amount: '200.00' });
    expect(again.isError).toBe(true);
    expect(texts(again)[0]).toMatch(/less than 10 minutes ago.*no money moved/);
    expect(posts(calls)).toHaveLength(1);
    // Another amount, another order or the other action is not a repeat.
    expect((await gw.callTool('capture_payment', { salesOrderId: '9', amount: '100.00' })).isError).toBeUndefined();
    expect((await gw.callTool('capture_payment', { salesOrderId: '10', amount: '200.00' })).isError).toBeUndefined();
    expect((await gw.callTool('refund_payment', { salesOrderId: '9', amount: '200.00' })).isError).toBeUndefined();
    expect((await gw.callTool('capture_payment', { salesOrderId: '9', amount: '200.00', allowDuplicate: true })).isError).toBeUndefined();
    expect(posts(calls)).toHaveLength(5);
  });

  it('refuse the same refund of the whole amount within 10 minutes', async () => {
    const { gw, calls } = recording(answers);
    await gw.callTool('refund_payment', { salesOrderId: '9' });
    expect((await gw.callTool('refund_payment', { salesOrderId: '9' })).isError).toBe(true);
    expect(posts(calls)).toHaveLength(1);
  });

  it('let a capture Shipmondo refused be repeated at once', async () => {
    let first = true;
    const { gw, calls } = recording(() => {
      if (first) {
        first = false;
        return { status: 422, body: { error: 'Invalid' } };
      }
      return answers();
    });
    expect((await gw.callTool('capture_payment', { salesOrderId: '9', amount: '200.00' })).isError).toBe(true);
    expect((await gw.callTool('capture_payment', { salesOrderId: '9', amount: '200.00' })).isError).toBeUndefined();
    expect(posts(calls)).toHaveLength(2);
  });

  it('are not counted with the freight bookings', async () => {
    const { gw } = recording(answers);
    for (let i = 1; i <= 30; i += 1) {
      expect((await gw.callTool('capture_payment', { salesOrderId: String(i) })).isError).toBeUndefined();
    }
  });

  it('give a host the key of a capture or refund, and none for other tools', () => {
    const one = paymentRepeatKeys('capture_payment', { salesOrderId: '9', amount: '200' });
    expect(one).toHaveLength(1);
    expect(one[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(paymentRepeatKeys('shipmondo_capture_payment', { salesOrderId: '9', amount: '200.00' })).toEqual(one);
    expect(paymentRepeatKeys('refund_payment', { salesOrderId: '9', amount: '200.00' })).not.toEqual(one);
    expect(paymentRepeatKeys('void_payment', { salesOrderId: '9' })).toEqual([]);
  });
});

describe('the tools that move money', () => {
  const moving = shipmondoToolCatalog.filter(entry => entry.movesMoney);

  /** Every property name anywhere in a JSON Schema, with the objects that hold them. */
  function walk(schema: unknown, visit: (name: string) => void, objects: Array<Record<string, unknown>>): void {
    if (Array.isArray(schema)) return schema.forEach(part => walk(part, visit, objects));
    if (typeof schema !== 'object' || schema === null) return;
    const node = schema as Record<string, unknown>;
    if (node.type === 'object') objects.push(node);
    if (typeof node.properties === 'object' && node.properties !== null) {
      for (const [name, value] of Object.entries(node.properties)) {
        visit(name);
        walk(value, visit, objects);
      }
    }
    for (const key of ['items', 'anyOf', 'oneOf', 'allOf', 'additionalProperties']) walk(node[key], visit, objects);
  }

  // Who gets the money: an account or bank number, a payee, cash on delivery (paid out to an account) or a freight payer.
  const RECIPIENT = [
    /iban/i,
    /swift/i,
    /^bic$/i,
    /bank/i,
    /payee/i,
    /payer/i,
    /beneficiar/i,
    /recipient/i,
    /account_?(?:number|no|id)?$/i,
    /reg_?no/i,
    /^cod$/i,
    /cash_?on_?delivery/i,
  ];

  it('are exactly the payment changes and the freight bookings', () => {
    expect(moving.map(entry => entry.name).sort()).toEqual([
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
  });

  for (const entry of shipmondoToolCatalog.filter(e => e.movesMoney)) {
    it(`${entry.name} takes no field that chooses who gets the money, and no field it does not know`, () => {
      const names: string[] = [];
      const objects: Array<Record<string, unknown>> = [];
      walk(entry.inputSchema, name => names.push(name), objects);
      for (const name of names) {
        for (const pattern of RECIPIENT) expect(name, `${entry.name}.${name}`).not.toMatch(pattern);
      }
      for (const object of objects) expect(object.additionalProperties, entry.name).toBe(false);
    });
  }
});
