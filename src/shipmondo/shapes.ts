import { z } from 'zod/v4';

/**
 * Input pieces shared by the tools. Inputs are camelCase; the handlers map them to Shipmondo's snake_case fields
 * (src/shipmondo/api.ts). Strict objects only: an unknown field is refused, never passed on.
 */

/** A Shipmondo id: Shipmondo's ids are positive integers, given here as digits. */
export const numericId = z.string().trim().regex(/^[1-9][0-9]{0,17}$/, 'an id is digits only');

/** An id of one item. Kept as a free id (up to 200 characters); Shipmondo answers 404 for one that is not its own. */
export const itemIdSchema = z.string().trim().min(1).max(200);

export const page = z.number().int().min(1).max(100_000).optional().describe('Page number, from 1. Default 1.');
export const perPage = z.number().int().min(1).max(50).optional().describe('Rows per page, 1 to 50. Default 20.');

/** A date (YYYY-MM-DD) or a date and time in ISO 8601 with an offset. */
export const dateOrDateTime = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/, 'a date (YYYY-MM-DD) or an ISO 8601 date and time');

/** A date and time in ISO 8601 with an offset, for a pickup window. */
export const dateTime = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:?\d{2})$/, 'an ISO 8601 date and time with an offset');

export const countryCode = z.string().trim().regex(/^[A-Z]{2}$/, 'a two-letter ISO 3166-1 country code in capitals');

/** A carrier code as Shipmondo writes it (post_nord, gls, dao, ...). */
export const carrierCode = z.string().trim().regex(/^[a-z0-9_]{2,40}$/, "a carrier code as Shipmondo writes it, e.g. 'gls'");

/** A product code as Shipmondo writes it (GLSDK_SD, PDK_MH, ...). */
export const productCode = z.string().trim().regex(/^[A-Za-z0-9_-]{1,60}$/, "a shipping product code, e.g. 'GLSDK_SD'");

/** Service codes, comma-separated (EMAIL_NT,SMS_NT). */
export const serviceCodes = z
  .string()
  .trim()
  .regex(/^(?:[A-Za-z0-9_-]{1,60}(?:,[A-Za-z0-9_-]{1,60}){0,29})?$/, 'service codes separated by commas, e.g. "EMAIL_NT,SMS_NT"');

/** An amount as a decimal string with at most two decimals ("149.00"). */
export const decimalAmount = z.string().trim().regex(/^\d{1,10}(?:\.\d{1,2})?$/, 'a decimal string, e.g. "149.00"');

export const currency = z.string().trim().regex(/^[A-Z]{3}$/, 'an ISO 4217 currency code in capitals');

const text = (max: number) => z.string().trim().min(1).max(max);

/** A sender or receiver address. */
export const address = z.strictObject({
  name: text(100).describe('Company name, or the name of a private person.'),
  attention: text(100).optional().describe('Contact person at a company.'),
  address1: text(100).describe('Street and number.'),
  address2: text(100).optional().describe('Second address line: floor, building.'),
  zipcode: text(20).describe('Postal code.'),
  city: text(60),
  countryCode,
  email: z.string().trim().email().max(200).optional(),
  mobile: text(30).optional(),
  telephone: text(30).optional(),
});
export type AddressInput = z.infer<typeof address>;

/** A receiver address, with the delivery instruction some products take. */
export const receiverAddress = address.extend({
  instruction: text(200).optional().describe('Delivery instruction to the carrier, where the product supports it.'),
});

/** The state or province of a party in a booking, which some carriers need for countries such as the US and Canada. */
const state = text(60).optional().describe('State or province, where the carrier needs it (e.g. for the US or Canada).');

/** A sender address in a booking (POST /shipments, the parties model). */
export const bookingAddress = address.extend({ state });

/** A receiver address in a booking, with the delivery instruction some products take. */
export const bookingReceiverAddress = receiverAddress.extend({ state });

/** An address for a price quote: only where from and where to. */
export const quoteAddress = z.strictObject({
  address1: text(100),
  address2: text(100).optional(),
  zipcode: text(20),
  city: text(60),
  countryCode,
});

export const parcel = z.strictObject({
  quantity: z.number().int().min(1).max(99).optional().describe('Number of parcels like this one. Default 1.'),
  weightGrams: z.number().int().min(1).max(10_000_000).describe('Weight of one parcel in grams.'),
  lengthCm: z.number().int().min(1).max(10_000).optional(),
  widthCm: z.number().int().min(1).max(10_000).optional(),
  heightCm: z.number().int().min(1).max(10_000).optional(),
  content: text(100).optional().describe('What the parcel holds.'),
  packageType: z.string().trim().regex(/^[A-Za-z0-9_-]{1,40}$/).optional().describe('Package type code (list_package_types), e.g. for pallets.'),
});
export type ParcelInput = z.infer<typeof parcel>;

export const tags = z.array(text(60)).max(30);

export const labelFormat = z
  .enum(['a4_pdf', '10x19_pdf', '10x19_png', '10x19_zpl', 'compact_png', 'compact_pdf', 'compact_zpl'])
  .describe('Label format: a4_pdf, 10x19_pdf (10 x 19 cm), 10x19_png, 10x19_zpl (label printers), or compact_*.');

/** Shipmondo's address object for a sender or receiver. */
export function toShipmondoAddress(value: AddressInput & { instruction?: string }): Record<string, unknown> {
  return compact({
    name: value.name,
    attention: value.attention,
    address1: value.address1,
    address2: value.address2,
    zipcode: value.zipcode,
    city: value.city,
    country_code: value.countryCode,
    email: value.email,
    mobile: value.mobile,
    telephone: value.telephone,
    instruction: value.instruction,
  });
}

/** A party of a shipment in Shipmondo's parties model: the address with postal_code and one phone number. */
export function toShipmondoParty(type: 'sender' | 'receiver', value: AddressInput & { state?: string }): Record<string, unknown> {
  return compact({
    type,
    name: value.name,
    attention: value.attention,
    address1: value.address1,
    address2: value.address2,
    postal_code: value.zipcode,
    city: value.city,
    state: value.state,
    country_code: value.countryCode,
    email: value.email,
    phone: value.mobile ?? value.telephone,
  });
}

export function toShipmondoParcel(value: ParcelInput): Record<string, unknown> {
  return compact({
    quantity: value.quantity ?? 1,
    weight: value.weightGrams,
    length: value.lengthCm,
    width: value.widthCm,
    height: value.heightCm,
    content: value.content,
    package_type: value.packageType,
  });
}

/** The object without undefined values: an absent input field is not sent. */
export function compact<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;
}
