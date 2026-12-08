# Changelog

## Unreleased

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
