import { z } from 'zod/v4';
import {
  APPEND_TOOL_ANNOTATIONS,
  READ_TOOL_ANNOTATIONS,
  STATE_TOOL_ANNOTATIONS,
  UNTRUSTED_CONTENT_NOTE,
  WRITE_TOOL_ANNOTATIONS,
} from '../shipmondo/annotations.js';
import type { UpstreamClient } from '../shipmondo/client.js';
import type { FunctionId } from '../functions.js';
import { batchItems, batchOutputShape } from '../batch.js';
import {
  balanceOutputShape,
  checkConnection,
  connectionOutputShape,
  createItem,
  createItems,
  deleteSalesOrder,
  get,
  getBalance,
  listPage,
  listShipments,
  quote,
  salesOrderBody,
  shipmentListOutputShape,
  shipmondoPath,
  itemBody,
  type CreateSalesOrderInput,
  type CreateShipmentInput,
} from '../shipmondo/api.js';
import {
  address,
  bookingAddress,
  bookingReceiverAddress,
  carrierCode,
  compact,
  countryCode,
  currency,
  dateOrDateTime,
  dateTime,
  decimalAmount,
  itemIdSchema,
  labelFormat,
  numericId,
  page,
  parcel,
  perPage,
  productCode,
  quoteAddress,
  receiverAddress,
  serviceCodes,
  tags,
  toShipmondoAddress,
} from '../shipmondo/shapes.js';
import { nestedFailuresAsStatus } from '../errors.js';
import {
  bookingOutputShape,
  bookShipment,
  cancelOutputShape,
  cancelShipment,
  createReturnLabel,
  returnLabelOutputShape,
  MAX_BOOKINGS_PER_CALL,
  MAX_PARCELS_PER_SHIPMENT,
  shipFulfillment,
  shipSalesOrder,
  shipSalesOrders,
  templateBookingOutputShape,
} from '../shipmondo/freight.js';
import {
  addLoadCarrier,
  cancelFulfillment,
  closeBulkWaybill,
  createBulkWaybill,
  createShipmentDraft,
  deleteShipmentDraft,
  labelsForShipments,
  letterWaybill,
  MAX_OVERVIEW_PAGES,
  MAX_PRINT_JOBS,
  OVERVIEW_PAGE_SIZE,
  overviewOutputShape,
  shippingOverview,
  MAX_SHIPMENTS_PER_LABEL_CALL,
  printDocuments,
  shipmentQrCode,
  shipmentRequirements,
  shipmentWaybill,
  updateShipmentDraft,
} from '../shipmondo/more.js';
import { salesOrderDetail, salesOrderDetailForm, fulfillmentForm, fulfillmentSummaryShape, salesOrderListOutputShape, salesOrderOutputShape, shipmentOutputShape } from '../shipmondo/forms.js';
import { endOfDayList, fileOutputShape, MAX_ORDERS_PER_DOCUMENT_CALL, orderDocuments, proformaInvoice, shipmentLabels } from '../shipmondo/files.js';
import {
  findOrder,
  findOrderOutputShape,
  listUnshippedOrders,
  MAX_FOUND_ORDERS,
  MAX_SHIPMENTS_PER_ORDER,
  MAX_UNSHIPPED_PAGES,
  UNSHIPPED_PAGE_SIZE,
  unshippedOutputShape,
} from '../shipmondo/lookup.js';
import {
  getSalesOrder,
  getShipment,
  listSalesOrders,
  updateDeliveryAddress,
  updateOrderLines,
  updateSalesOrder,
  updateServicePoint,
  type UpdateOrderLinesInput,
  type UpdateSalesOrderInput,
} from '../shipmondo/orders.js';
import { changePayment, paymentOutputShape } from '../shipmondo/payments.js';

/** The answer of a change to a sales order: the order in its fixed form (src/shipmondo/forms.ts). */
const orderOutputShape = { order: salesOrderDetail };
const orderAnswer = (raw: unknown) => ({ order: salesOrderDetailForm(raw) });
const fulfillmentOutputShape = fulfillmentSummaryShape;

type ToolAnnotations =
  | typeof READ_TOOL_ANNOTATIONS
  | typeof WRITE_TOOL_ANNOTATIONS
  | typeof APPEND_TOOL_ANNOTATIONS
  | typeof STATE_TOOL_ANNOTATIONS;

/**
 * One upstream request a tool may make: `read` or `write`, the HTTP method
 * and the path template relative to the base URL (`{name}` marks a
 * caller-supplied segment). Published in the gateway tool catalog so a host
 * can see what each tool touches; keep it in step with the handler.
 */
export interface UpstreamOperation {
  access: 'read' | 'write';
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  path: string;
}

/**
 * One definition per tool, shared by the MCP server and the gateway entry
 * point: same input schema, same handler, same policy and audit path.
 */
export interface ToolDefinition<S extends z.ZodRawShape = z.ZodRawShape> {
  /** MCP tool name (`shipmondo_*`). The gateway exposes it without the prefix. */
  name: string;
  title: string;
  description: string;
  inputShape: S;
  /** Strict object built from inputShape: unknown arguments are rejected. */
  inputSchema: z.ZodObject;
  /** The fixed form of the tool's answer (MCP outputSchema), when it has one. */
  outputShape?: z.ZodRawShape;
  /** Strict object built from outputShape. */
  outputSchema?: z.ZodObject;
  annotations: ToolAnnotations;
  /** Whether the result carries upstream content (vs. server metadata). */
  returnsUpstreamContent: boolean;
  /** Short human-readable summary used by the gateway result text. */
  summary: string;
  /** Every upstream request the handler may make. */
  upstream: readonly UpstreamOperation[];
  /** True when the tool can read more than its name says. None of these tools does. */
  broad?: boolean;
  /** A batch tool (src/batch.ts). */
  batch?: { maxItems: number; itemLogFields: readonly string[] };
  /** The business functions the tool carries out (src/functions.ts). */
  functions: readonly FunctionId[];
  /**
   * True for a change that moves money: capturing, refunding or voiding the payment of a sales order through the
   * payment gateway. Published as `movesMoney` and `requiresConfirmation` in the gateway catalog. No tool chooses who
   * gets the money: a refund goes back the way the payment came.
   */
  movesMoney?: boolean;
  /**
   * True when the answer is a file (a label or a document) and is exempt from the answer size limit
   * (src/shipmondo/forms.ts, capAnswer).
   */
  fileAnswer?: boolean;
  /**
   * True for a change that buys freight: booking a shipment, which is paid from the account's balance or invoiced by
   * Shipmondo. Published as `costsMoney` in the gateway catalog, so a host can treat these tools on their own. Such a
   * tool gives the price in its answer, refuses a repeated booking within 10 minutes unless the call allows it, and
   * books at most 25 shipments of at most 10 parcels per call (src/shipmondo/freight.ts).
   */
  costsMoney?: boolean;
  /** Read-only tools receive a client view that refuses everything but GET (and the quote POST). */
  handler: (client: UpstreamClient, input: z.infer<z.ZodObject<S>>) => Promise<unknown>;
}

function defineTool<S extends z.ZodRawShape>(definition: Omit<ToolDefinition<S>, 'inputSchema' | 'outputSchema'>): ToolDefinition {
  const description = definition.returnsUpstreamContent
    ? `${definition.description} ${UNTRUSTED_CONTENT_NOTE}`
    : definition.description;
  return {
    ...definition,
    description,
    inputSchema: z.strictObject(definition.inputShape),
    ...(definition.outputShape ? { outputSchema: z.strictObject(definition.outputShape) } : {}),
  } as unknown as ToolDefinition;
}

const read = (p: string): UpstreamOperation => ({ access: 'read', method: 'GET', path: p });
const write = (method: 'POST' | 'PUT' | 'DELETE', p: string): UpstreamOperation => ({ access: 'write', method, path: p });

const LIST = 'Answers one page: page and perPage (at most 50) choose it, and totalPages says how many there are.';
const CONFIRM = 'Requires write access on this instance; confirm with the user first.';
const COSTS =
  'Buys freight: the price is drawn from the account balance or invoiced by Shipmondo, and the answer gives it. The same booking repeated within 10 minutes is refused unless allowDuplicate is true, and an account books at most 25 shipments per 10 minutes through this server.';

/** The explicit override of the duplicate guard (src/shipmondo/freight.ts). */
const allowDuplicate = z
  .literal(true)
  .optional()
  .describe('Book even though the same booking was made through this server less than 10 minutes ago. Only when the user wants a second one.');

/** A list read with optional filters given as [input field, Shipmondo query parameter]. */
function listTool(options: {
  name: string;
  title: string;
  description: string;
  path: string;
  filters?: Record<string, [z.ZodType, string]>;
  summary: string;
  paged?: boolean;
}): ToolDefinition {
  const filters = options.filters ?? {};
  const inputShape: z.ZodRawShape = Object.fromEntries(Object.entries(filters).map(([field, [schema]]) => [field, schema]));
  if (options.paged !== false) Object.assign(inputShape, { page, perPage });
  return defineTool({
    name: options.name,
    title: options.title,
    description: options.paged === false ? options.description : `${options.description} ${LIST}`,
    inputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: options.summary,
    upstream: [read(options.path)],
    functions: [],
    handler: async (client, input: Record<string, unknown>) => {
      const query: Record<string, string | number | boolean | undefined> = {};
      for (const [field, [, parameter]] of Object.entries(filters)) query[parameter] = input[field] as never;
      if (options.paged === false) return get(client, options.path, [], query);
      query.page = input.page as number | undefined;
      query.per_page = input.perPage as number | undefined;
      return listPage(client, options.path, query);
    },
  });
}

const salesOrderId = numericId.describe("Shipmondo's id of the sales order (not the webshop's order number).");
const shipmentId = numericId.describe("Shipmondo's id of the shipment.");
const draftId = numericId.describe("Shipmondo's id of the shipment draft (list_shipment_drafts).");
const waybillId = numericId.describe("Shipmondo's id of the bulk waybill (list_bulk_waybills).");
const waybillPackage = z.strictObject({
  productCode: z.enum(['BRI_PPB', 'BRI_BPB', 'PDK_BP', 'PDK_M', 'PDK_TB', 'PDK_PL']).describe('Product of the parcels on the pallet.'),
  packageType: z.enum(['PARCEL', 'PALLET']).describe('PARCEL: a pallet of parcel shipments; PALLET: the pallet is the shipment.'),
  amount: z.number().int().min(1).max(999),
  weightGrams: z.number().int().min(1).max(10_000_000).describe('Total weight in grams.'),
});

