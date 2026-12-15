# Changelog

## 0.3.0

- Payments: the sales order form gives `authorizedAmount`, `capturedAmount` and `refundedAmount` (decimal strings in
  the order's `currencyCode`). `capture_payment`, `refund_payment` and `void_payment` answer the order and a `payment`
  object with the amount asked for and the amounts after the change. The same capture or refund (same order, same
  amount; no amount is the remaining amount) is refused within 10 minutes unless `allowDuplicate: true`, held before
  it is sent like a freight booking and not counted with the bookings. `paymentRepeatKeys` gives a host its key.
- New tools: `update_service_point` (send a sales order to another parcel shop; recorded in the audit as
  `servicePointChanged`) and `update_order_lines` (change, remove with quantity 0, or add lines on an open sales order
  that has not been packed or shipped; the order is read right before and every check fails closed).
- `find_order` also finds an order by the delivery e-mail (`deliveryEmail`) or mobile number (`deliveryMobile`).
- `get_statistics` takes `sort`, `seriesPerGroup`, `productCode` and `monitorState` (shipments) and `orderStatus`,
  `paymentStatus` and `returnStatus` (sales orders), and refuses a filter Shipmondo has only for another kind
  (`carrierCode` and `receiverCountry` are shipments only). `limit` is at most 100, as in Shipmondo's API.
- `create_shipment` takes a `state` on the sender and receiver, where the carrier needs one.
- `list_sales_orders` takes `perPage` up to 25, Shipmondo's limit for sales orders.
- `cancel_shipment` no longer promises that Shipmondo refunds the freight: when it has not been refunded and does not
  come back by itself, it must be refunded in Shipmondo.
- The README's example answers only what the server can tell (no delivery status).
- `server.json` names no npm package, since the server is not published on npm, and points to the README's quick
  start (installing from the GitHub release) as its `websiteUrl`; CI and the release check the npm package's version
  only when there is one.
- A test checks that no tool marked `movesMoney` takes a field that chooses who gets the money (an account, bank,
  payee, cash on delivery or freight payer), and that their inputs refuse unknown fields.

## 0.2.0

- Shipment drafts: `get_shipment_draft`, `create_shipment_draft`, `update_shipment_draft` and `delete_shipment_draft`.
  A draft is a shipment prepared but not booked, so it costs nothing; a person checks it and books it in Shipmondo.
  The delete reads the draft right before and refuses one it cannot read.
- Bulk waybills for pallets: `get_bulk_waybill`, `create_bulk_waybill` (always created open, so nothing is booked
  yet; Bring needs the loading date and the terminal), `close_bulk_waybill` (books the routing labels and attaches the waybill and labels as PDF files; marked
  `costsMoney` and `movesMoney`, and under the freight guards: the same waybill is not closed twice within 10 minutes,
  and a close counts as one booking), `list_load_carriers` and `add_load_carrier`.
- `cancel_fulfillment`: cancel a packing that has not been shipped.
- More documents as files: `get_labels` (up to 25 shipments at once), `get_shipment_waybill`, `get_letter_waybill`
  (a change: for Deutsche Post and DHL Parcel, bags or containers close the open order with the carrier) and
  `get_shipment_qr_code` (Shipmondo's `qr_codes` list).
- Lookups: `get_shipment_requirements` (Shipmondo's schema of a booking for a product, route and services; a POST
  that books nothing, allowed to a read-only tool), `list_service_point_types` and `get_tracking_coverage`.
- `print_documents`: up to 50 documents in order on one computer's printers.
- `get_shipping_overview`: what was shipped in a period, counted by the server (shipments, returns, parcels, the sum of
  the prices per carrier and per receiver country, summed in hundredths), and says when it read only part.
- `list_unshipped_orders` takes `payment` (`paid`, or `paid_or_authorized`) to list only the paid orders still to ship.

- `create_shipment` (and the return label) books with Shipmondo's `parties` model instead of the deprecated
  `sender` and `receiver` objects; the receiver's instruction goes in `delivery_details`.
- New tools: `get_proforma_invoice` (the customs paper of a shipment), `get_pick_lists` and `get_packing_slips` (up
  to 25 sales orders), all as attached PDF files.
- `find_pickup_points` with `productCode` asks for the service points that product can deliver to
  (`/service_point/service_points`); without it, the carrier's (`/pickup_points`).
- `create_sales_order` lines take `variantCode`, `barcode`, `bin`, `discountExcludingVat`, `countryOfOrigin`,
  `commodityCode` and the line type `duty`.
- New tools: `list_unshipped_orders` (the orders still to ship; the server pages through sales orders 25 at a time
  and filters on status and shipped percent itself), `find_order` (by order number, customer e-mail or package
  number: the order, its shipments with tracking links and its returns in one answer) and `create_return_label`
  (a return label booked like `create_shipment` and e-mailed to the customer's own e-mail on the original shipment;
  `costsMoney` and `movesMoney`, under the same freight guards).
- `get_shipment_labels` and `get_end_of_day_list` answer files: `structuredContent` names them, and each file is an
  embedded resource (`files` on a gateway result, after the text in `content` on the MCP server) instead of base64
  in the text.
- `list_shipments` and the other shipment summaries clean and cut the receiver's name, city and reference like the
  other text from outside Shipmondo.
- `delete_sales_order` also refuses an order from a webshop (only one made with `create_sales_order` can be deleted),
  an order that is not open, held or cancelled, and an order whose answer lacks `shipped_percent`.
- Text from webshop customers: `list_sales_orders`, `get_sales_order`, `get_shipment` and the tools that change a
  sales order answer in fixed forms. Notes, names, addresses, delivery instructions, item names and return comments
  are cleaned, cut to a length per field and grouped under `externalText`; no other field of the answer is passed
  on. Answers are kept under about 60,000 characters (`truncated: true`). A new delivery address is a tool of its own,
  `update_delivery_address` (its audit record says `deliveryAddressChanged`); `update_sales_order` no longer takes
  `shipTo`.
- Buying freight: `create_shipment`, `ship_sales_order`, `ship_sales_orders` and `ship_fulfillment` are marked
  `costsMoney` and `movesMoney` in the catalog, give the price in their answer (`create_shipment` asks `POST /quotes`
  first), refuse the same booking within 10 minutes unless `allowDuplicate: true` (held before it is sent, so two
  equal calls at once cannot both book), and an account books at most 25 shipments of at most 10 parcels per 10
  minutes. These guards are kept per process; `shipmondoFreightGuards` and `freightBookingKeys` let a host hold them
  across processes. `ship_sales_orders` takes 25 rows, not 100. `create_shipment` no longer takes `labelFormat`
  (fetch the label with `get_shipment_labels`). `cancel_shipment` answers in a fixed form that says whether the
  freight was refunded. `get_shipping_quotes` gives the exact price of one product with `productCode`.
- A 422 from Shipmondo names the refused fields and Shipmondo's reason for each, in a fixed form (at most 10, one
  short line each, redacted); nothing else is read from the body, and the audit keeps only the HTTP status.
- Installation from the tarball on the GitHub release; the README no longer points at npm, where the package is
  not published. `release.yml` attaches the tarball to the release and runs the npm and MCP Registry steps only when
  the repository variable `NPM_PUBLISH` is `true`, so a release no longer fails on npm.

## 0.1.0

- First version for the Shipmondo API v3 (HTTP Basic with the API user and key; production by default, sandbox
  through `SHIPMONDO_BASE_URL` or `SANDBOX_BASE_URL`).
- 52 tools: account and balance, shipments (find, labels, end-of-day list, book, cancel, print), carriers,
  products, quotes and pickup points, pickup requests, return portals and returns, sales orders (create, update,
  hold, resume, ship, ship many, fulfillments, mark paid, delete when it has had no effect), payment capture,
  refund and void through the order's payment gateway, items, statistics, printers and integrations.
- `list_shipments`, `get_balance` and `check_connection` answer in a fixed form; list tools give the page from
  Shipmondo's pagination headers.
- The catalog marks `capture_payment`, `refund_payment` and `void_payment` with `movesMoney`.

Built from the shared server template, version 0.8.1.
