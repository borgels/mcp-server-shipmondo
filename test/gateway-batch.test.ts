// The shipmondo's batch tools through the gateway (src/batch.ts, src/shipmondo/api.ts).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { shipmondoToolCatalog, MAX_BATCH_ITEMS } from '../src/gateway.js';
import { BASE, gateway, texts } from './helpers.js';

const originalEnv = { ...process.env };
beforeEach(() => {
  process.env.SHIPMONDO_ENABLE_WRITES = 'true';
});
afterEach(() => {
  process.env = { ...originalEnv };
});

describe('batch tools through the gateway', () => {
  it('exports the limit', () => {
    expect(MAX_BATCH_ITEMS).toBe(200);
  });

  it('publishes the batch in the catalog, with the fields a host may log per row', () => {
    const ship = shipmondoToolCatalog.find(entry => entry.name === 'ship_sales_orders');
    expect(ship?.batch).toEqual({ itemsField: 'items', maxItems: 100, itemLogFields: ['salesOrderId'] });
    expect(shipmondoToolCatalog.find(entry => entry.name === 'create_item')?.batch).toBeUndefined();
    for (const entry of shipmondoToolCatalog.filter(e => e.batch)) {
      for (const field of entry.batch!.itemLogFields) {
        const items = (entry.inputSchema.properties as Record<string, { items: { properties: Record<string, unknown> } }>).items;
        expect(items?.items.properties, `${entry.name}.${field}`).toHaveProperty(field);
      }
    }
  });

  it('refuses a bad row before anything is sent', async () => {
    const { gw, fetchImpl } = gateway({});
    const result = await gw.callTool('ship_sales_orders', { items: [{ salesOrderId: '11' }, { salesOrderId: 'SO-12' }] });
    expect(result.isError).toBe(true);
    expect(texts(result).join(' ')).toContain('items[1].salesOrderId');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses duplicate rows before anything is sent', async () => {
    const { gw, fetchImpl } = gateway({});
    const result = await gw.callTool('create_items', { items: [{ sku: 'A', name: 'A' }, { sku: 'A', name: 'A' }] });
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toContain('Nothing was sent');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('creates each row on its own and answers per row', async () => {
    const { gw, fetchImpl } = gateway({ [`POST ${BASE}/items`]: { status: 201, body: { id: 'n1' } } });
    const result = await gw.callTool('create_items', { items: [{ sku: 'A', name: 'A' }, { sku: 'B', name: 'B' }, { sku: 'C', name: 'C' }] });
    expect(result.isError).toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(result.structuredContent).toMatchObject({ total: 3, ok: 3, failed: 0, unknown: 0 });
    expect(texts(result)[0]).toContain('All 3 rows were carried out.');
  });

  it('ships each sales order on its own, and a partly refused batch is not an error and says what happened', async () => {
    const { gw, fetchImpl } = gateway({
      [`POST ${BASE}/sales_orders/1/create_shipment`]: { body: { id: 1, fulfillment_status: 'fulfilled' } },
      [`POST ${BASE}/sales_orders/2/create_shipment`]: { status: 422, body: { error: 'no template' } },
      [`POST ${BASE}/sales_orders/3/create_shipment`]: { status: 500, body: {} },
    });
    const result = await gw.callTool('ship_sales_orders', {
      items: [{ salesOrderId: '1' }, { salesOrderId: '2' }, { salesOrderId: '3' }],
    });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(result.isError).toBeUndefined();
    const data = result.structuredContent as { items: Array<{ status: string }> };
    expect(data.items.map(i => i.status)).toEqual(['ok', 'failed', 'unknown']);
    const text = texts(result)[0] ?? '';
    expect(text).toContain('1 of 3 rows were carried out.');
    expect(text).toContain('may have been carried out');
    expect(text).not.toContain('changed nothing');
  });

  it('is an error, with the outcome per row, only when every row failed', async () => {
    const { gw } = gateway({ [`POST ${BASE}/items`]: { status: 422, body: { message: 'bad' } } });
    const result = await gw.callTool('create_items', { items: [{ sku: 'A', name: 'A' }, { sku: 'B', name: 'B' }] });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ ok: 0, failed: 2, unknown: 0 });
    expect(texts(result)[0]).toContain('changed nothing');
  });

  it('is not an error when the system answered with a 5xx: the rows may have been carried out', async () => {
    const { gw } = gateway({ [`POST ${BASE}/items`]: { status: 500, body: {} } });
    const result = await gw.callTool('create_items', { items: [{ sku: 'A', name: 'A' }] });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ ok: 0, failed: 0, unknown: 1 });
    expect(texts(result)[0]).not.toContain('changed nothing');
  });

});