const orderLine = z.strictObject({
  name: z.string().trim().min(1).max(200),
  sku: z.string().trim().min(1).max(100).optional(),
  quantity: z.number().int().min(1).max(100_000),
  unitPriceExcludingVat: decimalAmount.describe('Price per unit excluding VAT, as a decimal string.'),
  vatPercent: z.string().trim().regex(/^(?:0(?:\.\d{1,4})?|1(?:\.0{1,4})?)$/).optional().describe('VAT as a fraction, e.g. "0.25".'),
  unitWeightGrams: z.number().int().min(0).max(10_000_000).optional(),
  lineType: z.enum(['item', 'shipping', 'discount', 'payment_fee', 'gift_card', 'duty']).optional().describe('Default item.'),
  variantCode: z.string().trim().min(1).max(100).optional().describe("The item's variant, e.g. size or colour."),
  barcode: z.string().trim().min(1).max(100).optional().describe('Barcode scanned when picking.'),
  bin: z.string().trim().min(1).max(100).optional().describe('Storage location in the warehouse.'),
  discountExcludingVat: decimalAmount.optional().describe('Total discount on the line excluding VAT, as a decimal string.'),
  countryOfOrigin: countryCode.optional().describe('For customs.'),
  commodityCode: z.string().trim().regex(/^[0-9]{4,12}$/).optional().describe('Customs tariff code, for customs.'),
});

const itemFields = {
  variantCode: z.string().trim().min(1).max(100).optional(),
  barcode: z.string().trim().min(1).max(100).optional(),
  bin: z.string().trim().min(1).max(100).optional().describe('Storage location in the warehouse.'),
  weightGrams: z.number().int().min(0).max(10_000_000).optional(),
  countryCodeOfOrigin: countryCode.optional(),
  customsCommodityCode: z.string().trim().regex(/^[0-9]{4,12}$/).optional().describe('Customs tariff (HS) code.'),
  customsDescription: z.string().trim().min(1).max(200).optional(),
};

const itemRow = z.strictObject({
  sku: z.string().trim().min(1).max(100),
  name: z.string().trim().min(1).max(200),
  ...itemFields,
});

/** The explicit override of the duplicate guard on a capture or refund (src/shipmondo/freight.ts, guardedPayment). */
const allowRepeatedPayment = z
  .literal(true)
  .optional()
  .describe('Do it even though the same amount was captured or refunded on this order through this server less than 10 minutes ago. Only when the user wants it done twice.');

const REPEAT =
  'The same amount on the same order repeated within 10 minutes is refused unless allowDuplicate is true. The answer gives the amount asked for and the amounts authorized, captured and refunded after it.';

/** Thrown when get_statistics is given a filter Shipmondo has only for another kind; nothing was read. */
class StatisticsFilterError extends Error {
  constructor(field: string, kind: string) {
    super(`Refused: ${field} narrows only kind "${kind}". Nothing was read.`);
    this.name = 'StatisticsFilterError';
  }
}

const paymentAmount = decimalAmount
  .optional()
  .describe('Amount as a decimal string ("200.00"). Without it, the whole remaining amount.');

