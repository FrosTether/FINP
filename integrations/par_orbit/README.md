# FINP PAR Orbit read-only edge connector

This Python 3.10+ standard-library tool runs on a computer **inside an authorized
restaurant LAN**, not in the Cookie browser or a cloud Worker. It checks PAR
Orbit health and bearer-token authentication, exports menu settings and item
availability, and then makes a Cookie owner's menu import from deliberately
reviewed rows. It does not launch a server, scan the network, make an order,
take a payment, or request a delivery.

Official interface: [PAR POS In-Store API (Orbit)](https://developers.partech.com/docs/parpos-cloud-apis/instore).
The store administrator must confirm the terminal address, port and authorized,
time-limited bearer token with PAR; the adapter does not provision one. Use only
an account authorized for these reads. Production access and terminal
compatibility are not verified by the tests here.

## 1. Check the authorized terminal

From the FINP checkout, use your store's actual private IP (example only):

```sh
python3 integrations/par_orbit/finp_orbit.py probe \
  --origin https://192.168.10.7:9443
```

The local terminal prompts for the token without echo; alternatively inject
`FINP_ORBIT_TOKEN` from a local secret manager. Never put a token in a command
argument, shell history, GitHub, a browser, the Cookie AI conversation or this
repository. For a PAR-provided private CA, supply `--ca-file /path/to/store-ca.pem`
to both probe and snapshot. TLS certificate and hostname/IP checks always
remain enabled. Use a certificate valid for the configured terminal IP.

The endpoint must be HTTPS and a literal RFC1918 IPv4 or IPv6 unique-local
address; the tool does not accept hostnames, public IPs, loopback, credentials in
URLs, non-root paths, redirects, proxy settings, or arbitrary requests. Socket
operations have an 8-second inactivity timeout, response bodies a 16-second
budget (plus any current socket read) and a 1 MiB cap per endpoint.
Only the documented GET endpoints below are exposed:

- `/v1/Health` (without bearer authentication).
- `/v1/Ping/testauth` (bearer authentication).
- `/register/v1/Settings?entity=Items` and the same endpoint for
  `Menus`, `PriceChanges`, `ModifierGroups`, `Options`.
- `/register/v1/ItemAvailability` and
  `/register/v1/ItemAvailability/unavailable`.

Register calls carry a unique RequestId for tracing. There is no retry or
redirection, no order/payment endpoint, and no auth elevation. Fail closed on
unexpected responses. The source token is never recorded in the export
(providers should not return credentials in the allowlisted settings).

## 2. Save a private menu snapshot

```sh
python3 integrations/par_orbit/finp_orbit.py snapshot \
  --origin https://192.168.10.7:9443 \
  --location-id store-1 --output orbit-raw.json
```

The new raw file is bounded (8 MiB), labeled `finp.orbit.raw-menu.v1` and
created exclusively (0600 on POSIX; no overwrite). Keep it on the authorized
store computer. It may include proprietary menu/pricing/configuration data;
**do not upload this raw file**, put it in Git or share it with AI services.
The adapter does not query customer, employee, payment, or order-history data.
No source host/token is stored in the export. It is not a live price quote
and not atomic with register changes.

## 3. Review menu rows before importing into Cookie

PAR's public Orbit guide documents Settings entity names and the list of
unavailable item IDs but not the exact Settings response schema. Instead of
guessing IDs, prices, modifier rules or availability from an unknown register
version, the first implementation requires a restaurant manager to check the
raw snapshot against the register, then create a UTF-8 CSV. Example only:

```csv
id,name,aliases,priceCents,active,requiresModifiers
101,Classic Burger,burger|classic,799,true,false
102,Fries,,249,true,false
103,Combo,,1199,true,true
```

Use actual PAR catalog IDs, prices in whole USD cents, plus explicit
`true`/`false` availability and required-modifier values. Do not assume an
unknown modifier flag is false. If the item cannot be safely represented
(e.g. variable price or mandatory modifiers), keep it inactive or flag
required modifiers for staff review. Aliases are optional, separated by
`|`; 100 items maximum, 12 aliases per item, conservative ASCII item names and aliases (length 1–80,
first character a letter/digit, with no leading or trailing whitespace). The
normalized file and its upload envelope are bounded to Cookie\x27s 65,000-character
editor and 65,536-byte request limits. Take a fresh snapshot and run:

```sh
python3 integrations/par_orbit/finp_orbit.py cookie-menu \
  --snapshot orbit-raw.json --reviewed-csv reviewed.csv \
  --location-name "My restaurant" --confirm-reviewed \
  --output cookie-menu.json
```

The snapshot must be less than 15 minutes old. The documented unavailable-ID
list must be recognized as a flat list of positive integer IDs, otherwise
the adapter refuses to export; register response variants need verification
before adding support. It forces explicitly unavailable reviewed items inactive.
It does not assume that all other items are available. Manual review supplies
all catalog/price/modifier values and is not equivalent to automatic sync.
This does not cryptographically verify reviewed IDs/prices against raw Settings;
only the recognized unavailable-ID list is checked automatically.

The normalized file is the exact Cookie FINP owner-import structure:

```json
{"locationId":"store-1","locationName":"My restaurant","items":[{"id":"101","name":"Classic Burger","aliases":["burger","classic"],"priceCents":799,"active":true,"requiresModifiers":false}]}
```

Only this reviewed subset may be imported into the proposed authenticated
Cookie restaurant panel (separate FrostAIGPT change; no automatic network upload).
The panel must continue to treat prices as estimates until a fresh, authorized
POS calculation and operator review are implemented. If availability, pricing,
allergies or product options are unclear, staff must check the register.
Do not import menu JSON from unauthorized locations. No live provider access,
order submission, delivery or payment is implemented here.

## Verification

```sh
cd integrations/par_orbit
python3 -m unittest -v test_finp_orbit.py
```

Synthetic fixtures exercise the exact documented GET paths, TLS settings,
private address enforcement, token scope, HTTP failures/no redirects, JSON
length/shape validation, immutable menu export shape, stale and unknown
availability, and explicit flags. Actual register certificates, response
schema, permissions, pricing, and real restaurant operation remain unverified.
Existing Cook Free demonstration stays unchanged; no connection to production
is made by CI.
