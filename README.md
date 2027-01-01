# OLX MCP Server

Why search for e-waste in your area by yourself if Claude can do it for you?

100% AI slop.

## Features

- 🌍 **Multi-Domain Support**: Search across 5 OLX domains (Portugal, Poland, Bulgaria, Romania, Ukraine)
- 🔍 **Search & Filter Listings**: Discover live category filters, search by product attributes, shipping, photos, condition, seller type, radius, and posting age across all supported domains
- 📋 **Listing Details**: Get detailed information about specific listings including seller info, structured pricing, attributes, shipping availability, and dates
- 🎭 **Browser Automation**: Reliable web scraping using Playwright

<img width="739" height="858" alt="Screenshot 2025-09-02 at 22 47 54" src="https://github.com/user-attachments/assets/c6fee7a4-fa84-4ca5-9eb0-7dc8a1ed6c58" />

## Installation

### 📋 Claude Desktop Configuration

1. **Locate your Claude Desktop config file:**
   - **macOS**: `~/Library/Application Support/Claude/claude_desktop_config.json`
   - **Windows**: `%APPDATA%\Claude\claude_desktop_config.json`
   - **Linux**: `~/.config/Claude/claude_desktop_config.json`

2. **Add the OLX MCP server to your configuration:**

```json
{
  "mcpServers": {
    "olx-mcp": {
      "command": "npx",
      "args": ["olx-mcp"]
    }
  }
}
```

1. **Restart Claude Desktop** to load the new configuration.

### 🔄 Alternative: Global Installation

If you prefer to install globally:

```bash
npm install -g olx-mcp
```

Then use this config:

```json
{
  "mcpServers": {
    "olx-mcp": {
      "command": "olx-mcp"
    }
  }
}
```

### 🌐 Chromium

The server uses its own headless Chromium. It is downloaded during installation or, if npm did not run the
install script (npm 12 blocks these by default), on the first search, or at startup with `--transport http`. That
download is about 90 to 115 MB, so it delays the first search. Set `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1` to prevent
it and install Chromium yourself. On Linux, Chromium may also need system libraries, which
`npx playwright install-deps chromium` installs.

### 📦 Development: From Source

```bash
git clone https://github.com/l-margiela/olx-mcp.git
cd olx-mcp
npm install
npm run build
```

Use this config for development:

```json
{
  "mcpServers": {
    "olx-mcp": {
      "command": "node",
      "args": ["/absolute/path/to/olx-mcp/dist/index.js"]
    }
  }
}
```

### 🌐 Alternative: Streamable HTTP transport