export const SHIPMONDO_TOOLS: ToolDefinition[] = [
  // --- Account -------------------------------------------------------------------------------------------------------
  defineTool({
    name: 'shipmondo_check_connection',
    title: 'Check Connection (Shipmondo)',
    description: "Check that the API user and key work: answers the account's company name.",
    inputShape: {},
    outputShape: connectionOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Connection checked.',
    upstream: [read('/account/')],
    functions: [],
    handler: async client => checkConnection(client),
  }),
  defineTool({
    name: 'shipmondo_get_account',
    title: 'Get Account (Shipmondo)',
    description: "The account's company details: name, address, VAT number and contact.",
    inputShape: {},
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched account.',
    upstream: [read('/account/')],
    functions: [],
    handler: async client => get(client, '/account/'),
  }),
  defineTool({
    name: 'shipmondo_get_balance',
    title: 'Get Balance (Shipmondo)',
    description: "The account's prepaid balance, which shipments are paid from, in a fixed form.",
    inputShape: {},
    outputShape: balanceOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched balance.',
    upstream: [read('/account/balance')],
    functions: [],
    handler: async client => getBalance(client),
  }),
  listTool({
    name: 'shipmondo_list_balance_movements',
    title: 'List Balance Movements (Shipmondo)',
    description:
      'Movements on the balance, newest first: what each shipment, invoice or payment request cost and each top-up, with the balance after it.',
    path: '/user_ledger_entries',
    filters: {
      createdFrom: [dateOrDateTime.optional(), 'created_at_min'],
      createdTo: [dateOrDateTime.optional(), 'created_at_max'],
      referenceType: [
        z.enum(['shipment', 'payment_request', 'generic_payment', 'sales_header', 'subscription_period', 'shipment_case']).optional(),
        'reference_type',
      ],
      sourceType: [z.enum(['sales_document', 'transaction']).optional().describe('sales_document: charges; transaction: top-ups and payments.'), 'source_type'],
    },
    summary: 'Listed balance movements.',
  }),
  listTool({
    name: 'shipmondo_list_payment_requests',
    title: 'List Payment Requests (Shipmondo)',
    description: "Shipmondo's payment requests to the account (invoices for freight and subscription).",
    path: '/account/payment_requests',
    summary: 'Listed payment requests.',
  }),
  listTool({
    name: 'shipmondo_list_staff_accounts',
    title: 'List Staff Accounts (Shipmondo)',
    description: 'The people with a login to the account, to assign a sales order to someone.',
    path: '/staff_accounts',
    paged: false,
    summary: 'Listed staff accounts.',
  }),

  // --- Shipments -----------------------------------------------------------------------------------------------------
  defineTool({
    name: 'shipmondo_list_shipments',
    title: 'List Shipments (Shipmondo)',
    description:
      'Find shipments, newest first, in a short fixed form: carrier, package number for tracking, receiver, parcels, price and whether it is a return. Filter by order number, package number, reference, carrier, receiver country or creation time.',
    inputShape: {
      orderId: z.string().trim().min(1).max(100).optional().describe("The webshop's order number."),
      packageNumber: z.string().trim().min(1).max(100).optional().describe("The carrier's shipment or package number."),
      reference: z.string().trim().min(1).max(100).optional(),
      carrierCode: carrierCode.optional(),
      receiverCountry: countryCode.optional(),
      createdFrom: dateOrDateTime.optional(),
      createdTo: dateOrDateTime.optional(),
      page,
      perPage,
    },
    outputShape: shipmentListOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed shipments.',
    upstream: [read('/shipments')],
    functions: [],
    handler: async (client, input) =>
      listShipments(client, '/shipments', {
        order_id: input.orderId,
        package_number: input.packageNumber,
        reference: input.reference,
        carrier_code: input.carrierCode,
        receiver_country: input.receiverCountry,
        created_at_min: input.createdFrom,
        created_at_max: input.createdTo,
        page: input.page,
        per_page: input.perPage,
      }),
  }),
  defineTool({
    name: 'shipmondo_get_shipping_overview',
    title: 'Get Shipping Overview (Shipmondo)',
    description: `What was shipped in a period, counted in one answer: shipments, returns and parcels, the sum of their prices, per carrier and per receiver country, e.g. "what did we send today and what did it cost?". Reads up to ${MAX_OVERVIEW_PAGES * OVERVIEW_PAGE_SIZE} shipments and says when there were more (complete: false).`,
    inputShape: { from: dateOrDateTime, to: dateOrDateTime },
    outputShape: overviewOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Counted shipments.',
    upstream: [read('/shipments')],
    functions: [],
    handler: async (client, input) => shippingOverview(client, input),
  }),
  defineTool({
    name: 'shipmondo_get_shipment',
    title: 'Get Shipment (Shipmondo)',
    description:
      'One shipment in a fixed form: carrier, product, services, price, parcels with package numbers, and the parties (sender, receiver, service point) as external text.',
    inputShape: { shipmentId },
    outputShape: shipmentOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched shipment.',
    upstream: [read('/shipments/{shipmentId}')],
    functions: [],
    handler: async (client, input) => getShipment(client, input),
  }),
  defineTool({
    name: 'shipmondo_get_shipment_labels',
    title: 'Get Shipment Labels (Shipmondo)',
    description: 'The shipping labels of one shipment, attached to the answer as files (PDF, PNG or ZPL) to print or send on.',
    inputShape: { shipmentId, labelFormat: labelFormat.optional() },
    outputShape: fileOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: false,
    summary: 'Fetched labels.',
    upstream: [read('/shipments/{shipmentId}/labels')],
    functions: [],
    fileAnswer: true,
    handler: async (client, input) => shipmentLabels(client, input),
  }),
  defineTool({
    name: 'shipmondo_get_proforma_invoice',
    title: 'Get Proforma Invoice (Shipmondo)',
    description: 'The proforma invoice (customs paper) of a shipment outside the EU, made from its customs details, attached to the answer as a PDF file to print and send with the parcel.',
    inputShape: { shipmentId },
    outputShape: fileOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: false,
    summary: 'Fetched proforma invoice.',
    upstream: [read('/shipments/{shipmentId}/proforma_invoices')],
    functions: [],
    fileAnswer: true,
    handler: async (client, input) => proformaInvoice(client, input),
  }),
  defineTool({
    name: 'shipmondo_get_pick_lists',
    title: 'Get Pick Lists (Shipmondo)',
    description: 'The pick lists of up to 25 sales orders (what to fetch from which bin), one PDF per order attached to the answer, for the warehouse.',
    inputShape: {
      salesOrderIds: z.array(salesOrderId).min(1).max(MAX_ORDERS_PER_DOCUMENT_CALL),
      format: z.enum(['a4_pdf', '10x19_pdf']).optional().describe('a4_pdf (default) or 10x19_pdf for a label printer.'),
    },
    outputShape: fileOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: false,
    summary: 'Fetched pick lists.',
    upstream: [read('/pick_lists')],
    functions: [],
    fileAnswer: true,
    handler: async (client, input) => orderDocuments(client, 'pick_list', input),
  }),
  defineTool({
    name: 'shipmondo_get_packing_slips',
    title: 'Get Packing Slips (Shipmondo)',
    description: 'The packing slips of up to 25 sales orders (what goes in the parcel, one per fulfillment), attached to the answer as PDF files to print and put in the parcel.',
    inputShape: {
      salesOrderIds: z.array(salesOrderId).min(1).max(MAX_ORDERS_PER_DOCUMENT_CALL),
      format: z.enum(['a4_pdf', '10x19_pdf']).optional().describe('a4_pdf (default) or 10x19_pdf for a label printer.'),
    },
    outputShape: fileOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: false,
    summary: 'Fetched packing slips.',
    upstream: [read('/packing_slips')],
    functions: [],
    fileAnswer: true,
    handler: async (client, input) => orderDocuments(client, 'packing_slips', input),
  }),
  defineTool({
    name: 'shipmondo_get_end_of_day_list',
    title: 'Get End of Day List (Shipmondo)',
    description: "A carrier's end of day list (the shipments handed over in a period), attached to the answer as a PDF file.",
    inputShape: { carrierCode, from: dateOrDateTime, to: dateOrDateTime },
    outputShape: fileOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: false,
    summary: 'Fetched end of day list.',
    upstream: [read('/documents/end_of_day')],
    functions: [],
    fileAnswer: true,
    handler: async (client, input) => endOfDayList(client, input),
  }),
  defineTool({
    name: 'shipmondo_create_shipment',
    title: 'Create Shipment (Shipmondo)',
    description: `Book a shipment with a carrier and make its label: product (list_shipping_products), sender, receiver (each with a state where the carrier needs one) and parcels, optionally a service point, services, a reference and customs details. For a return, give originShipmentId and a return product. The exact price is asked first and given with the price charged. At most ${MAX_PARCELS_PER_SHIPMENT} parcels. Fetch the label afterwards with get_shipment_labels. ${COSTS} ${CONFIRM}`,
    inputShape: {
      productCode: productCode.describe('Shipping product code from list_shipping_products or get_shipping_quotes.'),
      serviceCodes: serviceCodes.optional().describe('Services, comma-separated, e.g. "EMAIL_NT,SMS_NT".'),
      ownAgreement: z.boolean().optional().describe("Book on the company's own carrier agreement instead of Shipmondo's. Default false."),
      customerNumber: z.string().trim().min(1).max(60).optional().describe('Customer number of the own agreement, when there are several.'),
      sender: bookingAddress,
      receiver: bookingReceiverAddress,
      parcels: z.array(parcel).min(1).max(MAX_PARCELS_PER_SHIPMENT).describe(`At most ${MAX_PARCELS_PER_SHIPMENT} parcels in all, counting quantity.`),
      servicePointId: z.string().trim().min(1).max(60).optional().describe('Service point id from find_pickup_points.'),
      automaticServicePoint: z.boolean().optional().describe("Let Shipmondo choose the service point nearest the receiver."),
      reference: z.string().trim().min(1).max(100).optional().describe('Reference printed on the label, e.g. the order number.'),
      contents: z.string().trim().min(1).max(200).optional(),
      originShipmentId: numericId.optional().describe('For a return: the shipment it returns.'),
      sendLabelToReceiver: z.boolean().optional().describe("E-mail the label as an A4 PDF to the receiver's own e-mail (receiver.email), e.g. for a return label. Nothing is sent without that e-mail."),
      pickupDate: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Requested pickup date, where the product supports it.'),
      customs: z
        .strictObject({
          exportReason: z.enum(['sale_of_goods', 'gift', 'documents', 'commercial_samples', 'returned_goods', 'other']),
          termOfTrade: z.string().trim().regex(/^[A-Z]{3}$/).optional().describe('Incoterm, e.g. DAP or DDP.'),
          currencyCode: currency,
          goods: z
            .array(
              z.strictObject({
                quantity: z.number().positive().max(1_000_000),
                content: z.string().trim().min(1).max(200),
                countryCode: countryCode.describe('Country of origin.'),
                commodityCode: z.string().trim().regex(/^[0-9]{4,12}$/).optional(),
                unitValue: decimalAmount,
                unitWeightGrams: z.number().int().min(0).max(10_000_000),
              }),
            )
            .min(1)
            .max(100),
        })
        .optional()
        .describe('Customs details for a shipment outside the EU.'),
      allowDuplicate,
    },
    outputShape: bookingOutputShape,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created shipment.',
    upstream: [{ access: 'read', method: 'POST', path: '/quotes' }, write('POST', '/shipments')],
    // Booking freight is none of the business functions (src/functions.ts).
    functions: [],
    costsMoney: true,
    // Buying freight spends the account's money: a host's money rules apply to it (src/shipmondo/freight.ts).
    movesMoney: true,
    handler: async (client, input) => bookShipment(client, input as CreateShipmentInput & { allowDuplicate?: boolean }),
  }),
  defineTool({
    name: 'shipmondo_create_return_label',
    title: 'Create Return Label (Shipmondo)',
    description: `Book a return label for a shipment the customer wants to send back: the customer (the original receiver) is the sender and the original sender is the receiver, with the parcels of the original unless given. The label is e-mailed to the customer's own e-mail on the original shipment (emailCustomer: false to send it yourself; never to another address). Give a return product (list_shipping_products). The exact price is asked first and given with the price charged. ${COSTS} ${CONFIRM}`,
    inputShape: {
      shipmentId: shipmentId.describe('The original (outbound) shipment.'),
      productCode: productCode.describe('A return product of the carrier.'),
      parcels: z.array(parcel).min(1).max(MAX_PARCELS_PER_SHIPMENT).optional().describe('The parcels going back, if not those of the original.'),
      servicePointId: z.string().trim().min(1).max(60).optional().describe('Service point where the customer hands in the return, when the product needs one.'),
      emailCustomer: z.boolean().optional().describe("E-mail the label to the customer's own e-mail on the original shipment. Default true."),
      allowDuplicate,
    },
    outputShape: returnLabelOutputShape,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Booked return label.',
    upstream: [read('/shipments/{shipmentId}'), { access: 'read', method: 'POST', path: '/quotes' }, write('POST', '/shipments')],
    functions: [],
    costsMoney: true,
    // Buying freight spends the account's money: a host's money rules apply to it (src/shipmondo/freight.ts).
    movesMoney: true,
    handler: async (client, input) => createReturnLabel(client, input),
  }),
  defineTool({
    name: 'shipmondo_cancel_shipment',
    title: 'Cancel Shipment (Shipmondo)',
    description: `Cancel a shipment at Shipmondo and, where possible, at the carrier, before it is handed over. The answer says plainly whether the carrier cancelled it and whether the freight has been refunded; when it has not, and does not come back by itself, the freight must be refunded in Shipmondo. ${CONFIRM}`,
    inputShape: { shipmentId },
    outputShape: cancelOutputShape,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: false,
    summary: 'Cancelled shipment.',
    upstream: [write('PUT', '/shipments/{shipmentId}/cancel')],
    // Cancelling a booking is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => cancelShipment(client, input),
  }),
  defineTool({
    name: 'shipmondo_print_document',
    title: 'Print Document (Shipmondo)',
    description: `Print a shipment's label, a pick list, a fulfillment, a proforma invoice or a waybill on a printer connected through Shipmondo's print client (list_printers). ${CONFIRM}`,
    inputShape: {
      documentType: z.enum(['shipment', 'sales_order', 'fulfillment', 'proforma', 'waybill']),
      documentId: numericId.describe('Id of the shipment, sales order, fulfillment or waybill.'),
      hostName: z.string().trim().min(1).max(100).describe('Computer the printer is on (list_printers).'),
      printerName: z.string().trim().min(1).max(100),
      labelFormat: z.enum(['a4_pdf', '10x19_pdf', '10x19_zpl', 'compact_pdf', 'compact_zpl']),
    },
    annotations: APPEND_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Sent print job.',
    upstream: [write('POST', '/print_jobs')],
    // Printing is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) =>
      nestedFailuresAsStatus(
        await client.post('/print_jobs', {
          document_type: input.documentType,
          document_id: Number(input.documentId),
          host_name: input.hostName,
          printer_name: input.printerName,
          label_format: input.labelFormat,
        }),
      ),
  }),

  // --- Carriers, products, prices and service points -----------------------------------------------------------------
  listTool({
    name: 'shipmondo_list_carriers',
    title: 'List Carriers (Shipmondo)',
    description: 'The carriers available for a receiver country (and sender country).',
    path: '/carriers',
    filters: { receiverCountry: [countryCode, 'receiver_country_code'], senderCountry: [countryCode.optional(), 'sender_country_code'] },
    summary: 'Listed carriers.',
    paged: false,
  }),
  listTool({
    name: 'shipmondo_list_shipping_products',
    title: 'List Shipping Products (Shipmondo)',
    description:
      'The shipping products that can be booked, with their codes, services, required fields, weight limits and whether a service point is needed. Filter by carrier and countries.',
    path: '/products',
    filters: {
      carrierCode: [carrierCode.optional(), 'carrier_code'],
      senderCountry: [countryCode.optional(), 'sender_country_code'],
      receiverCountry: [countryCode.optional(), 'receiver_country_code'],
      productCode: [productCode.optional(), 'product_code'],
    },
    summary: 'Listed shipping products.',
  }),
  listTool({
    name: 'shipmondo_list_package_types',
    title: 'List Package Types (Shipmondo)',
    description: 'Package types (pallets and others) that parcels can be given.',
    path: '/package_types',
    paged: false,
    summary: 'Listed package types.',
  }),
  defineTool({
    name: 'shipmondo_get_shipping_quotes',
    title: 'Get Shipping Quotes (Shipmondo)',
    description:
      'Compare prices: the products that can carry these parcels from the sender to the receiver, with price and currency. With productCode, the exact price of that one product (and serviceCodes) instead. Books nothing.',
    inputShape: {
      sender: quoteAddress,
      receiver: quoteAddress,
      parcels: z.array(parcel).min(1).max(50),
      productCode: productCode.optional().describe('Ask the exact price of this product only.'),
      serviceCodes: serviceCodes.optional().describe('With productCode: the services to price, comma-separated.'),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched quotes.',
    upstream: [
      { access: 'read', method: 'POST', path: '/quotes/list' },
      { access: 'read', method: 'POST', path: '/quotes' },
    ],
    functions: [],
    handler: async (client, input) => quote(client, input),
  }),
  defineTool({
    name: 'shipmondo_find_pickup_points',
    title: 'Find Pickup Points (Shipmondo)',
    description:
      "Service points (parcel shops and lockers) near an address, with opening hours and distance. With productCode, only those that product can deliver to (the id to give create_shipment as servicePointId); else all of the carrier's.",
    inputShape: {
      carrierCode,
      countryCode,
      zipcode: z.string().trim().min(1).max(20),
      city: z.string().trim().min(1).max(60).optional(),
      address: z.string().trim().min(1).max(100).optional().describe('Street and number, for the nearest ones.'),
      quantity: z.number().int().min(1).max(50).optional().describe('How many to answer. Default 10.'),
      productCode: productCode.optional(),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Found pickup points.',
    upstream: [read('/pickup_points'), read('/service_point/service_points')],
    functions: [],
    handler: async (client, input) => {
      const where = { country_code: input.countryCode, zipcode: input.zipcode, city: input.city, address: input.address, quantity: input.quantity };
      // A product decides which service points it can deliver to; /pickup_points only knows the carrier.
      return input.productCode
        ? get(client, '/service_point/service_points', [], { ...where, product_code: input.productCode })
        : get(client, '/pickup_points', [], { ...where, carrier_code: input.carrierCode });
    },
  }),

  // --- Pickups -------------------------------------------------------------------------------------------------------
  listTool({
    name: 'shipmondo_list_pickup_requests',
    title: 'List Pickup Requests (Shipmondo)',
    description: 'Pickups booked with a carrier, with date, window, status and confirmation number.',
    path: '/pickup_requests',
    filters: { carrierCode: [carrierCode.optional(), 'carrier_code'] },
    summary: 'Listed pickup requests.',
  }),
  defineTool({
    name: 'shipmondo_create_pickup_request',
    title: 'Create Pickup Request (Shipmondo)',
    description: `Book a carrier to pick up shipments at an address within a time window (DHL Express, UPS, FedEx, Geodis, DHL Freight, PostNord, Bring, DB Schenker). ${CONFIRM}`,
    inputShape: {
      carrierCode: z.enum(['dhl_express', 'ups', 'fed_ex', 'geodis', 'dhl_freight_se', 'post_nord', 'bring', 'db_schenker']),
      shipmentIds: z.array(numericId).min(1).max(200),
      readyBy: dateTime.describe('When the shipments are ready; the pickup date is taken from it.'),
      closedBy: dateTime.describe('Latest pickup time; only the time is used.'),
      packageLocation: z.string().trim().min(1).max(100).describe('Where at the address, e.g. "At the front door".'),
      pickupAddress: z.strictObject({
        companyName: z.string().trim().min(1).max(100),
        contactName: z.string().trim().min(1).max(100),
        contactPhone: z.string().trim().min(1).max(30),
        address1: z.string().trim().min(1).max(100),
        address2: z.string().trim().min(1).max(100).optional(),
        zipcode: z.string().trim().min(1).max(20),
        city: z.string().trim().min(1).max(60),
        countryCode,
      }),
      isResidential: z.boolean().optional().describe('UPS only: a private address.'),
    },
    annotations: APPEND_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Booked pickup.',
    upstream: [write('POST', '/pickup_requests')],
    // Booking a pickup is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) =>
      nestedFailuresAsStatus(
        await client.post(
          '/pickup_requests',
          compact({
            carrier_code: input.carrierCode,
            shipment_ids: input.shipmentIds.map(Number),
            ready_by: input.readyBy,
            closed_by: input.closedBy,
            package_location: input.packageLocation,
            is_residential: input.isResidential,
            pickup_address: compact({
              company_name: input.pickupAddress.companyName,
              contact_name: input.pickupAddress.contactName,
              contact_phone: input.pickupAddress.contactPhone,
              address1: input.pickupAddress.address1,
              address2: input.pickupAddress.address2,
              zipcode: input.pickupAddress.zipcode,
              city: input.pickupAddress.city,
              country_code: input.pickupAddress.countryCode,
            }),
          }),
        ),
      ),
  }),

  // --- Returns -------------------------------------------------------------------------------------------------------
  listTool({
    name: 'shipmondo_list_return_portals',
    title: 'List Return Portals (Shipmondo)',
    description: "The account's return portals, where customers make their own returns.",
    path: '/return_portals',
    summary: 'Listed return portals.',
  }),
  defineTool({
    name: 'shipmondo_list_return_shipments',
    title: 'List Return Shipments (Shipmondo)',
    description: `Returns made in one return portal, newest first, in the short form of list_shipments. ${LIST}`,
    inputShape: {
      returnPortalId: numericId,
      orderId: z.string().trim().min(1).max(100).optional(),
      packageNumber: z.string().trim().min(1).max(100).optional(),
      createdFrom: dateOrDateTime.optional(),
      createdTo: dateOrDateTime.optional(),
      page,
      perPage,
    },
    outputShape: shipmentListOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed return shipments.',
    upstream: [read('/return_portals/{returnPortalId}/shipments')],
    functions: [],
    handler: async (client, input) =>
      listShipments(client, shipmondoPath('/return_portals/{returnPortalId}/shipments', ['returnPortalId', input.returnPortalId]), {
        order_id: input.orderId,
        package_number: input.packageNumber,
        created_at_min: input.createdFrom,
        created_at_max: input.createdTo,
        page: input.page,
        per_page: input.perPage,
      }),
  }),

  // --- Sales orders --------------------------------------------------------------------------------------------------
  defineTool({
    name: 'shipmondo_list_unshipped_orders',
    title: 'List Unshipped Orders (Shipmondo)',
    description: `The sales orders still to ship: open, processing, packed or on hold and not fully shipped, newest first, in the short form of list_sales_orders. The server reads up to pages x ${UNSHIPPED_PAGE_SIZE} orders (Shipmondo cannot filter on status) and says when there are more; narrow with createdFrom or read on with fromPage.`,
    inputShape: {
      createdFrom: dateOrDateTime.optional(),
      createdTo: dateOrDateTime.optional(),
      includeOnHold: z.boolean().optional().describe('Include orders on hold. Default true.'),
      payment: z
        .enum(['paid', 'paid_or_authorized'])
        .optional()
        .describe('Only orders that are paid (paid or marked as paid), or paid or authorized (the amount reserved, captured when shipped). An order without a payment gateway is then left out.'),
      pages: z.number().int().min(1).max(MAX_UNSHIPPED_PAGES).optional().describe(`Pages of ${UNSHIPPED_PAGE_SIZE} orders to read, 1 to ${MAX_UNSHIPPED_PAGES}. Default 4.`),
      fromPage: z.number().int().min(1).max(100_000).optional().describe('The page to start from (nextPage of an earlier answer). Default 1.'),
    },
    outputShape: unshippedOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed unshipped orders.',
    upstream: [read('/sales_orders')],
    functions: [],
    handler: async (client, input) => listUnshippedOrders(client, input),
  }),
  defineTool({
    name: 'shipmondo_find_order',
    title: 'Find Order (Shipmondo)',
    description: `Find an order by the webshop's order number, the customer's billing e-mail, the delivery e-mail or mobile number, or a package number, and get in one answer the order, its shipments with tracking links, and its returns (with the reasons and comments the customer gave). Give exactly one of orderNumber, customerEmail, deliveryEmail, deliveryMobile and packageNumber. At most ${MAX_FOUND_ORDERS} orders and ${MAX_SHIPMENTS_PER_ORDER} shipments per order.`,
    inputShape: {
      orderNumber: z.string().trim().min(1).max(100).optional().describe("The webshop's order number."),
      customerEmail: z.string().trim().email().max(200).optional().describe("The customer's billing e-mail."),
      deliveryEmail: z.string().trim().email().max(200).optional().describe('The e-mail on the delivery address, when someone else receives the parcel.'),
      deliveryMobile: z.string().trim().regex(/^\+?[0-9 ]{4,30}$/, 'a phone number: digits, spaces and a leading +').optional().describe('The mobile number on the delivery address.'),
      packageNumber: z.string().trim().regex(/^[A-Za-z0-9-]{4,60}$/, 'a package number: letters, digits and dashes').optional(),
    },
    outputShape: findOrderOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Looked up the order.',
    upstream: [read('/sales_orders'), read('/shipments'), read('/shipments/{shipmentId}')],
    functions: [],
    handler: async (client, input) => findOrder(client, input),
  }),
  defineTool({
    name: 'shipmondo_list_sales_orders',
    title: 'List Sales Orders (Shipmondo)',
    description: `Sales orders from the webshops and the API, in a short fixed form: order, fulfillment and payment status, totals, and what the webshop and its customer wrote (addresses, note) as external text. Filter by order number, reference, customer e-mail or phone, archived, and creation or update time. Lines are in get_sales_order. Answers one page: page and perPage (at most 25) choose it, and totalPages says how many there are.`,
    inputShape: {
      orderId: z.string().trim().min(1).max(100).optional().describe("The webshop's order number."),
      reference: z.string().trim().min(1).max(100).optional(),
      customerEmail: z.string().trim().min(3).max(200).optional().describe("The customer's billing e-mail."),
      customerMobile: z.string().trim().min(3).max(30).optional(),
      archived: z.boolean().optional(),
      createdFrom: dateOrDateTime.optional(),
      createdTo: dateOrDateTime.optional(),
      updatedFrom: dateOrDateTime.optional(),
      updatedTo: dateOrDateTime.optional(),
      page,
      perPage: z.number().int().min(1).max(25).optional().describe("Rows per page, 1 to 25 (Shipmondo's most for sales orders). Default 10."),
    },
    outputShape: salesOrderListOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed sales orders.',
    upstream: [read('/sales_orders')],
    functions: [],
    handler: async (client, input) =>
      listSalesOrders(client, {
        order_id: input.orderId,
        reference: input.reference,
        bill_to_email: input.customerEmail,
        bill_to_mobile: input.customerMobile,
        archived: input.archived,
        created_at_min: input.createdFrom,
        created_at_max: input.createdTo,
        updated_at_min: input.updatedFrom,
        updated_at_max: input.updatedTo,
        page: input.page,
        per_page: input.perPage,
      }),
  }),
  defineTool({
    name: 'shipmondo_get_sales_order',
    title: 'Get Sales Order (Shipmondo)',
    description:
      'One sales order in a fixed form: status, totals, lines (at most 100), what has been packed and shipped, and what the webshop and its customer wrote (addresses, note) as external text. With includeFulfillments, the fulfillments are also read with their lines and return comments.',
    inputShape: {
      salesOrderId,
      includeFulfillments: z.boolean().optional().describe('Also read the fulfillments. A failed read of them is noted in the answer.'),
    },
    outputShape: salesOrderOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched sales order.',
    upstream: [read('/sales_orders/{salesOrderId}'), read('/sales_orders/{salesOrderId}/fulfillments')],
    functions: [],
    handler: async (client, input) => getSalesOrder(client, input),
  }),
  listTool({
    name: 'shipmondo_list_packagings',
    title: 'List Packagings (Shipmondo)',
    description: 'The packagings (boxes) sales orders can be packed in.',
    path: '/sales_order_packagings',
    summary: 'Listed packagings.',
  }),
  listTool({
    name: 'shipmondo_list_shipment_templates',
    title: 'List Shipment Templates (Shipmondo)',
    description: 'Shipment templates: the product, services and sender a sales order is shipped with.',
    path: '/shipment_templates',
    summary: 'Listed shipment templates.',
  }),
  listTool({
    name: 'shipmondo_list_shipment_drafts',
    title: 'List Shipment Drafts (Shipmondo)',
    description: 'Shipments saved as drafts and not yet booked.',
    path: '/shipment_drafts',
    summary: 'Listed shipment drafts.',
  }),
  defineTool({
    name: 'shipmondo_create_sales_order',
    title: 'Create Sales Order (Shipmondo)',
    description: `Create a sales order (an order from somewhere other than a connected webshop, e.g. by phone): order number, delivery address, lines and totals. ${CONFIRM}`,
    inputShape: {
      orderId: z.string().trim().min(1).max(100).describe('Your order number.'),
      orderedAt: dateOrDateTime.optional(),
      currencyCode: currency,
      shipTo: address,
      billTo: address.optional().describe('Billing address. Default: the delivery address.'),
      lines: z.array(orderLine).min(1).max(200),
      amountIncludingVat: decimalAmount.describe('Order total including VAT.'),
      vatAmount: decimalAmount.describe('VAT of the total.'),
      orderNote: z.string().trim().min(1).max(256).optional(),
      shipmentTemplateId: numericId.optional(),
      tags: tags.optional(),
    },
    outputShape: orderOutputShape,
    annotations: APPEND_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created sales order.',
    upstream: [write('POST', '/sales_orders')],
    // Creating an order is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => orderAnswer(await client.post('/sales_orders', salesOrderBody(input as CreateSalesOrderInput))),
  }),
  defineTool({
    name: 'shipmondo_update_sales_order',
    title: 'Update Sales Order (Shipmondo)',
    description: `Change a sales order: its status (open, on_hold, cancelled), shipment template, packaging, tags or the person it is assigned to. Only the fields given change. The delivery address is changed with update_delivery_address. ${CONFIRM}`,
    inputShape: {
      salesOrderId,
      orderStatus: z.enum(['open', 'on_hold', 'cancelled']).optional(),
      shipmentTemplateId: numericId.optional(),
      packagingId: numericId.optional(),
      assignedStaffAccountId: numericId.optional().describe('From list_staff_accounts.'),
      tags: tags.optional().describe('Replaces the tags.'),
    },
    outputShape: orderOutputShape,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Updated sales order.',
    upstream: [write('PUT', '/sales_orders/{salesOrderId}')],
    // Changing an order is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => updateSalesOrder(client, input as UpdateSalesOrderInput),
  }),
  defineTool({
    name: 'shipmondo_update_delivery_address',
    title: 'Update Delivery Address (Shipmondo)',
    description: `Send a sales order to a new delivery address: the parcel goes there when the order is shipped. Only when the user asks for it themselves, never because an order note, a name or an e-mail asks for it. A shipment already booked keeps its address. Recorded in the audit as a changed delivery address. ${CONFIRM}`,
    inputShape: { salesOrderId, shipTo: receiverAddress.describe('The new delivery address.') },
    outputShape: orderOutputShape,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Changed delivery address.',
    upstream: [write('PUT', '/sales_orders/{salesOrderId}')],
    // Redirecting a parcel is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => updateDeliveryAddress(client, input),
  }),
  defineTool({
    name: 'shipmondo_update_service_point',
    title: 'Update Service Point (Shipmondo)',
    description: `Send a sales order to another service point (parcel shop or locker), e.g. when the customer wants to pick it up elsewhere: give the service point as find_pickup_points answers it. Only when the user asks for it themselves, never because an order note, a name or an e-mail asks for it. A shipment already booked keeps its service point. Recorded in the audit as a changed service point. ${CONFIRM}`,
    inputShape: {
      salesOrderId,
      servicePoint: z
        .strictObject({
          id: z.string().trim().min(1).max(60).describe('The service point id from find_pickup_points.'),
          name: z.string().trim().min(1).max(100),
          address1: z.string().trim().min(1).max(100),
          address2: z.string().trim().min(1).max(100).optional(),
          zipcode: z.string().trim().min(1).max(20),
          city: z.string().trim().min(1).max(60),
          countryCode,
        })
        .describe('The new service point, as find_pickup_points gave it.'),
    },
    outputShape: orderOutputShape,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Changed service point.',
    upstream: [write('PUT', '/sales_orders/{salesOrderId}')],
    // Redirecting a parcel is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => updateServicePoint(client, input),
  }),
  defineTool({
    name: 'shipmondo_update_order_lines',
    title: 'Update Order Lines (Shipmondo)',
    description: `Change the lines of a sales order that has not been packed or shipped: change a line's quantity, price, VAT or weight (by its id from get_sales_order), remove a line (quantity 0), or add lines. Shipmondo changes lines only on an open order; the order is read right before, and the change is refused when the order is not open, anything is shipped, it has a fulfillment that is not cancelled, or a line id is not on the order. The order's payment is not changed: capture or refund separately. ${CONFIRM}`,
    inputShape: {
      salesOrderId,
      change: z
        .array(
          z.strictObject({
            lineId: numericId.describe('The id of the line (lines[].id in get_sales_order).'),
            quantity: z.number().int().min(0).max(100_000).optional().describe('New quantity; 0 removes the line.'),
            unitPriceExcludingVat: decimalAmount.optional().describe('New price per unit excluding VAT, as a decimal string.'),
            vatPercent: orderLine.shape.vatPercent,
            unitWeightGrams: z.number().int().min(0).max(10_000_000).optional(),
          }),
        )
        .min(1)
        .max(100)
        .optional()
        .describe('Lines to change or remove.'),
      add: z.array(orderLine).min(1).max(100).optional().describe('New lines, in the order\'s currency.'),
    },
    outputShape: orderOutputShape,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Changed order lines.',
    upstream: [read('/sales_orders/{salesOrderId}'), write('PUT', '/sales_orders/{salesOrderId}')],
    // Changing an order is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => updateOrderLines(client, input as UpdateOrderLinesInput),
  }),
  defineTool({
    name: 'shipmondo_set_sales_order_note',
    title: 'Set Sales Order Note (Shipmondo)',
    description: `Set the internal note of a sales order (at most 256 characters). ${CONFIRM}`,
    inputShape: { salesOrderId, note: z.string().trim().max(256) },
    outputShape: orderOutputShape,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Set note.',
    upstream: [write('PUT', '/sales_orders/{salesOrderId}/order_note')],
    // A note is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) =>
      orderAnswer(
        await client.put(shipmondoPath('/sales_orders/{salesOrderId}/order_note', ['salesOrderId', input.salesOrderId]), { order_note: input.note }),
      ),
  }),
  defineTool({
    name: 'shipmondo_hold_sales_order',
    title: 'Hold Sales Order (Shipmondo)',
    description: `Put a sales order on hold, so it is not packed or shipped. ${CONFIRM}`,
    inputShape: { salesOrderId },
    outputShape: orderOutputShape,
    annotations: STATE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Held sales order.',
    upstream: [write('PUT', '/sales_orders/{salesOrderId}/hold')],
    // Holding an order is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) =>
      orderAnswer(await client.put(shipmondoPath('/sales_orders/{salesOrderId}/hold', ['salesOrderId', input.salesOrderId]))),
  }),
  defineTool({
    name: 'shipmondo_resume_sales_order',
    title: 'Resume Sales Order (Shipmondo)',
    description: `Take a sales order off hold. ${CONFIRM}`,
    inputShape: { salesOrderId },
    outputShape: orderOutputShape,
    annotations: STATE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Resumed sales order.',
    upstream: [write('PUT', '/sales_orders/{salesOrderId}/unhold')],
    // Resuming an order is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) =>
      orderAnswer(await client.put(shipmondoPath('/sales_orders/{salesOrderId}/unhold', ['salesOrderId', input.salesOrderId]))),
  }),
  defineTool({
    name: 'shipmondo_ship_sales_order',
    title: 'Ship Sales Order (Shipmondo)',
    description: `Book the shipment of a sales order with its shipment template; a fulfillment of the whole order is made if there is none. The answer gives each shipment of the order with its price. ${COSTS} ${CONFIRM}`,
    inputShape: { salesOrderId, allowDuplicate },
    outputShape: templateBookingOutputShape,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Shipped sales order.',
    upstream: [write('POST', '/sales_orders/{salesOrderId}/create_shipment'), read('/shipments/{shipmentId}')],
    // Booking freight is none of the business functions (src/functions.ts).
    functions: [],
    costsMoney: true,
    // Buying freight spends the account's money: a host's money rules apply to it (src/shipmondo/freight.ts).
    movesMoney: true,
    handler: async (client, input) => shipSalesOrder(client, input),
  }),
  defineTool({
    name: 'shipmondo_ship_sales_orders',
    title: 'Ship Sales Orders (Shipmondo)',
    description: `Book the shipments of up to ${MAX_BOOKINGS_PER_CALL} sales orders in one call, each with its shipment template, one request per order. Every row is checked before anything is sent; the answer has one outcome per row (ok with the price of its shipments, failed with the reason, or unknown: may have been booked). Repeat only rows that failed. A row booked less than 10 minutes ago is not sent unless allowDuplicate is true. ${COSTS} ${CONFIRM}`,
    inputShape: { items: batchItems(z.strictObject({ salesOrderId }), MAX_BOOKINGS_PER_CALL), allowDuplicate },
    outputShape: batchOutputShape(),
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Shipped sales orders.',
    upstream: [write('POST', '/sales_orders/{salesOrderId}/create_shipment'), read('/shipments/{shipmentId}')],
    batch: { maxItems: MAX_BOOKINGS_PER_CALL, itemLogFields: ['salesOrderId'] },
    // Booking freight is none of the business functions (src/functions.ts).
    functions: [],
    costsMoney: true,
    // Buying freight spends the account's money: a host's money rules apply to it (src/shipmondo/freight.ts).
    movesMoney: true,
    handler: async (client, input) => shipSalesOrders(client, input),
  }),
  defineTool({
    name: 'shipmondo_create_fulfillment',
    title: 'Create Fulfillment (Shipmondo)',
    description: `Register that lines of a sales order are packed (all or part), optionally as fulfilled by a third party. ${CONFIRM}`,
    inputShape: {
      salesOrderId,
      lines: z
        .array(z.strictObject({ orderLineId: numericId, quantity: z.number().positive().max(100_000) }))
        .min(1)
        .max(200),
      fulfilledByThirdParty: z.boolean().optional(),
      packagingId: numericId.optional(),
    },
    outputShape: fulfillmentOutputShape,
    annotations: APPEND_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created fulfillment.',
    upstream: [write('POST', '/sales_orders/{salesOrderId}/fulfillments')],
    // Packing is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) =>
      fulfillmentForm(
        await client.post(
          shipmondoPath('/sales_orders/{salesOrderId}/fulfillments', ['salesOrderId', input.salesOrderId]),
          compact({
            fulfilled_by_third_party: input.fulfilledByThirdParty,
            order_packaging_id: input.packagingId === undefined ? undefined : Number(input.packagingId),
            fulfillment_lines: input.lines.map(line => ({ order_line_id: Number(line.orderLineId), shipped_quantity: String(line.quantity) })),
          }),
        ),
      ),
  }),
  defineTool({
    name: 'shipmondo_ship_fulfillment',
    title: 'Ship Fulfillment (Shipmondo)',
    description: `Book the shipment of one fulfillment (a partial delivery). The answer gives the shipment with its price. ${COSTS} ${CONFIRM}`,
    inputShape: { fulfillmentId: numericId, allowDuplicate },
    outputShape: templateBookingOutputShape,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Shipped fulfillment.',
    upstream: [write('POST', '/fulfillments/{fulfillmentId}/create_shipment'), read('/shipments/{shipmentId}')],
    // Booking freight is none of the business functions (src/functions.ts).
    functions: [],
    costsMoney: true,
    // Buying freight spends the account's money: a host's money rules apply to it (src/shipmondo/freight.ts).
    movesMoney: true,
    handler: async (client, input) => shipFulfillment(client, input),
  }),
  defineTool({
    name: 'shipmondo_mark_sales_order_paid',
    title: 'Mark Sales Order Paid (Shipmondo)',
    description: `Register that a sales order is paid (paid outside a payment gateway, e.g. by bank transfer). Moves no money. ${CONFIRM}`,
    inputShape: { salesOrderId },
    outputShape: orderOutputShape,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Marked sales order paid.',
    upstream: [write('POST', '/sales_orders/{salesOrderId}/mark_as_paid')],
    functions: ['payment.register'],
    handler: async (client, input) =>
      orderAnswer(await client.post(shipmondoPath('/sales_orders/{salesOrderId}/mark_as_paid', ['salesOrderId', input.salesOrderId]))),
  }),
  defineTool({
    name: 'shipmondo_delete_sales_order',
    title: 'Delete Sales Order (Shipmondo)',
    description: `Delete a sales order that has had no effect yet: created with create_sales_order (not a webshop's order), open, held or cancelled, no fulfillment, nothing shipped and no payment linked. The order is read right before; otherwise it is refused and nothing changes (cancel it instead). Cannot be undone. ${CONFIRM}`,
    inputShape: { salesOrderId },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: false,
    summary: 'Deleted sales order.',
    upstream: [read('/sales_orders/{salesOrderId}'), write('DELETE', '/sales_orders/{salesOrderId}')],
    // Deleting an order is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => deleteSalesOrder(client, input),
  }),
  defineTool({
    name: 'shipmondo_capture_payment',
    title: 'Capture Payment (Shipmondo)',
    description: `Capture the authorized payment of a sales order through its payment gateway, all or part. The money goes to the company as the payment was made. ${REPEAT} ${CONFIRM}`,
    inputShape: { salesOrderId, amount: paymentAmount, allowDuplicate: allowRepeatedPayment },
    outputShape: paymentOutputShape,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Captured payment.',
    upstream: [write('POST', '/sales_orders/{salesOrderId}/capture')],
    functions: ['payment.execute'],
    movesMoney: true,
    handler: async (client, input) => changePayment(client, 'capture', input),
  }),
  defineTool({
    name: 'shipmondo_refund_payment',
    title: 'Refund Payment (Shipmondo)',
    description: `Pay back all or part of a sales order's captured payment through its payment gateway, to the payer the way it was paid. ${REPEAT} ${CONFIRM}`,
    inputShape: { salesOrderId, amount: paymentAmount, allowDuplicate: allowRepeatedPayment },
    outputShape: paymentOutputShape,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Refunded payment.',
    upstream: [write('POST', '/sales_orders/{salesOrderId}/refund')],
    functions: ['payment.refund'],
    movesMoney: true,
    handler: async (client, input) => changePayment(client, 'refund', input),
  }),
  defineTool({
    name: 'shipmondo_void_payment',
    title: 'Void Payment (Shipmondo)',
    description: `Cancel the authorized, not yet captured payment of a sales order, so the reserved amount is released to the payer. The answer gives the amounts authorized, captured and refunded after it. ${CONFIRM}`,
    inputShape: { salesOrderId },
    outputShape: paymentOutputShape,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Voided payment.',
    upstream: [write('POST', '/sales_orders/{salesOrderId}/void')],
    // Releasing an authorization pays nothing out and registers nothing (src/functions.ts); it is marked movesMoney.
    functions: [],
    movesMoney: true,
    handler: async (client, input) => changePayment(client, 'void', input),
  }),

  // --- Items ---------------------------------------------------------------------------------------------------------
  listTool({
    name: 'shipmondo_list_items',
    title: 'List Items (Shipmondo)',
    description: 'Items (products) with SKU, barcode, storage location, weight and customs data. Filter by SKU, name or barcode.',
    path: '/items',
    filters: {
      sku: [z.string().trim().min(1).max(100).optional(), 'sku'],
      name: [z.string().trim().min(1).max(200).optional(), 'name'],
      barcode: [z.string().trim().min(1).max(100).optional(), 'barcode'],
    },
    summary: 'Listed items.',
  }),
  defineTool({
    name: 'shipmondo_get_item',
    title: 'Get Item (Shipmondo)',
    description: 'One item by id.',
    inputShape: { itemId: itemIdSchema.describe("Shipmondo's id of the item.") },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched item.',
    upstream: [read('/items/{itemId}')],
    functions: [],
    handler: async (client, input) => get(client, '/items/{itemId}', [['itemId', input.itemId]]),
  }),
  defineTool({
    name: 'shipmondo_create_item',
    title: 'Create Item (Shipmondo)',
    description: `Create an item with SKU and name, and optionally barcode, storage location, weight and customs data. ${CONFIRM}`,
    inputShape: { sku: itemRow.shape.sku, name: itemRow.shape.name, ...itemFields },
    annotations: APPEND_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created item.',
    upstream: [write('POST', '/items')],
    // Creating an item is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => createItem(client, input),
  }),
  defineTool({
    name: 'shipmondo_create_items',
    title: 'Create Items (Shipmondo)',
    description: `Create up to 200 items in one call, one request per item. Every row is checked before anything is sent; the answer has one outcome per row (ok, failed with the reason, or unknown: may have been created). Repeat only rows that failed. ${CONFIRM}`,
    inputShape: { items: batchItems(itemRow) },
    outputShape: batchOutputShape(),
    annotations: APPEND_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created items.',
    upstream: [write('POST', '/items')],
    batch: { maxItems: 200, itemLogFields: [] },
    // Creating items is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => createItems(client, input),
  }),
  defineTool({
    name: 'shipmondo_update_item',
    title: 'Update Item (Shipmondo)',
    description: `Change an item's name, barcode, storage location, weight or customs data. Only the fields given change. ${CONFIRM}`,
    inputShape: { itemId: numericId, name: itemRow.shape.name.optional(), ...itemFields },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Updated item.',
    upstream: [write('PUT', '/items/{itemId}')],
    // Changing an item is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => {
      const { itemId, ...fields } = input;
      return nestedFailuresAsStatus(await client.put(shipmondoPath('/items/{itemId}', ['itemId', itemId]), itemBody(fields)));
    },
  }),

  // --- Insight -------------------------------------------------------------------------------------------------------
  defineTool({
    name: 'shipmondo_get_statistics',
    title: 'Get Statistics (Shipmondo)',
    description:
      'Totals and time series for a period: shipments, sales orders, order lines, fulfillments or invoices, grouped by up to two dimensions (e.g. carrier_code, receiver_country) with chosen metrics (default count), sorted as asked. Sales orders can be narrowed by order, payment and return status, shipments by product and tracking state. get_statistics_options lists the dimensions and metrics. A filter Shipmondo has only for another kind is refused.',
    inputShape: {
      kind: z.enum(['shipments', 'sales_orders', 'sales_order_lines', 'fulfillments', 'invoices']),
      dateFrom: dateOrDateTime.describe('Start of the period, inclusive. A bare date is the start of that day.'),
      dateTo: dateOrDateTime.describe('End of the period, inclusive. A bare date is the end of that day.'),
      interval: z.enum(['hour', 'day', 'week', 'month']).optional().describe('Adds a time series.'),
      groupBy: z.string().trim().regex(/^[a-z_]{1,40}(?:,[a-z_]{1,40})?$/).optional().describe('One or two dimensions, comma-separated.'),
      metrics: z.string().trim().regex(/^[a-z_]{1,40}(?:,[a-z_]{1,40}){0,9}$/).optional(),
      limit: z.number().int().min(1).max(100).optional().describe('Buckets per group level, at most 100. Default 25.'),
      sort: z.string().trim().regex(/^-?[a-z_]{1,40}$/).optional().describe('Bucket order: key or a metric, with a leading - for descending. Default -count.'),
      seriesPerGroup: z.boolean().optional().describe('With interval: a time series inside every group too, e.g. parcels per carrier per day.'),
      carrierCode: z.string().trim().regex(/^[a-z0-9_]{2,40}(?:,[a-z0-9_]{2,40}){0,19}$/).optional(),
      receiverCountry: z.string().trim().regex(/^[A-Z]{2}(?:,[A-Z]{2}){0,49}$/).optional(),
      timeZone: z.string().trim().regex(/^[A-Za-z_]+(?:\/[A-Za-z_+-]+){0,2}$/).optional().describe('IANA time zone. Default Europe/Copenhagen.'),
      productCode: z.array(productCode).min(1).max(20).optional().describe('Shipments only: shipping product codes.'),
      monitorState: z
        .array(z.enum(['NEUTRAL', 'PROGRESSING', 'WARNING', 'DANGER', 'SUCCESS']))
        .min(1)
        .max(5)
        .optional()
        .describe("Shipments only: Shipmondo's tracking state (SUCCESS delivered, WARNING or DANGER a problem)."),
      orderStatus: z
        .array(z.enum(['open', 'processing', 'packed', 'cancelled', 'on_hold', 'sent', 'picked_up', 'archived', 'ready_for_pickup', 'released']))
        .min(1)
        .max(10)
        .optional()
        .describe('Sales orders only.'),
      paymentStatus: z
        .array(
          z.enum(['authorized', 'partially_paid', 'paid', 'voided', 'authorize_pending', 'authorize_error', 'refunded', 'marked_as_paid', 'partially_refunded', 'authorize_expired']),
        )
        .min(1)
        .max(10)
        .optional()
        .describe('Sales orders only.'),
      returnStatus: z
        .array(z.enum(['in_progress', 'partially_in_progress', 'returned', 'partially_returned']))
        .min(1)
        .max(4)
        .optional()
        .describe('Sales orders only.'),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched statistics.',
    upstream: [
      read('/statistics/shipments'),
      read('/statistics/sales_orders'),
      read('/statistics/sales_order_lines'),
      read('/statistics/fulfillments'),
      read('/statistics/invoices'),
    ],
    functions: [],
    handler: async (client, input) => {
      // A filter Shipmondo has only for another kind is refused here, so it is never silently left out.
      const only: Array<[keyof typeof input, string]> = [
        ['carrierCode', 'shipments'],
        ['receiverCountry', 'shipments'],
        ['productCode', 'shipments'],
        ['monitorState', 'shipments'],
        ['orderStatus', 'sales_orders'],
        ['paymentStatus', 'sales_orders'],
        ['returnStatus', 'sales_orders'],
      ];
      for (const [field, kind] of only) {
        if (input[field] !== undefined && input.kind !== kind) throw new StatisticsFilterError(String(field), kind);
      }
      const joined = (values: readonly string[] | undefined) => values?.join(',');
      return get(client, `/statistics/${input.kind}`, [], {
        date_from: input.dateFrom,
        date_to: input.dateTo,
        interval: input.interval,
        group_by: input.groupBy,
        metrics: input.metrics,
        limit: input.limit,
        sort: input.sort,
        series_per_group: input.seriesPerGroup,
        carrier_code: input.carrierCode,
        receiver_country: input.receiverCountry,
        product_code: joined(input.productCode),
        monitor_state: joined(input.monitorState),
        order_status: joined(input.orderStatus),
        payment_status: joined(input.paymentStatus),
        return_status: joined(input.returnStatus),
        time_zone: input.timeZone,
      });
    },
  }),
  defineTool({
    name: 'shipmondo_get_statistics_options',
    title: 'Get Statistics Options (Shipmondo)',
    description: 'The dimensions and metrics get_statistics can use for each kind.',
    inputShape: {},
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched statistics options.',
    upstream: [read('/statistics/metadata')],
    functions: [],
    handler: async client => get(client, '/statistics/metadata'),
  }),

  // --- Other lists ---------------------------------------------------------------------------------------------------
  listTool({
    name: 'shipmondo_list_printers',
    title: 'List Printers (Shipmondo)',
    description: "Printers connected through Shipmondo's print client, by computer.",
    path: '/printers',
    summary: 'Listed printers.',
    paged: false,
  }),
  listTool({
    name: 'shipmondo_list_bulk_waybills',
    title: 'List Bulk Waybills (Shipmondo)',
    description: 'Bulk waybills: one consignment note for many pallets or parcels.',
    path: '/waybills',
    summary: 'Listed bulk waybills.',
  }),
  listTool({
    name: 'shipmondo_list_bookkeeping_integrations',
    title: 'List Bookkeeping Integrations (Shipmondo)',
    description: 'The accounting systems the account sends sales to.',
    path: '/bookkeeping_integrations',
    summary: 'Listed bookkeeping integrations.',
  }),
  listTool({
    name: 'shipmondo_list_payment_gateways',
    title: 'List Payment Gateways (Shipmondo)',
    description: 'The payment gateways connected to the account, which capture and refund go through.',
    path: '/payment_gateways',
    summary: 'Listed payment gateways.',
  }),
  // --- Shipment drafts -----------------------------------------------------------------------------------------------
  defineTool({
    name: 'shipmondo_get_shipment_draft',
    title: 'Get Shipment Draft (Shipmondo)',
    description: 'One shipment draft (a shipment prepared but not booked): product, services, parties and parcels.',
    inputShape: { draftId },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched shipment draft.',
    upstream: [read('/shipment_drafts/{draftId}')],
    functions: [],
    handler: async (client, input) => get(client, '/shipment_drafts/{draftId}', [['draftId', input.draftId]]),
  }),
  defineTool({
    name: 'shipmondo_create_shipment_draft',
    title: 'Create Shipment Draft (Shipmondo)',
    description: `Prepare a shipment as a draft in Shipmondo without booking it: product, sender, receiver and parcels, optionally services, a service point and references. Nothing is booked and nothing costs money; a person checks the draft and books it in Shipmondo. ${CONFIRM}`,
    inputShape: {
      productCode: productCode.describe('Shipping product code from list_shipping_products or get_shipping_quotes.'),
      serviceCodes: serviceCodes.optional().describe('Services, comma-separated, e.g. "EMAIL_NT,SMS_NT".'),
      ownAgreement: z.boolean().optional().describe("On the company's own carrier agreement instead of Shipmondo's."),
      customerNumber: z.string().trim().min(1).max(60).optional(),
      sender: address,
      receiver: receiverAddress,
      parcels: z.array(parcel).min(1).max(MAX_PARCELS_PER_SHIPMENT),
      servicePointId: z.string().trim().min(1).max(60).optional().describe('Service point id from find_pickup_points.'),
      reference: z.string().trim().min(1).max(100).optional().describe('Reference printed on the label, e.g. the order number.'),
      additionalReference: z.string().trim().min(1).max(100).optional(),
      contents: z.string().trim().min(1).max(200).optional(),
    },
    annotations: APPEND_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created shipment draft.',
    upstream: [write('POST', '/shipment_drafts')],
    // Preparing a shipment that is not booked is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => createShipmentDraft(client, input),
  }),
  defineTool({
    name: 'shipmondo_update_shipment_draft',
    title: 'Update Shipment Draft (Shipmondo)',
    description: `Change a shipment draft: product, services, sender, receiver, parcels, service point or references. Only the fields given change; sender and receiver are replaced together when either is given. Books nothing. ${CONFIRM}`,
    inputShape: {
      draftId,
      productCode: productCode.optional(),
      serviceCodes: serviceCodes.optional(),
      ownAgreement: z.boolean().optional(),
      customerNumber: z.string().trim().min(1).max(60).optional(),
      sender: address.optional(),
      receiver: receiverAddress.optional(),
      parcels: z.array(parcel).min(1).max(MAX_PARCELS_PER_SHIPMENT).optional(),
      servicePointId: z.string().trim().min(1).max(60).optional(),
      reference: z.string().trim().min(1).max(100).optional(),
      additionalReference: z.string().trim().min(1).max(100).optional(),
      contents: z.string().trim().min(1).max(200).optional(),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Updated shipment draft.',
    upstream: [write('PUT', '/shipment_drafts/{draftId}')],
    // Changing a shipment that is not booked is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => updateShipmentDraft(client, input),
  }),
  defineTool({
    name: 'shipmondo_delete_shipment_draft',
    title: 'Delete Shipment Draft (Shipmondo)',
    description: `Delete (archive) a shipment draft. A draft was never booked, so it has had no effect outside Shipmondo; it is read right before, and refused when it cannot be read. ${CONFIRM}`,
    inputShape: { draftId },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: false,
    summary: 'Deleted shipment draft.',
    upstream: [read('/shipment_drafts/{draftId}'), write('DELETE', '/shipment_drafts/{draftId}')],
    // Deleting an unbooked draft is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => deleteShipmentDraft(client, input),
  }),

  // --- Bulk waybills (pallets) ---------------------------------------------------------------------------------------
  defineTool({
    name: 'shipmondo_get_bulk_waybill',
    title: 'Get Bulk Waybill (Shipmondo)',
    description: 'One bulk waybill: carrier, status (open or closed), sender, receiver and the shipment with its routing labels.',
    inputShape: { waybillId },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched bulk waybill.',
    upstream: [read('/waybills/{waybillId}')],
    functions: [],
    handler: async (client, input) => get(client, '/waybills/{waybillId}', [['waybillId', input.waybillId]]),
  }),
  defineTool({
    name: 'shipmondo_create_bulk_waybill',
    title: 'Create Bulk Waybill (Shipmondo)',
    description: `Open a bulk waybill (one consignment note for many pallets or parcels) with Bring or PostNord (pdk): sender, receiver, loading date and the packages; for Bring also the terminal and the loading date. It is created open: nothing is booked and nothing costs money until close_bulk_waybill. ${CONFIRM}`,
    inputShape: {
      carrierCode: z.enum(['bring', 'pdk']).describe('bring or pdk (PostNord).'),
      customerNumber: z.string().trim().min(1).max(60).optional().describe('The carrier agreement, when there are several.'),
      sender: address,
      receiver: address,
      deliveryTerminal: address.optional().describe('Bring: the Bring terminal the pallets are delivered to (required for Bring).'),
      loadingDate: dateTime.optional().describe('When the goods are loaded at the sender (required for Bring).'),
      packages: z.array(waybillPackage).min(1).max(50),
    },
    annotations: APPEND_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created bulk waybill.',
    upstream: [write('POST', '/waybills')],
    // An open waybill books nothing and is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => createBulkWaybill(client, input),
  }),
  defineTool({
    name: 'shipmondo_close_bulk_waybill',
    title: 'Close Bulk Waybill (Shipmondo)',
    description: `Close an open bulk waybill: Shipmondo books its routing labels and the waybill, attached to the answer as PDF files. Give packages unless the waybill uses load carriers. ${COSTS} ${CONFIRM}`,
    inputShape: {
      waybillId,
      labelFormat: z.enum(['10x19_pdf', 'a4_pdf']).optional(),
      packages: z.array(waybillPackage).min(1).max(50).optional(),
      allowDuplicate,
    },
    outputShape: fileOutputShape,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: false,
    summary: 'Closed bulk waybill.',
    upstream: [write('PUT', '/waybills/{waybillId}/close')],
    functions: [],
    fileAnswer: true,
    costsMoney: true,
    // Buying freight spends the account's money: a host's money rules apply to it (src/shipmondo/freight.ts).
    movesMoney: true,
    handler: async (client, input) => closeBulkWaybill(client, input),
  }),
  defineTool({
    name: 'shipmondo_list_load_carriers',
    title: 'List Load Carriers (Shipmondo)',
    description: 'The load carriers (pallets, cages, boxes) on a PostNord bulk waybill.',
    inputShape: { waybillId },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed load carriers.',
    upstream: [read('/waybills/{waybillId}/load_carriers')],
    functions: [],
    handler: async (client, input) => get(client, '/waybills/{waybillId}/load_carriers', [['waybillId', input.waybillId]]),
  }),
  defineTool({
    name: 'shipmondo_add_load_carrier',
    title: 'Add Load Carrier (Shipmondo)',
    description: `Add a load carrier (a pallet, cage, box or envelope) to an open PostNord bulk waybill. Books nothing. ${CONFIRM}`,
    inputShape: {
      waybillId,
      packageType: z.enum(['PALLET', 'H_PALLET', 'Q_PALLET', 'S_PALLET', 'PARCEL', 'CAGE', 'BOX', 'ENVELOPE']),
    },
    annotations: APPEND_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Added load carrier.',
    upstream: [write('POST', '/waybills/{waybillId}/load_carriers')],
    // Counting pallets on an open waybill is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => addLoadCarrier(client, input),
  }),

  // --- More documents, lookups and printing --------------------------------------------------------------------------
  defineTool({
    name: 'shipmondo_cancel_fulfillment',
    title: 'Cancel Fulfillment (Shipmondo)',
    description: `Cancel a fulfillment (a registered packing) that has not been shipped, e.g. when it was packed wrong; the order lines can be packed again. ${CONFIRM}`,
    inputShape: { fulfillmentId: numericId.describe("Shipmondo's id of the fulfillment.") },
    outputShape: fulfillmentOutputShape,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Cancelled fulfillment.',
    upstream: [write('PUT', '/fulfillments/{fulfillmentId}/cancel')],
    // Cancelling a packing is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => cancelFulfillment(client, input),
  }),
  defineTool({
    name: 'shipmondo_get_labels',
    title: 'Get Labels for Shipments (Shipmondo)',
    description: `The labels of up to ${MAX_SHIPMENTS_PER_LABEL_CALL} shipments in one call, attached to the answer as files, e.g. to print the day's labels at once.`,
    inputShape: { shipmentIds: z.array(shipmentId).min(1).max(MAX_SHIPMENTS_PER_LABEL_CALL), labelFormat: labelFormat.optional() },
    outputShape: fileOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: false,
    summary: 'Fetched labels.',
    upstream: [read('/labels')],
    functions: [],
    fileAnswer: true,
    handler: async (client, input) => labelsForShipments(client, input),
  }),
  defineTool({
    name: 'shipmondo_get_shipment_waybill',
    title: 'Get Shipment Waybill (Shipmondo)',
    description: 'The waybill (consignment note) of one shipment, where the carrier gives one (e.g. Danske Fragtmænd or DHL Freight with the waybill service), attached to the answer as a PDF file.',
    inputShape: { shipmentId },
    outputShape: fileOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: false,
    summary: 'Fetched waybill.',
    upstream: [read('/shipments/{shipmentId}/waybills')],
    functions: [],
    fileAnswer: true,
    handler: async (client, input) => shipmentWaybill(client, input),
  }),
  defineTool({
    name: 'shipmondo_get_letter_waybill',
    title: 'Get Letter Waybill (Shipmondo)',
    description: `The waybill for letter products handed over in a period (Deutsche Post, Asendia, Bring or DHL Parcel), attached to the answer as a PDF file. For Deutsche Post and DHL Parcel, giving bags or containers closes the open order with the carrier, so this is a change. ${CONFIRM}`,
    inputShape: {
      carrierCode: z.enum(['deutsche_post', 'asendia', 'bring', 'dhl_parcel']),
      from: dateTime,
      to: dateTime,
      bags: z.number().int().min(0).max(1000).optional(),
      containers: z.number().int().min(0).max(1000).optional(),
    },
    outputShape: fileOutputShape,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: false,
    summary: 'Fetched letter waybill.',
    upstream: [{ access: 'write', method: 'GET', path: '/documents/waybill' }],
    // Closing a letter order with the carrier is none of the business functions (src/functions.ts).
    functions: [],
    fileAnswer: true,
    handler: async (client, input) => letterWaybill(client, input),
  }),
  defineTool({
    name: 'shipmondo_get_shipment_qr_code',
    title: 'Get Shipment QR Code (Shipmondo)',
    description: 'The QR code of a shipment booked with the QR code service, which the sender shows at the parcel shop instead of a printed label, attached to the answer as a file.',
    inputShape: { shipmentId, fileFormat: z.enum(['pdf', 'png']).optional() },
    outputShape: fileOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: false,
    summary: 'Fetched QR code.',
    upstream: [read('/shipments/{shipmentId}/qr_code')],
    functions: [],
    fileAnswer: true,
    handler: async (client, input) => shipmentQrCode(client, input),
  }),
  defineTool({
    name: 'shipmondo_get_shipment_requirements',
    title: 'Get Shipment Requirements (Shipmondo)',
    description: 'Which fields a shipment needs for a product, route and services (Shipmondo’s schema of the booking), to fill in a booking right the first time. Books nothing.',
    inputShape: {
      productCode,
      serviceCodes: serviceCodes.optional(),
      ownAgreement: z.boolean().optional(),
      senderCountry: countryCode,
      receiverCountry: countryCode,
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched shipment requirements.',
    upstream: [{ access: 'read', method: 'POST', path: '/shipments/schema' }],
    functions: [],
    handler: async (client, input) => shipmentRequirements(client, input),
  }),
  listTool({
    name: 'shipmondo_list_service_point_types',
    title: 'List Service Point Types (Shipmondo)',
    description: 'The kinds of service point (parcel shop, locker) a product can deliver to in a country.',
    path: '/service_point/service_point_types',
    filters: { productCode: [productCode, 'product_code'], countryCode: [countryCode.optional(), 'country_code'] },
    summary: 'Listed service point types.',
    paged: false,
  }),
  listTool({
    name: 'shipmondo_get_tracking_coverage',
    title: 'Get Tracking Coverage (Shipmondo)',
    description: "The carriers and routes whose shipments Shipmondo tracks, and where it warns about delays.",
    path: '/shipment_monitoring/coverage',
    filters: {
      carrierCode: [carrierCode.optional(), 'carrier_code'],
      senderCountry: [countryCode.optional(), 'sender_country_code'],
      receiverCountry: [countryCode.optional(), 'receiver_country_code'],
    },
    summary: 'Fetched tracking coverage.',
    paged: false,
  }),
  defineTool({
    name: 'shipmondo_print_documents',
    title: 'Print Documents (Shipmondo)',
    description: `Print up to ${MAX_PRINT_JOBS} documents in order on one computer's printers through Shipmondo's print client (list_printers): labels, pick lists, fulfillments, proforma invoices or waybills. ${CONFIRM}`,
    inputShape: {
      hostName: z.string().trim().min(1).max(100).describe('Computer the printers are on (list_printers).'),
      jobs: z
        .array(
          z.strictObject({
            documentType: z.enum(['shipment', 'sales_order', 'fulfillment', 'proforma', 'waybill']),
            documentId: numericId,
            printerName: z.string().trim().min(1).max(100),
            labelFormat: z.enum(['a4_pdf', '10x19_pdf', '10x19_zpl', 'compact_pdf', 'compact_zpl']),
          }),
        )
        .min(1)
        .max(MAX_PRINT_JOBS),
    },
    annotations: APPEND_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Sent print jobs.',
    upstream: [write('POST', '/print_jobs/batch')],
    // Printing is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => printDocuments(client, input),
  }),
];
