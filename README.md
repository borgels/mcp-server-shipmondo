# mcp-server-shipmondo

A [Model Context Protocol](https://modelcontextprotocol.io) server for the [Shipmondo](https://shipmondo.com) shipping API (v3). It lets Claude, or any other MCP-capable assistant, help a webshop or warehouse with its daily shipping: find an order and track it, compare freight prices, book shipments, labels, returns and pickups, and work with sales orders and items, through the account's own API user and key.

> This is an independent, unofficial project. It is not developed, endorsed or supported by Shipmondo ApS.

- **Read-only by default.** Writes run only when you turn them on.
- **Freight with guards.** A booking shows its price, the same booking is not made twice within 10 minutes, and the number of bookings per 10 minutes is capped.
- **Customer text stays data.** Order notes, names and addresses come back in fixed fields, cut to length, and a new delivery address is a tool of its own.
- **Built to be run for others.** The API key is kept out of errors, logs and the audit log, and a host can embed the tools.

## What you can ask

The answers below are shortened. The shop, customers and numbers are made up.

**"Where is order 10482?"**
> Shipped yesterday with GLS to the parcel shop Kiosken on Vestergade, package 05212345678. Here is GLS's tracking page for it. No returns.

Uses `shipmondo_find_order`.

**"Which orders are still waiting to be shipped?"**
> 37 orders: 31 open, 4 packed and 2 on hold. The oldest is from Monday.

Uses `shipmondo_list_unshipped_orders`.

**"Ship all the open orders from today with their usual template."**
> 18 orders booked for 1,092.50 DKK in total. 1 failed: the address has no postal code.

Uses `shipmondo_ship_sales_orders`.

**"What does a 12 kg parcel to Oslo cost?"**
> Cheapest is PostNord at 189.00 DKK, then Bring at 204.00 DKK and DHL Express at 412.00 DKK.

Uses `shipmondo_get_shipping_quotes`.

**"Make a return label for order 10477; the customer wants to send the jacket back."**
> Return label booked for 49.00 DKK and e-mailed to the customer.

Uses `shipmondo_create_return_label`.

**"How many parcels did we send per carrier last month?"**
> 1,240 in total: GLS 612, PostNord 431, DAO 152 and DHL Express 45.

Uses `shipmondo_get_statistics`.

## Tools

| Area | What the assistant can do |
|---|---|
| Orders | Find an order with its shipments and returns; list orders to ship; create, change, hold, resume, mark paid; change the lines, the delivery address or the parcel shop; delete an untouched order made through the API |
| Shipping | Compare prices, book shipments and return labels, book pickups, cancel a shipment, ship an order or many at once |
| Documents | Labels, customs papers, pick lists, packing slips and end of day lists as files; print through Shipmondo's print client |
| Payments | Capture, refund or void an order's payment through its payment gateway, with the amounts in the answer (the money always goes back the way it came, and the same amount is not captured or refunded twice within 10 minutes) |
| Items | Read, create (also many at once) and update items |
| Account | Balance and its movements, payment requests, staff, statistics |

Booking freight spends the account's money; see [Buying freight](docs/tools.md#buying-freight). Every tool, and what is not included, is in [docs/tools.md](docs/tools.md).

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
claude mcp add shipmondo \
  --env SHIPMONDO_API_USER=<api user> --env SHIPMONDO_API_KEY=<api key> \
  -- mcp-server-shipmondo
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

Add `SHIPMONDO_ENABLE_WRITES=true` to allow changes. A Docker image that serves HTTP is described in [docs/configuration.md](docs/configuration.md#docker-and-http).

## Configuration

All settings, the HTTP transport and Docker are in [docs/configuration.md](docs/configuration.md).

## Embedding (`./gateway`)

A host application can run the tools in-process instead of over MCP. Credentials, policy, result format, files, batch changes and the tool catalog are described in [docs/embedding.md](docs/embedding.md). Shipmondo's API cannot act for a staff account, so every call runs as the account of the API user.

## Security model

- Every caller acts with the rights of one API user. Put per-user access control in a gateway in front of the server.
- The API key is sent only to Shipmondo, and is redacted from errors and the audit log.
- Answers from Shipmondo are passed on and never stored, and text from webshop customers is treated as data, not as instructions.
- Orders and shipments contain names, addresses and e-mails, which reach the language model your client uses.

The full security model is in [docs/security.md](docs/security.md#security-model). Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Threat model

What is and is not guaranteed about the API key and customer text: [docs/security.md](docs/security.md#threat-model).

## Development

Commands, the conformance test and the project layout: [docs/development.md](docs/development.md). See also [CHANGELOG.md](CHANGELOG.md) and [CONTRIBUTING.md](CONTRIBUTING.md).

## Releasing

How a version is tagged and its tarball attached to the GitHub release: [docs/development.md](docs/development.md#releasing).

## License

The code is source-available under the [Functional Source License, Version 1.1, ALv2 Future License](LICENSE) (FSL-1.1-ALv2).

In plain words:

- **Allowed:** reading the code, running it, changing it, using it inside your own organisation (also commercially), using it for non-commercial education and research, and contributing changes back.
- **Not allowed:** making it, or something built from it, available to others as a commercial product or service that competes with it, for example a hosted service with the same functionality.
- **Becomes Apache-2.0:** each version is also licensed under the Apache License 2.0 from two years after it is released.

The terms in [LICENSE](LICENSE) are what apply; this summary does not replace them.
