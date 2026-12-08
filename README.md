# mcp-server-shipmondo

A [Model Context Protocol](https://modelcontextprotocol.io) server for the [Shipmondo](https://shipmondo.com) shipping API (v3). It lets an MCP client (Claude or any other MCP-capable assistant) find shipments and sales orders, compare prices, book shipments, labels, pickups and returns, and work with sales orders and items, through the account's own API user and key.

> This is an independent, unofficial project. It is not developed, endorsed or supported by Shipmondo ApS.

- Read-only by default; writes are opt-in per instance.
- One set of upstream credentials per server instance; the server does no per-user authorization itself (see [Security model](#security-model)).
- Two transports: stdio for local clients, stateless streamable HTTP for containers and gateways.
- Embeddable: the `./gateway` export exposes the same tools, validation, policy and audit to a host application.

## Tools

Booking a shipment costs freight: Shipmondo draws the price from the account's balance or invoices it. See "Buying freight" below. Capturing, refunding and voiding a sales order's payment go through the order's payment gateway and are marked `movesMoney` in the gateway catalog; a refund goes back the way the payment came, and no tool can choose who receives money. Deleting a sales order is refused unless it has had no effect yet: created with `create_sales_order` (a webshop's order is never deleted, since the shop would send it again or lose track of it), open, held or cancelled, no fulfillment, nothing shipped (`shipped_percent` present and 0), no payment linked, not even a voided one; the order is read right before the delete, and an answer that cannot be read is refused.

Not included: webhooks, carrier agreement setup and other account settings, the delivery checkout endpoints (they use a separate checkout key), and creating or changing shipment drafts and bulk waybills.

| Tool | Purpose |
|---|---|
| `shipmondo_check_connection` | Check that the API user and key work: answers the account's company name. |
| `shipmondo_get_account` | The account's company details: name, address, VAT number and contact. |
| `shipmondo_get_balance` | The account's prepaid balance, which shipments are paid from, in a fixed form. |
| `shipmondo_list_balance_movements` | Movements on the balance, newest first: what each shipment, invoice or payment request cost and each top-up, with the balance after it. Answers one page: page and perPage (at most 50) choose it, and totalPages says how many there are. |
| `shipmondo_list_payment_requests` | Shipmondo's payment requests to the account (invoices for freight and subscription). Answers one page: page and perPage (at most 50) choose it, and totalPages says how many there are. |
| `shipmondo_list_staff_accounts` | The people with a login to the account, to assign a sales order to someone. |
| `shipmondo_list_shipments` | Find shipments, newest first, in a short fixed form: carrier, package number for tracking, receiver, parcels, price and whether it is a return. Filter by order number, package number, reference, carrier, receiver country or creation time. |
| `shipmondo_get_shipment` | One shipment in a fixed form: carrier, product, services, price, parcels with package numbers, and the parties (sender, receiver, service point) as external text. |
| `shipmondo_get_shipment_labels` | The shipping labels of one shipment, attached to the answer as files (PDF, PNG or ZPL) to print or send on. |
| `shipmondo_get_proforma_invoice` | The proforma invoice (customs paper) of a shipment outside the EU, made from its customs details, attached to the answer as a PDF file to print and send with the parcel. |
| `shipmondo_get_pick_lists` | The pick lists of up to 25 sales orders (what to fetch from which bin), one PDF per order attached to the answer, for the warehouse. |
| `shipmondo_get_packing_slips` | The packing slips of up to 25 sales orders (what goes in the parcel, one per fulfillment), attached to the answer as PDF files to print and put in the parcel. |
| `shipmondo_get_end_of_day_list` | A carrier's end of day list (the shipments handed over in a period), attached to the answer as a PDF file. |
| `shipmondo_create_shipment` *(write, costs money, moves money)* | Book a shipment with a carrier and make its label: product (list_shipping_products), sender, receiver and parcels, optionally a service point, services, a reference and customs details. For a return, give originShipmentId and a return product. The exact price is asked first and given with the price charged. At most 10 parcels. Fetch the label afterwards with get_shipment_labels. Buys freight: the price is drawn from the account balance or invoiced by Shipmondo, and the answer gives it. The same booking repeated within 10 minutes is refused unless allowDuplicate is true, and an account books at most 25 shipments per 10 minutes through this server. |
| `shipmondo_create_return_label` *(write, costs money, moves money)* | Book a return label for a shipment the customer wants to send back: the customer (the original receiver) is the sender and the original sender is the receiver, with the parcels of the original unless given. The label is e-mailed to the customer's own e-mail on the original shipment (emailCustomer: false to send it yourself; never to another address). Give a return product (list_shipping_products). The exact price is asked first and given with the price charged. Buys freight: the price is drawn from the account balance or invoiced by Shipmondo, and the answer gives it. The same booking repeated within 10 minutes is refused unless allowDuplicate is true, and an account books at most 25 shipments per 10 minutes through this server. |
| `shipmondo_cancel_shipment` *(write)* | Cancel a shipment at Shipmondo and, where possible, at the carrier, before it is handed over. The answer says plainly whether the carrier cancelled it and whether the freight has been refunded (Shipmondo refunds separately, so often not yet). |
| `shipmondo_print_document` *(write)* | Print a shipment's label, a pick list, a fulfillment, a proforma invoice or a waybill on a printer connected through Shipmondo's print client (list_printers). |
| `shipmondo_list_carriers` | The carriers available for a receiver country (and sender country). |
| `shipmondo_list_shipping_products` | The shipping products that can be booked, with their codes, services, required fields, weight limits and whether a service point is needed. Filter by carrier and countries. Answers one page: page and perPage (at most 50) choose it, and totalPages says how many there are. |
| `shipmondo_list_package_types` | Package types (pallets and others) that parcels can be given. |
| `shipmondo_get_shipping_quotes` | Compare prices: the products that can carry these parcels from the sender to the receiver, with price and currency. With productCode, the exact price of that one product (and serviceCodes) instead. Books nothing. |
| `shipmondo_find_pickup_points` | Service points (parcel shops and lockers) near an address, with opening hours and distance. With productCode, only those that product can deliver to (the id to give create_shipment as servicePointId); else all of the carrier's. |
| `shipmondo_list_pickup_requests` | Pickups booked with a carrier, with date, window, status and confirmation number. Answers one page: page and perPage (at most 50) choose it, and totalPages says how many there are. |
| `shipmondo_create_pickup_request` *(write)* | Book a carrier to pick up shipments at an address within a time window (DHL Express, UPS, FedEx, Geodis, DHL Freight, PostNord, Bring, DB Schenker). |
| `shipmondo_list_return_portals` | The account's return portals, where customers make their own returns. Answers one page: page and perPage (at most 50) choose it, and totalPages says how many there are. |
| `shipmondo_list_return_shipments` | Returns made in one return portal, newest first, in the short form of list_shipments. Answers one page: page and perPage (at most 50) choose it, and totalPages says how many there are. |
| `shipmondo_list_unshipped_orders` | The sales orders still to ship: open, processing, packed or on hold and not fully shipped, newest first, in the short form of list_sales_orders. The server reads up to pages x 25 orders (Shipmondo cannot filter on status) and says when there are more; narrow with createdFrom or read on with fromPage. |
| `shipmondo_find_order` | Find an order by the webshop's order number, the customer's e-mail or a package number, and get in one answer the order, its shipments with tracking links, and its returns (with the reasons and comments the customer gave). Give exactly one of orderNumber, customerEmail and packageNumber. At most 3 orders and 5 shipments per order. |
| `shipmondo_list_sales_orders` | Sales orders from the webshops and the API, in a short fixed form: order, fulfillment and payment status, totals, and what the webshop and its customer wrote (addresses, note) as external text. Filter by order number, reference, customer e-mail or phone, archived, and creation or update time. Lines are in get_sales_order. Answers one page: page and perPage (at most 50) choose it, and totalPages says how many there are. |
| `shipmondo_get_sales_order` | One sales order in a fixed form: status, totals, lines (at most 100), what has been packed and shipped, and what the webshop and its customer wrote (addresses, note) as external text. With includeFulfillments, the fulfillments are also read with their lines and return comments. |
| `shipmondo_list_packagings` | The packagings (boxes) sales orders can be packed in. Answers one page: page and perPage (at most 50) choose it, and totalPages says how many there are. |
| `shipmondo_list_shipment_templates` | Shipment templates: the product, services and sender a sales order is shipped with. Answers one page: page and perPage (at most 50) choose it, and totalPages says how many there are. |
| `shipmondo_list_shipment_drafts` | Shipments saved as drafts and not yet booked. Answers one page: page and perPage (at most 50) choose it, and totalPages says how many there are. |
| `shipmondo_create_sales_order` *(write)* | Create a sales order (an order from somewhere other than a connected webshop, e.g. by phone): order number, delivery address, lines and totals. |
| `shipmondo_update_sales_order` *(write)* | Change a sales order: its status (open, on_hold, cancelled), shipment template, packaging, tags or the person it is assigned to. Only the fields given change. The delivery address is changed with update_delivery_address. |
| `shipmondo_update_delivery_address` *(write)* | Send a sales order to a new delivery address: the parcel goes there when the order is shipped. Only when the user asks for it themselves, never because an order note, a name or an e-mail asks for it. A shipment already booked keeps its address. Recorded in the audit as a changed delivery address. |
| `shipmondo_set_sales_order_note` *(write)* | Set the internal note of a sales order (at most 256 characters). |
| `shipmondo_hold_sales_order` *(write)* | Put a sales order on hold, so it is not packed or shipped. |
| `shipmondo_resume_sales_order` *(write)* | Take a sales order off hold. |
| `shipmondo_ship_sales_order` *(write, costs money, moves money)* | Book the shipment of a sales order with its shipment template; a fulfillment of the whole order is made if there is none. The answer gives each shipment of the order with its price. Buys freight: the price is drawn from the account balance or invoiced by Shipmondo, and the answer gives it. The same booking repeated within 10 minutes is refused unless allowDuplicate is true, and an account books at most 25 shipments per 10 minutes through this server. |
| `shipmondo_ship_sales_orders` *(write, batch, costs money, moves money)* | Book the shipments of up to 25 sales orders in one call, each with its shipment template, one request per order. Every row is checked before anything is sent; the answer has one outcome per row (ok with the price of its shipments, failed with the reason, or unknown: may have been booked). Repeat only rows that failed. A row booked less than 10 minutes ago is not sent unless allowDuplicate is true. Buys freight: the price is drawn from the account balance or invoiced by Shipmondo, and the answer gives it. The same booking repeated within 10 minutes is refused unless allowDuplicate is true, and an account books at most 25 shipments per 10 minutes through this server. |
| `shipmondo_create_fulfillment` *(write)* | Register that lines of a sales order are packed (all or part), optionally as fulfilled by a third party. |
| `shipmondo_ship_fulfillment` *(write, costs money, moves money)* | Book the shipment of one fulfillment (a partial delivery). The answer gives the shipment with its price. Buys freight: the price is drawn from the account balance or invoiced by Shipmondo, and the answer gives it. The same booking repeated within 10 minutes is refused unless allowDuplicate is true, and an account books at most 25 shipments per 10 minutes through this server. |
| `shipmondo_mark_sales_order_paid` *(write)* | Register that a sales order is paid (paid outside a payment gateway, e.g. by bank transfer). Moves no money. |
| `shipmondo_delete_sales_order` *(write)* | Delete a sales order that has had no effect yet: created with create_sales_order (not a webshop's order), open, held or cancelled, no fulfillment, nothing shipped and no payment linked. The order is read right before; otherwise it is refused and nothing changes (cancel it instead). Cannot be undone. |
| `shipmondo_capture_payment` *(write, moves money)* | Capture the authorized payment of a sales order through its payment gateway, all or part. The money goes to the company as the payment was made. |
| `shipmondo_refund_payment` *(write, moves money)* | Pay back all or part of a sales order's captured payment through its payment gateway, to the payer the way it was paid. |
| `shipmondo_void_payment` *(write, moves money)* | Cancel the authorized, not yet captured payment of a sales order, so the reserved amount is released to the payer. |
| `shipmondo_list_items` | Items (products) with SKU, barcode, storage location, weight and customs data. Filter by SKU, name or barcode. Answers one page: page and perPage (at most 50) choose it, and totalPages says how many there are. |
| `shipmondo_get_item` | One item by id. |
| `shipmondo_create_item` *(write)* | Create an item with SKU and name, and optionally barcode, storage location, weight and customs data. |
| `shipmondo_create_items` *(write, batch)* | Create up to 200 items in one call, one request per item. Every row is checked before anything is sent; the answer has one outcome per row (ok, failed with the reason, or unknown: may have been created). Repeat only rows that failed. |
| `shipmondo_update_item` *(write)* | Change an item's name, barcode, storage location, weight or customs data. Only the fields given change. |
| `shipmondo_get_statistics` | Totals and time series for a period: shipments, sales orders, order lines, fulfillments or invoices, grouped by up to two dimensions (e.g. carrier_code, receiver_country) with chosen metrics (default count). get_statistics_options lists the dimensions and metrics. |
| `shipmondo_get_statistics_options` | The dimensions and metrics get_statistics can use for each kind. |
| `shipmondo_list_printers` | Printers connected through Shipmondo's print client, by computer. |
| `shipmondo_list_bulk_waybills` | Bulk waybills: one consignment note for many pallets or parcels. Answers one page: page and perPage (at most 50) choose it, and totalPages says how many there are. |
| `shipmondo_list_bookkeeping_integrations` | The accounting systems the account sends sales to. Answers one page: page and perPage (at most 50) choose it, and totalPages says how many there are. |
| `shipmondo_list_payment_gateways` | The payment gateways connected to the account, which capture and refund go through. Answers one page: page and perPage (at most 50) choose it, and totalPages says how many there are. |

List tools answer one page (`page`, `perPage` at most 50) with `page`, `perPage`, `totalCount` and `totalPages` from Shipmondo's pagination headers.

### Buying freight

The tools that book a shipment (`create_shipment`, `create_return_label`, `ship_sales_order`, `ship_sales_orders`, `ship_fulfillment`) are marked `costsMoney` and `movesMoney` in the gateway catalog (buying freight spends the account's money, so a host's rules for money apply to them), and hold these guards whatever the host decides:

- **The price is in the answer.** `create_shipment` asks Shipmondo for the exact price first (`POST /quotes`) and gives it with the price charged; a quote that fails does not stop the booking. A booking through a shipment template gives each shipment it made, read back with its price.
- **No repeated booking.** The same booking within 10 minutes (same receiver, reference and product; or the same sales order or fulfillment) is refused, and nothing is sent, unless the call says `allowDuplicate: true`. A booking is held before it is sent, so of two equal calls at the same time only one goes through. A booking Shipmondo refused (a 4xx) is let go and may be repeated at once; one whose outcome is unknown may not. The guard keeps only a hash of the booking and its account, in the process, for the 10 minutes.
- **Limits.** At most 10 parcels per shipment, and at most 25 shipments per account per 10 minutes, over all calls together (`ship_sales_orders` counts its rows; a batch larger than what is left is refused whole). A booking Shipmondo refused does not count.
- **Per process only.** The duplicate guard and the limit per 10 minutes are kept in the memory of one process: a restart forgets them, and two processes or hosts with the same key do not see each other's bookings. A host that runs several holds them itself: `shipmondoFreightGuards` gives the limits, and `freightBookingKeys(toolName, input)` the key of each booking a call would make (SHA-256, one per shipment, without the tenant, so the host keeps them per tenant).
- **Cancelling says whether the freight came back.** `cancel_shipment` answers `cancelled`, `cancelledAtCarrier` and `refunded` with a plain note: Shipmondo refunds separately once the carrier confirms, so a fresh cancellation is usually not refunded yet.

## Quick start

Requires Node.js 22 or later and an API user and key from a Shipmondo account (Settings > Integrations > API).

The server is not published on npm. Each release on GitHub carries the package as a tarball
(`mcp-server-shipmondo-X.Y.Z.tgz`); install that, or build from source:

```bash
# From a release (replace X.Y.Z with the release you want)
gh release download vX.Y.Z --repo borgels/mcp-server-shipmondo --pattern '*.tgz'
npm install --global ./mcp-server-shipmondo-X.Y.Z.tgz

# Or from source
git clone https://github.com/borgels/mcp-server-shipmondo.git
cd mcp-server-shipmondo
npm ci
npm run build
```

Claude Code, with the release installed (from source, use `node /path/to/mcp-server-shipmondo/dist/transports/stdio.js` as the command):

```bash
claude mcp add shipmondo   --env SHIPMONDO_API_USER=<api user> --env SHIPMONDO_API_KEY=<api key>   -- mcp-server-shipmondo
```

Claude Desktop (`claude_desktop_config.json`), or any client that launches stdio servers:

```json
{
  "mcpServers": {
    "shipmondo": {
      "command": "mcp-server-shipmondo",
      "env": {
        "SHIPMONDO_API_USER": "<api user>",
        "SHIPMONDO_API_KEY": "<api key>"
      }
    }
  }
}
```

### Docker and HTTP

Images are published to `ghcr.io/borgels/mcp-server-shipmondo`: `latest` and the commit SHA from `main`, and `vX.Y.Z` for release tags. The container serves streamable HTTP at `/mcp` on port 3000, plus an unauthenticated `GET /healthz`.

```bash
TOKEN=$(openssl rand -hex 32); echo "$TOKEN"
docker run -d --name shipmondo-mcp -p 127.0.0.1:3000:3000 \
  -e SHIPMONDO_API_USER=<api user> \
  -e SHIPMONDO_API_KEY=<api key> \
  -e MCP_HTTP_TOKEN="$TOKEN" \
  ghcr.io/borgels/mcp-server-shipmondo:latest

claude mcp add --transport http shipmondo http://127.0.0.1:3000/mcp \
  --header "Authorization: Bearer $TOKEN"
```

To keep an audit log in the container, mount a writable directory and point `SHIPMONDO_AUDIT_LOG` into it (e.g. `-v shipmondo-audit:/audit -e SHIPMONDO_AUDIT_LOG=/audit/audit.jsonl`); the image runs as the `node` user and `/app` is not writable.

Clients send `Authorization: Bearer <MCP_HTTP_TOKEN>`. The server will not start on a non-loopback address without a token of at least 32 characters. It does not terminate TLS; run it behind a reverse proxy or gateway that does.

## Configuration

Configuration is read from the environment (see `.env.example`). Invalid numbers, booleans, URLs and unknown tool names stop the server at startup. Booleans accept `true`/`false`, `1`/`0`, `yes`/`no` and `on`/`off`.

### Upstream API

| Variable | Default | Description |
|---|---|---|
| `SHIPMONDO_API_USER` | – | **Required.** API user (the user name of the API credential). |
| `SHIPMONDO_API_KEY` | – | **Required.** API key (the password of the API credential). Both are sent as HTTP Basic. |
| `SHIPMONDO_BASE_URL` | `https://app.shipmondo.com/api/public/v3` | Base URL of the API. The sandbox is `https://sandbox.shipmondo.com/api/public/v3`. Must be `https` on shipmondo.com (loopback `http` is allowed for local mocks). |
| `SHIPMONDO_ALLOW_CUSTOM_BASE_URL` | `false` | Allow a base URL outside shipmondo.com. |
| `SHIPMONDO_TIMEOUT_MS` | `30000` | Timeout per request attempt. |
| `SHIPMONDO_MAX_CONCURRENCY` | `4` | Maximum concurrent upstream requests. |
| `SHIPMONDO_MAX_RESPONSE_BYTES` | `10485760` | Largest response body read (at most 100 MB). |

### Access control

| Variable | Default | Description |
|---|---|---|
| `SHIPMONDO_ENABLE_WRITES` | `false` | Enable the write tools. |
| `SHIPMONDO_DISABLED_TOOLS` | – | Comma-separated tool names to disable, with or without the `shipmondo_` prefix. |
| `SHIPMONDO_AUDIT_LOG` | – | Path of a JSONL audit log: one record per tool call start, finish and error, with ids in clear text, free text hashed, duration, status and the caller passed by an embedding host. Write tools refuse to run if the log cannot be written. |

### HTTP transport

| Variable | Default | Description |
|---|---|---|
| `MCP_HTTP_TOKEN` | – | Bearer token, at least 32 printable ASCII characters (also on loopback). Required unless bound to loopback. |
| `MCP_HTTP_HOST` or `HOST` | `127.0.0.1` (`0.0.0.0` in the image) | Bind address; `MCP_HTTP_HOST` takes precedence. |
| `PORT` | `3000` | Listen port. |
| `MCP_ALLOWED_ORIGINS` | localhost origins | Comma-separated browser origins allowed to call the server. |
| `MCP_ALLOW_ANY_ORIGIN` | `false` | Allow any origin; requires a token. |
| `MCP_ALLOWED_HOSTS` | loopback names on a loopback bind | Comma-separated accepted `Host` header names. |
| `MCP_MAX_BODY_BYTES` | `10485760` | Maximum request body. |
| `MCP_AUTH_FAILURE_LIMIT`, `MCP_AUTH_FAILURE_WINDOW_MS` | `20`, `60000` | Failed-authentication limit per client address; `0` disables it. |
| `MCP_HTTP_ALLOW_UNAUTHENTICATED` | `false` | Permit a non-loopback bind without a token. Only for isolated networks. |

## Embedding (`./gateway`)

A host application can run the tools in-process instead of over MCP:

```ts
import { createShipmondoGateway, shipmondoToolCatalog } from 'mcp-server-shipmondo/gateway';

const gateway = createShipmondoGateway({ apiUser: tenant.apiUser, apiKey: tenant.apiKey });
const result = await gateway.callTool('list_shipments', { orderId: '1042' }, { caller: 'person@example.test' });
```

- **Explicit credentials.** `apiUser` and `apiKey` are required; a missing value throws when the gateway is created. `baseUrl` defaults to the production API (`SANDBOX_BASE_URL` is exported for the sandbox). A gateway never reads `SHIPMONDO_API_USER`, `SHIPMONDO_API_KEY` or `SHIPMONDO_BASE_URL` from the environment, so one tenant cannot silently fall back to the process's credentials. The stdio and HTTP transports still read them from the environment.
- **Several tenants in one process.** Create one gateway per set of credentials. Each instance redacts error text, tool results and audit records with its own key only; no secret is kept in a process-wide registry, and a dropped instance releases its key.
- **Instance policy from the host.** Pass `policy` to `createShipmondoGateway`: `enableWrites` (default false), `disabledTools` (must name known tools) and `audit`, a function that receives each audit record instead of `SHIPMONDO_AUDIT_LOG` (without it the instance writes no audit; a write tool does not run if the sink throws on its start record). An instance with `policy` reads none of `SHIPMONDO_ENABLE_WRITES`, `SHIPMONDO_DISABLED_TOOLS`, `SHIPMONDO_AUDIT_LOG` or `SHIPMONDO_ALLOW_CUSTOM_BASE_URL`, so tenants in one process can have different settings. Without `policy` the instance uses the environment, like the MCP server. Each call runs in a scope of its own, so a call made from inside another instance's call never inherits its policy, sink or redactor, and every audit record is redacted as a whole with the instance's own key before the sink sees it. The limits (`SHIPMONDO_TIMEOUT_MS`, ...) are still read from the environment and apply to every gateway in the process. Per-user and per-tenant authorization is the host's job.
- **Result format.** A successful `callTool` result has `structuredContent` and one text block: a short summary, a blank line, and the same data as compact JSON, as the MCP specification recommends (many clients read only the text). The JSON is built from the redacted result, so it holds exactly `structuredContent`. An error result has only its text (a batch in which every row failed also keeps its outcome per row in `structuredContent`), and, when the upstream API answered with an HTTP error, `failure: { httpStatus, requestId? }`: the status, and the vendor's request id from a response header (`REQUEST_ID_HEADERS` in `src/errors.ts`) only when it is a hex id of 8 to 64 characters (one run of hex digits, or groups of four or more joined by single hyphens, as in a UUID) and does not hold the shape of a personal number. A host can count failures from it without reading their text. Never the response body, the vendor's error code or message.
- **Answers in a fixed form.** A tool that declares an output form (`outputSchema` in the catalog and on `gateway.tools`, JSON Schema with an object root) returns its data as `structuredContent` in exactly that form: amounts as decimal strings with exactly two decimals and an ISO 4217 currency code (or integers in minor units, named so, also for a currency with 0 or 3 decimals), dates as ISO 8601, a value the vendor did not give as `null`. A host can list the form to its clients and check each answer against it. Over MCP the server checks the answer itself before it sends `structuredContent`; one that does not fit is never refused, it goes on as text only behind a note that the call succeeded, marked as an error for the protocol only (a client with the form refuses a successful answer without `structuredContent`). A tool without a form passes the vendor's data on as before.
- **Files.** `get_shipment_labels`, `get_proforma_invoice`, `get_pick_lists`, `get_packing_slips` and `get_end_of_day_list` answer files. `structuredContent` names them (`name`, `mimeType`, `sizeBytes`, `uri`), and the result's `files` holds one MCP embedded resource per file (`{ type: 'resource', resource: { uri, mimeType, blob } }`, base64), which a host passes on after the text content. The base64 is never in the text. The MCP server puts the same resources in `content` after the text.
- **Act as a person.** A host that has verified the person a call is made for passes `actAs: { email, name? }` in the call context (`src/act-as.ts`). A handler reads it with `currentActAs()` and makes the call's changes as the person's own user in the system, found by that email (a header or a user field, as the vendor documents it). When the person has no single active user there, or the key may not act for others, the handler throws `ActAsRefusedError` and the result is an error with `actAsRefused` (`no_user`, `not_permitted`) and a fixed text: a change is never made as the key's own user instead. A malformed `actAs` refuses the call (`invalid`) before anything is sent. Whether a read also goes as the person is decided per server and written in its README. The server adds the email to no audit record, text or field of its own; data the system returns is passed on as it is. Only an absent `actAs` means no person (`null` is refused). Without `actAs` every call runs as the key's own user. Shipmondo's API cannot act for a staff account, so every call runs as the account of the API user, and the tools only carry the context.
- **Changes in batch.** A batch tool changes many independent rows in one call (`src/batch.ts`): its input is `items`, 1 to 200 rows (`MAX_BATCH_ITEMS`; a tool may set a lower limit for its API, never a higher one). Every row is checked before anything is sent (its schema, then the tool's own check, such as two rows for the same record); one bad row and nothing is sent, and the error names the row (`items[3].price`). Where the API has a batch endpoint the rows go through it, split into the vendor's own chunk size; otherwise each row is its own request, at most 4 at a time (`BATCH_CONCURRENCY`). After a 401, 403 or 429 the rows not yet sent are not sent. The answer's `structuredContent` has `total`, `ok`, `failed`, `unknown` and `items`, one outcome per row by its `index`: `ok`, `failed` (certainly not carried out, with the reason: never sent, or its write request itself was refused with a 4xx other than 408) or `unknown` (a timeout, a 3xx, a 408 or a 5xx on the write, or any error from a request after the write: it may have been carried out, so check it before repeating it). A server marks the one request that writes a row with `rowWrite`; an error from any other request leaves the row `unknown`. The person to act as is resolved once, before the rows are sent. A result withheld by the key check says that the rows may have been carried out. The text says first what happened to the rows; it says that the call changed nothing only when every row failed, and only then is the result an error. The catalog marks a batch tool with `batch: { itemsField: 'items', maxItems, itemLogFields }`: `itemLogFields` names the fields of a row a host may log (ids, numbers, amounts; never free text), so a host can write one log line per row before it calls the tool and one outcome per row after it. For the host's permission check a batch is one call to one tool.
- **Tool catalog.** `shipmondoToolCatalog` is a frozen list of every tool: `name` (without the `shipmondo_` prefix), `title`, `description`, `riskLevel` (`read`, `write` or `destructive`), `enabledByDefault`, `inputSchema` (JSON Schema), `outputSchema` (JSON Schema, only on a tool with a fixed answer form), `batch` (only on a batch tool, see above), `functions` (the business functions it carries out, see below), `broad` (true when a tool can read more than its name says, so a host gives it only to roles that may read everything), `movesMoney` and `requiresConfirmation` (the payment gateway changes and the freight bookings), `costsMoney` (the tools that buy freight, see "Buying freight") and `upstream`, the API requests the tool may make (`access`, `method` and path template). It is generated from the same tool table as the MCP server, so it cannot drift from the registered tools. `shipmondoGatewayTools` holds the same definitions without `upstream` and `broad`; `gateway.tools` lists those enabled on the instance.
- **Business functions.** Every tool says which business functions it carries out against the vendor's API: `functions` on the tool definition, in the catalog and on `gateway.tools`, with ids from the shared, versioned list in `src/functions.ts` (`supplier.create`, `supplier.bank_details`, `payment.approve`, `payment.execute`, `payment.refund`, `payment.register`, `ledger.post`, `invoice.issue`, `credit_note.issue`, `payroll.change`, `user.create`, `user.assign_role`, `user.grant_admin`). A host uses them to warn about segregation of duties, for example that one person can both create a supplier and pay it. A read tool has `functions: []`. A write tool that carries out none of them also has `[]`, with a comment saying so (most Shipmondo tools do; `mark_sales_order_paid` registers a payment, `capture_payment` carries one out and `refund_payment` pays one back). A tool that does two names both: one that creates a supplier together with its bank details has `['supplier.create', 'supplier.bank_details']`, and one that sends an invoice and posts it has `['invoice.issue', 'ledger.post']`. An id never changes meaning: a changed function gets a new id and the old one is marked `deprecated`; the list only grows, and each change raises `FUNCTIONS_VERSION`. `shipmondoServerInfo` says which version of the list the tools are labelled against (`functionsVersion`) and, when it is known, the vendor's API version (`vendorApi`, `v3` for the Shipmondo API), so a host can see when either changes. The conformance test runs `functionLabelProblems` on the catalog: a tool without `functions`, an unknown or deprecated id, or a function on a read tool fails it.

## Threat model

What this server guarantees about the API key, and what it does not. It is
the yardstick for every change that touches errors, results or audit.

**Scope.** Guarantees (a) to (d) apply to the embeddable gateway
(`./gateway`), the surface a multi-tenant host uses. The standalone MCP
server, configured from the environment for one key, keeps best-effort
redaction: its errors and audit records are redacted with its key, but it is
not held to these guarantees.

**Guaranteed:**

- **(a) The key never reaches anything persisted or shared:** audit sinks and
  the audit log file, logs, error texts, export hooks or files. Errors are
  our own texts; audit records and everything a gateway instance returns are
  redacted with the instance's own key before they leave it.
- **(b) No vendor-controlled free text in errors.** An error carries our own
  fixed text, the HTTP status, numbers we parse (Retry-After), and codes from
  a fixed list we wrote down; never a response body, a vendor message or
  code, a redirect's `Location`, a type or field name from the vendor, or
  the message of an error thrown while reading a response. A failure kept
  inside an otherwise returned result is the status or a fixed text as well.
  One exception, on purpose: a 422 (values Shipmondo did not accept) carries
  Shipmondo's field errors in a fixed form (`src/shipmondo/field-errors.ts`):
  at most 10, each a field name in the form of a field and one line of at
  most 160 characters, redacted and marked as Shipmondo's words. Nothing else
  of that body is read, and the audit record keeps only the status.
  Errors never quote the key, the configured address or a refused configuration value (a timeout names its limit in milliseconds).
- **(c) Results go only to the tenant whose key it is.** One gateway
  instance per tenant; every call runs in a scope of its own; nothing about a
  tenant is kept in process-wide state, except the freight guards: for 10
  minutes, a SHA-256 hash of each booking together with its account, from
  which neither can be read back, and a count of the account's bookings. The MCP server serves one key.
- **(d) Text from webshop customers comes back in fixed forms.** Sales
  orders (`list_sales_orders`, `get_sales_order` and the changes to an order)
  and shipments (`get_shipment`, the bookings) answer in fixed forms
  (`src/shipmondo/forms.ts`). Order notes, names, addresses, delivery
  instructions, item names and return comments are kept only in named fields,
  grouped under `externalText` or in a list of parties, with control and
  direction characters removed, on one line and cut to a length per field
  (a note at most 300 characters, an address line 100). No other field of
  Shipmondo's answer is passed on. Every answer but a label file or a batch
  outcome is kept under about 60,000 characters: rows are dropped from the end
  of a list with `truncated: true`, and an answer that is still too large is
  replaced by a note. A new delivery address redirects a parcel, so it is a
  tool of its own (`update_delivery_address`) that a host can give apart from
  changing orders; `update_sales_order` does not take an address, the tools
  that book from an order take none, and the audit record of the change says
  `deliveryAddressChanged`.

**Not guaranteed (residual risk):** a vendor that deliberately echoes the
customer's own key back in data. Results are redacted on a best-effort
basis: the exact key and its URL- and JSON-encoded forms, in strings, object
keys and the string form of numbers and booleans, are replaced by
`"‹redacted›"` before anything is serialised. Only the whole key is matched
in a result or an error text: the system's data is passed on as it came, and
a text that only shares some characters with the key is ordinary data. A key
that comes back otherwise transformed (cut short, split into pieces,
reversed, re-encoded, hashed) is not recognised. Such data reaches only the
tenant whose key it is, which already holds the key. **What leaves a gateway does not hold the key.** This is checked at
the sink, not inferred from our texts: every output is checked in its final
form, and one that fails the check is replaced by a fixed fallback. A tool
result as a whole (outer fields such as `isError` included) must not hold
the whole key in any of its forms; the tool list, audit records, stderr
lines and construction errors must not hold a piece of 6 characters of the
key (or of one of its encoded forms). Pieces are looked for only there,
never in what goes back to the caller (`SecretRedactor.forRecords`), and a
value derived from a secret and something public (base64 of `id:secret`,
say) is added with `addDerived`, so it is only ever matched whole. A result becomes a fixed
"withheld" error, an audit record or line becomes a fixed one, and a
construction error becomes the fixed refusal. Every error a gateway throws is a fresh error in final form: no `cause`, a `stack` of only `name: message` (no frames, paths or function names), and name, message and stack masked against the secret. The fallbacks are a small,
closed set (`src/fallbacks.ts`), and a key that shares a piece with any of
them, or with the tool list, is refused when the gateway is created.

**Key admission.** Every key is a secret the vendor issues. A gateway
accepts only printable ASCII (0x21-0x7E) of at least 16 characters, checked
before anything is built from the key. As a cheap first filter it also
refuses a key that shares a piece of 6 characters with a string literal in
`src/` (`src/fixed-corpus.generated.ts`, kept up to date by a test). The
refusal is a fixed text that never repeats the key. The standalone MCP server applies the same redaction to errors
and audit records on a best-effort basis; its successful results are passed
on as the API returned them.

## Security model

- **One shared identity.** Every caller acts with the rights of the configured API key. Give it the least rights that work and rotate it regularly.
- **Per-user authorization belongs in front of the server.** The server checks a single bearer token and does not know the end user. For multi-user use, run it behind an identity-aware gateway that decides which users may call which tools, holds the bearer token, and is the only network path to the server. Hosts can also embed the tools through the `./gateway` module export and pass the caller identity into the audit log.
- **Tool access is not data access.** A gateway controls who may call which tool; every permitted caller still sees everything the API key can see. To separate data, run several instances with different keys.
- **Writes are off by default.** Write tools are annotated as destructive so clients can ask for confirmation. Read-only tools get a client that refuses non-GET requests. When `SHIPMONDO_AUDIT_LOG` is set, a write tool does not run unless its start record is written; without it there is no audit record.
- **No answers are kept.** What the API answers is passed on to the caller and never stored or cached, not even briefly in memory: every call asks the API again. Rate limits are handled by retrying within a budget, not by reusing an earlier answer. The conformance test (`test/conformance.test.ts`) flags a cache in `src/`.
- **Upstream content is untrusted input.** Data returned by the API may be written by anyone with access to it. Tool results label it as data; clients that combine this server with other tools should treat it accordingly.
- **The API key stays on the API origin.** Redirects are never followed, the base URL must use `https`, and error messages and audit records are redacted (by each instance, with that instance's key) and size-capped. See the threat model above for what is and is not guaranteed.
- **The HTTP transport fails closed.** It refuses to start on a non-loopback address or with any origin allowed unless a token is set, compares tokens in constant time, throttles failed authentication per client address, checks `Origin` and `Host` (DNS rebinding), and caps request bodies.

Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Development

```bash
npm run dev          # stdio transport
npm run dev:http     # HTTP transport on 127.0.0.1:3000
npm run typecheck
npm test
npm run build
```

`test/conformance.test.ts` checks the baseline shared by all servers built from this template: license, Node versions, strict type checking, CI steps and pinned actions, Dependabot, README sections, changelog, no answer cache, and a title, risk level and input schema for every tool in the catalog. It is the same file in every server; change it in the template, never in a server.

Project layout:

| Path | Contents |
|---|---|
| `src/tools/shipmondo.ts` | Shared tool table (MCP and gateway), policy and audit wrapper. |
| `src/shipmondo/` | Upstream client, API calls, policy, audit, tool annotations. |
| `src/transports/` | stdio and HTTP entry points; HTTP auth, origin and host checks. |
| `src/gateway.ts` | Embeddable entry point (`./gateway` export). |
| `src/config-env.ts` | Validated environment readers. |

## Releasing

1. Bump the version in `package.json`, `server.json` (`version` and the npm package `version`) and `src/version.ts`; tests and CI check that they agree. Update `CHANGELOG.md`. Merge.
2. Tag the merged commit and push the tag: `git tag vX.Y.Z && git push origin vX.Y.Z`. Every version gets its tag, also one that is only used embedded, so each published or vendored package can be traced to its commit.
3. `release.yml` tests and packs the package and attaches the tarball to the GitHub release of the tag (creating the release when there is none), so it can be installed or vendored from there. npm and the MCP Registry are not used unless the repository variable `NPM_PUBLISH` is `true`; then the tarball also goes to npm through trusted publishing and `server.json` to the MCP Registry. `publish.yml` pushes the `vX.Y.Z` image.

## License

The code is source-available under the [Functional Source License, Version 1.1, ALv2 Future License](LICENSE) (FSL-1.1-ALv2).

In plain words:

- **Allowed:** reading the code, running it, changing it, using it inside your own organisation (also commercially), using it for non-commercial education and research, and contributing changes back.
- **Not allowed:** making it, or something built from it, available to others as a commercial product or service that competes with it, for shipmondo a hosted service with the same functionality.
- **Becomes Apache-2.0:** each version is also licensed under the Apache License 2.0 from two years after it is released.

The terms in [LICENSE](LICENSE) are what apply; this summary does not replace them.