By default the server talks over STDIO, so each client starts its own server process and
its own browser. If you'd rather run one long-lived server that several clients share,
for example in a separate container, start it with the
[Streamable HTTP](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports#streamable-http)
transport:

```bash
npx olx-mcp --transport http --port 3000
# MCP endpoint: http://127.0.0.1:3000/mcp   health check: http://127.0.0.1:3000/health
```

| Flag | Env variable | Default |
|------|--------------|---------|
| `--transport stdio\|http` | `OLX_MCP_TRANSPORT` | `stdio` |
| `--host` | `OLX_MCP_HOST` | `127.0.0.1` |
| `--port` | `OLX_MCP_PORT` | `3000` |
| `--allowed-hosts` (comma-separated `host:port`) | `OLX_MCP_ALLOWED_HOSTS` | loopback addresses on loopback; required on non-loopback unless `--allow-any-host` |
| `--allow-any-host` | `OLX_MCP_ALLOW_ANY_HOST` | `false` |
| `--allowed-origins` (comma-separated origins) | `OLX_MCP_ALLOWED_ORIGINS` | none (rejects browser `Origin` headers unless configured) |
| `--auth-token` | `OLX_MCP_AUTH_TOKEN` | none (when set, requires `Authorization: Bearer <token>` on `/mcp`; prefer `OLX_MCP_AUTH_TOKEN` over `--auth-token` so tokens are not exposed in `ps`) |
| `--max-concurrency` (`1`–`32`) | `OLX_MCP_MAX_CONCURRENCY` | `4` (bounds concurrent `tools/call` scrapes; control-plane calls like `initialize` and `tools/list` are not blocked) |

The server runs in stateless JSON-response mode (`enableJsonResponse: true`, no JSON-RPC batching):
every `POST /mcp` is independent, all clients share one Chromium instance (with isolated per-request
Playwright browser contexts, automatic browser crash recovery, bounded `tools/call` concurrency, and
client-disconnect cancellation), and `GET /health` reports `200 {"status":"ok"}` or `503 {"status":"unhealthy"}`.

- **DNS rebinding & Origin protection:** Bound to `127.0.0.1` (the default), the server enforces loopback
  `Host` headers across every route and rejects requests with an unexpected `Origin` header (`403`). To use
  a browser-based client such as MCP Inspector, allow its exact origin with
  `--allowed-origins http://localhost:6274`.
- **Chromium sandbox:** Chromium runs in its sandbox where the system allows it. Most containers do not, and neither
  does running as root on Linux. There the server starts Chromium without the sandbox and prints a warning.
- **Containers / non-loopback binds:** Binding to `--host 0.0.0.0` fails closed unless you specify
  `--allowed-hosts` (e.g. `--allowed-hosts olx-mcp:3000,localhost:3000,127.0.0.1:3000`) or explicitly opt out with
  `--allow-any-host`. Local loopback `GET`/`HEAD /health` probes (`127.0.0.1:<port>`, `localhost:<port>`)
  remain accepted for container healthchecks alongside `--allowed-hosts`. Pass the Bearer token via
  `OLX_MCP_AUTH_TOKEN` whenever exposing the endpoint beyond localhost:

```bash
docker run -d --name olx-mcp -p 127.0.0.1:3000:3000 \
  -e OLX_MCP_TRANSPORT=http \
  -e OLX_MCP_HOST=0.0.0.0 \
  -e OLX_MCP_ALLOWED_HOSTS=olx-mcp:3000,localhost:3000,127.0.0.1:3000 \
  -e OLX_MCP_AUTH_TOKEN="$OLX_MCP_AUTH_TOKEN" \
  --health-cmd "curl -fsS http://127.0.0.1:3000/health || exit 1" \
  olx-mcp
```

Client configuration (e.g. Claude Code `.mcp.json`):

```json
{
  "mcpServers": {
    "olx-mcp": {
      "type": "http",
      "url": "http://127.0.0.1:3000/mcp",
      "headers": {
        "Authorization": "Bearer ${OLX_MCP_AUTH_TOKEN}"
      }
    }
  }
}
```

## Usage

Once configured, you can use the following tools in your MCP client:

### Search Listings

Search for listings on any supported OLX domain with various filters:

```
Can you search for "apartments" in "Lisboa" on OLX Portugal with a maximum price of 1000 euros?
```

```
Search for "telefon" in "warszawa" on OLX Poland with prices between 100-500 PLN?
```

**Parameters:**

- `domain` (required): OLX domain ('olx.pt', 'olx.pl', 'olx.bg', 'olx.ro', 'olx.ua')
- `query` (optional): Search term
- `category` (optional): Category filter
- `location` (optional): Location filter
- `minPrice` (optional): Minimum price
- `maxPrice` (optional): Maximum price
- `shippingOnly` (optional) — Set to `true` to return only listings with OLX shipping/delivery. Omit it or use `false` to include both shipped and pickup-only offers.
- `page` (default: 1): Page number
- `limit` (default: 20): Items per page
- `sortBy` (default: 'relevance'): Sort order ('relevance', 'date', 'price-asc', 'price-desc')

For example, call `searchListings` with these arguments to find Mac mini offers with OLX shipping.

```json
{ "domain": "olx.pl", "query": "Mac mini 32-1TB", "shippingOnly": true }
```

### Discover and use category filters

Call `getCategoryFilters` on any supported domain (`olx.pt`, `olx.pl`, `olx.bg`, `olx.ro`, `olx.ua`) with a category ID such as `"1197"` or the category path from the OLX URL. For desktop computers on OLX.pl, use

```json
{
  "domain": "olx.pl",
  "category": "elektronika/komputery/komputery-stacjonarne"
}
```

Use the returned filter keys and option values in `searchListings`. For example, this search looks for used desktops with at least 1 TB of disk space from private sellers within 30 km of Warsaw.

```json
{
  "domain": "olx.pl",
  "category": "elektronika/komputery/komputery-stacjonarne",
  "location": "warszawa",
  "distance": 30,
  "photosOnly": true,
  "condition": "used",
  "sellerType": "private",
  "attributes": { "filter_enum_disksize_desktops": "1tb-and-more" }
}
```

OLX defines options separately for each domain and category. A desktop disk filter may have different keys or ranges from the equivalent laptop filter.

For multiple choices, pass an array of option values. For a numeric filter, pass a pair of strings for the lower and upper bounds, such as `{ "filter_float_milage": ["10000", "50000"] }` for vehicle mileage. Append `:from` or `:to` to the key for a one-sided range. Use `"1"` for a checkbox.

Use `photosOnly` to require photos and `sellerType` for `private` or `business` sellers. Set `distance` in whole kilometres together with a city-level `location` (Portuguese district capitals such as `Lisboa`, `Porto`, `Guarda`, `Coimbra`, `Braga`, `Faro` are automatically mapped to their OLX.pt city slugs when `distance` is set; non-city region/voivodeship slugs on other domains do not support radius filtering). The `condition` filter accepts `new`, `used`, `damaged` or `refurbished` where available. For category- or domain-specific choices such as undamaged cars, use the discovered attribute instead.

Note that OLX pins promoted listings above organic results even when `sortBy` is set — combine `sortBy` (e.g. `price-asc` or `date`) with `excludePromoted: true` when strict ordering matters.

Three filters run on the current OLX results page before the MCP applies `limit`.

- `postedWithin` counts hours since the original publication. Refreshing an old ad doesn't make it new.
- `negotiableOnly: true` keeps offers explicitly marked as negotiable.
- `excludePromoted: true` drops promoted offers.

These filters can leave a short or empty page. Check subsequent pages for more matches.

### Listing Details

Get detailed information about a specific listing from any supported domain:

```
Can you get the details for listing "ABC123" from OLX Portugal?
```

```
Show me details for listing "XYZ789" from OLX Poland including images?
```

**Parameters:**

- `domain` (required): OLX domain ('olx.pt', 'olx.pl', 'olx.bg', 'olx.ro', 'olx.ua')
- `listingId` (required): The ID of the listing
- `includeImages` (default: true): Include the listing's gallery image URLs
- `includeSellerInfo` (default: true): Include seller information

Search results and listing details include `hasShipping` across all supported domains when OLX reports whether OLX shipping/delivery is available. An omitted field means the status is unknown.

Use the `id` from `searchListings` as `listingId` in `getListingDetails`. A prior search is not required: the ID from any OLX listing URL works too (`JK5HG` in `https://www.olx.pt/d/anuncio/...-IDJK5HG.html`). The exceptions are partner listings (such as OTOMOTO or Standvirtual) and cards without an ID in their URL, whose `id` only resolves in the MCP session that returned it.

Listings include additional structured fields when available on the domain.

| Fields | Meaning |
| --- | --- |
| `priceValue`, `currency`, `negotiable` | Numeric asking price, currency code and whether offers are welcome |
| `condition`, `attributes`, `photoCount` | Item condition, category attributes and number of photos |
| `createdAt`, `refreshedAt`, `expiresAt` | Original publication, last refresh and expiry |
| `isBusiness`, `isPromoted` | Business seller and paid promotion flags |
| `sellerMemberSince`, `sellerLastSeen` | Seller account and activity dates |
| `sellerPaidDelivery`, `shippingBasePrice`, `shippingCurrency` | Seller-funded delivery flag, base shipping price before discounts, and currency (e.g. PLN on `olx.pl`, RON on `olx.ro`) |

Listing `attributes` is an array of item properties. For example, an entry may contain `{"key":"brand","value":"trek","label":"Marka","valueLabel":"Trek"}`. The item's condition is reported only as `condition`, not repeated here. Use the filter keys from `getCategoryFilters` for searches because they can differ from the property keys on an offer.

Dates use UTC. OLX may expose delivery pricing only in search results. The base price can differ from the buyer's final checkout charge.

## Development

### Scripts

- `npm run build` - Build the TypeScript project
- `npm run dev` - Run in development mode with hot reload
- `npm start` - Run the built server
- `npm test` - Run tests (when available)
- `npm run verify:live` - Run live 5-domain, `tsx` serialization, and HTTP MCP smoke verification (requires `npm run build` and internet access)
- `npm run clean` - Clean build artifacts

### Releasing

Releases are automated. Pushing a `v*` tag triggers `.github/workflows/release.yml`,
which runs the full CI pipeline, publishes to npm (with provenance), and creates
the GitHub Release:

```bash
npm version patch   # or minor/major; creates the version commit + v-tag
git push origin main --follow-tags
```

Do **not** run `npm publish` manually — CI publishes on the tag push, so a local
publish always fails with "cannot publish over previously published versions".
Verify with `gh run list` (green "Release" run) and `gh release view vX.Y.Z`.

## Troubleshooting

### MCP Inspector

For debugging MCP communication, you can use the MCP Inspector:

```bash
npx @modelcontextprotocol/inspector node dist/index.js
```

## License

MIT License - see LICENSE file for details.
