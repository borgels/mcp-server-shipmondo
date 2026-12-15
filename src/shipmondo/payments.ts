import { z } from 'zod/v4';
import { encodePathParam } from '../path-params.js';
import type { UpstreamClient } from './client.js';
import { guardedPayment } from './freight.js';
import { salesOrderDetail, salesOrderDetailForm } from './forms.js';
import { compact } from './shapes.js';

/**
 * Capturing, refunding and voiding the payment of a sales order through its payment gateway. The money always goes
 * the way the payment came: no input chooses who gets it. The answer says what was asked and the order's amounts after
 * the change; a capture or refund repeated within 10 minutes (same order, same amount) is refused unless allowed
 * (src/shipmondo/freight.ts, guardedPayment).
 */

export type PaymentAction = 'capture' | 'refund' | 'void';

const paymentResult = z.strictObject({
  action: z.enum(['capture', 'refund', 'void']),
  amountRequested: z.string().nullable().describe('The amount asked for, as a decimal string; null when the whole remaining amount was asked for.'),
  currencyCode: z.string().nullable(),
  authorizedAmount: z.string().nullable().describe('Authorized on the order after the change, as Shipmondo answered.'),
  capturedAmount: z.string().nullable().describe('Captured on the order after the change, as Shipmondo answered.'),
  refundedAmount: z.string().nullable().describe('Refunded on the order after the change, as Shipmondo answered.'),
  paymentStatus: z.string().nullable(),
});

export const paymentOutputShape = {
  order: salesOrderDetail,
  payment: paymentResult.describe('What was asked, and the payment amounts of the order after the change.'),
};

const WHAT: Record<PaymentAction, string> = {
  capture: 'the same capture (same sales order and amount)',
  refund: 'the same refund (same sales order and amount)',
  void: 'the same void',
};

/** Capture, refund or void through the order's payment gateway; capture and refund under the duplicate guard. */
export async function changePayment(
  client: UpstreamClient,
  action: PaymentAction,
  input: { salesOrderId: string; amount?: string; allowDuplicate?: true },
): Promise<unknown> {
  const path = `/sales_orders/${encodePathParam(input.salesOrderId, 'salesOrderId')}/${action}`;
  const body = action === 'void' ? undefined : compact({ amount: input.amount });
  const raw = await guardedPayment(client, `${action}_payment`, input, WHAT[action], () => client.post(path, body));
  const order = salesOrderDetailForm(raw);
  return {
    order,
    payment: {
      action,
      amountRequested: action === 'void' ? null : (input.amount ?? null),
      currencyCode: order.currencyCode,
      authorizedAmount: order.authorizedAmount,
      capturedAmount: order.capturedAmount,
      refundedAmount: order.refundedAmount,
      paymentStatus: order.paymentStatus,
    },
  };
}
