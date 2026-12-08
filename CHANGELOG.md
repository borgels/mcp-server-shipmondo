# Changelog

## Unreleased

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
