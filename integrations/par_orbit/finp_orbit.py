#!/usr/bin/env python3
"""Read-only, store-local PAR Orbit adapter and reviewed Cookie menu exporter."""
import argparse
import csv
import getpass
import http.client
import io
import ipaddress
import json
import math
import os
import re
import ssl
import sys
import uuid
import time
from datetime import datetime, timezone, timedelta
from urllib.parse import urlsplit

MAX_BODY = 1024 * 1024
MAX_SNAPSHOT = 8 * MAX_BODY
MAX_CSV = 128 * 1024
COOKIE_TEXT_LIMIT = 65000
COOKIE_REQUEST_LIMIT = 65536
SETTINGS = ("Items", "Menus", "PriceChanges", "ModifierGroups", "Options")
HEALTH = "/v1/Health"
AUTH = "/v1/Ping/testauth"
AVAILABILITY = "/register/v1/ItemAvailability"
UNAVAILABLE = "/register/v1/ItemAvailability/unavailable"
ID = re.compile(r"[A-Za-z0-9_.:-]{1,100}", re.ASCII)
NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9 .'\x26-]{0,79}", re.ASCII)
V4_RANGES = tuple(ipaddress.ip_network(n) for n in (
    "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"))
V6_RANGE = ipaddress.ip_network("fc00::/7")
ORIGIN = re.compile(r"https://(?:\[[0-9A-Fa-f:]+\]|[0-9.]+)(?:\:[0-9]{1,5})?/?")
SCHEMA = "finp.orbit.raw-menu.v1"
COLUMNS = ("id", "name", "aliases", "priceCents", "active", "requiresModifiers")


class EdgeError(Exception):
    """Public errors intentionally omit credentials, origins and response content."""


def local_origin(value):
    if not isinstance(value, str) or not ORIGIN.fullmatch(value):
        raise EdgeError("Origin must be HTTPS with a literal private LAN IP and optional port.")
    try:
        parts = urlsplit(value)
        addr = ipaddress.ip_address(parts.hostname)
        port = parts.port if parts.port is not None else 443
    except ValueError:
        raise EdgeError("Invalid LAN IP or port.") from None
    if isinstance(addr, ipaddress.IPv4Address):
        allowed = any(addr in network for network in V4_RANGES)
    else:
        allowed = addr in V6_RANGE and addr.ipv4_mapped is None
    if not allowed or not 1 <= port <= 65535:
        raise EdgeError("Only RFC1918 IPv4 or IPv6 unique-local addresses are allowed.")
    return str(addr), port


def bearer(value):
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9._~+/-]{1,4096}={0,2}", value, re.ASCII):
        raise EdgeError("Missing or invalid Orbit bearer token.")
    return value


def strict_json(data):
    def object_pairs(pairs):
        obj = {}
        for key, val in pairs:
            if key in obj:
                raise ValueError("duplicate key")
            obj[key] = val
        return obj

    def no_constant(_):
        raise ValueError("non-finite constant")
    def finite_float(value):
        number = float(value)
        if not math.isfinite(number):
            raise ValueError("non-finite number")
        return number

    try:
        parsed = json.loads(data.decode("utf-8"), object_pairs_hook=object_pairs,
                            parse_constant=no_constant, parse_float=finite_float)
    except (ValueError, UnicodeError, RecursionError):
        raise EdgeError("Invalid or ambiguous JSON in response/export.") from None
    if not isinstance(parsed, (dict, list)):
        raise EdgeError("Expected JSON object or array.")
    return parsed


def tls_context(ca_file=None):
    context = ssl.create_default_context()
    if ca_file:
        try:
            context.load_verify_locations(cafile=ca_file)
        except (OSError, ValueError):
            raise EdgeError("Could not load the operator-provided CA.") from None
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    return context


class Orbit:
    """Fixed read methods; no arbitrary paths, redirects, proxies or POST endpoints."""

    def __init__(self, origin, token, ca_file=None):
        self.host, self.port = local_origin(origin)
        self.token = bearer(token)
        self.context = tls_context(ca_file)

    def _get(self, path, *, authenticated=True, as_json=True):
        permitted = {HEALTH, AUTH, AVAILABILITY, UNAVAILABLE}
        permitted.update("/register/v1/Settings?entity=" + e for e in SETTINGS)
        if path not in permitted or authenticated != (path != HEALTH):
            raise EdgeError("Unsupported endpoint.")
        headers = {"Accept": "application/json" if as_json else "*/*",
                   "Accept-Encoding": "identity", "Connection": "close"}
        if authenticated:
            headers["Authorization"] = "Bearer " + self.token
        if path.startswith("/register/v1/"):
            headers["RequestId"] = str(uuid.uuid4())

        conn = http.client.HTTPSConnection(self.host, self.port, timeout=8, context=self.context)
        try:
            conn.request("GET", path, headers=headers)
            response = conn.getresponse()
            if response.status != 200:
                raise EdgeError("Orbit returned HTTP %d; no retry or redirect was attempted." % response.status)
            encoding = response.getheader("Content-Encoding")
            if encoding and encoding.lower() != "identity":
                raise EdgeError("Compressed response is not accepted.")
            length = response.getheader("Content-Length")
            if length is not None and (not length.isdecimal() or int(length) > MAX_BODY):
                raise EdgeError("Response exceeds the byte limit or has an invalid length.")
            if as_json:
                content_type = (response.getheader("Content-Type") or "").split(";")[0].strip().lower()
                if content_type != "application/json" and not content_type.endswith("+json"):
                    raise EdgeError("Expected JSON, not an HTML or text response.")
            deadline = time.monotonic() + 16
            body = bytearray()
            while len(body) <= MAX_BODY:
                if time.monotonic() > deadline:
                    raise EdgeError("Response body read exceeded time budget.")
                chunk = response.read1(min(65536, MAX_BODY + 1 - len(body)))
                if not chunk:
                    break
                body.extend(chunk)
            if len(body) > MAX_BODY or (length is not None and len(body) != int(length)):
                raise EdgeError("Response exceeded limit or was truncated.")
            if not as_json:
                return None
            parsed = strict_json(bytes(body))
            if self.token in json.dumps(parsed, ensure_ascii=True):
                raise EdgeError("Response unexpectedly contains the authorization token.")
            return parsed
        except EdgeError:
            raise
        except (OSError, http.client.HTTPException, ValueError, RecursionError):
            raise EdgeError("Orbit connection or TLS verification failed; check LAN, certificate, and access.") from None
        finally:
            conn.close()

    def probe(self):
        self._get(HEALTH, authenticated=False, as_json=False)
        self._get(AUTH, as_json=False)
        return {"health": "ok", "authentication": "ok"}

    def snapshot(self, location_id):
        if not isinstance(location_id, str) or not ID.fullmatch(location_id):
            raise EdgeError("Invalid Cookie location ID.")
        self.probe()
        started = datetime.now(timezone.utc)
        settings = {e: self._get("/register/v1/Settings?entity=" + e) for e in SETTINGS}
        availability = self._get(AVAILABILITY)
        unavailable = self._get(UNAVAILABLE)
        return {"schema": SCHEMA, "locationId": location_id,
                "capturedAt": started.isoformat(), "settings": settings,
                "availability": availability, "unavailable": unavailable,
                "notice": "RAW LOCAL EXPORT; not a Cookie menu, not a live price quote."}


def bounded_file(path, limit):
    try:
        with open(path, "rb") as file:
            body = file.read(limit + 1)
    except OSError:
        raise EdgeError("Could not read the specified local file.") from None
    if len(body) > limit:
        raise EdgeError("Input file exceeds the byte limit.")
    return body


def write_json(path, data, limit=MAX_SNAPSHOT):
    try:
        encoded = (json.dumps(data, ensure_ascii=True, allow_nan=False, indent=2) + "\n").encode()
    except (ValueError, RecursionError):
        raise EdgeError("Cannot serialize the export safely.") from None
    if len(encoded) > limit:
        raise EdgeError("Export exceeds the byte limit; nothing was written.")
    fd = None
    try:
        # Exclusive create: do not overwrite an existing file or follow a final symlink.
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "wb") as file:
            fd = None
            file.write(encoded)
            file.flush()
            os.fsync(file.fileno())
    except FileExistsError:
        raise EdgeError("Output file already exists. Choose a new name.") from None
    except OSError:
        if fd is not None:
            os.close(fd)
        raise EdgeError("Could not write export; check and remove any incomplete output.") from None


def flag(value):
    if value == "true":
        return True
    if value == "false":
        return False
    raise EdgeError("active and requiresModifiers must explicitly be true or false.")


def safe_label(value):
    return isinstance(value, str) and NAME.fullmatch(value) is not None and value == value.strip()


def reviewed_menu(snapshot, manifest_text, location_name, now=None):
    """Use manager-reviewed rows; never infer undocumented item/price/modifier fields."""
    if not isinstance(snapshot, dict) or snapshot.get("schema") != SCHEMA:
        raise EdgeError("Not a FINP raw Orbit export.")
    loc = snapshot.get("locationId")
    if not isinstance(loc, str) or not ID.fullmatch(loc):
        raise EdgeError("Invalid location in snapshot.")
    if not safe_label(location_name):
        raise EdgeError("Invalid location name.")
    try:
        captured = datetime.fromisoformat(snapshot["capturedAt"])
        current = now or datetime.now(timezone.utc)
        if captured.tzinfo is None or current - captured > timedelta(minutes=15) or captured > current:
            raise ValueError()
    except (KeyError, TypeError, ValueError):
        raise EdgeError("Capture a fresh snapshot (less than 15 minutes old).") from None

    unavailable = snapshot.get("unavailable")
    # PAR documents a list of IDs, but not a Settings response schema. Reject
    # anything other than a flat positive-integer list; don't guess wrappers.
    if not isinstance(unavailable, list) or any(type(x) is not int or not 1 <= x <= 2**31-1 for x in unavailable):
        raise EdgeError("Unrecognized unavailable-ID response; no Cookie menu was created.")
    unavailable_ids = {str(x) for x in unavailable}
    items = []
    ids = set()
    disabled = 0
    try:
        reader = csv.DictReader(io.StringIO(manifest_text), strict=True)
        if tuple(reader.fieldnames or []) != COLUMNS:
            raise EdgeError("CSV header must be exactly: " + ",".join(COLUMNS))
        for row in reader:
            if len(items) == 100:
                raise EdgeError("Cookie v1 accepts at most 100 reviewed items.")
            if set(row) != set(COLUMNS) or any(not isinstance(v, str) for v in row.values()):
                raise EdgeError("Malformed CSV row.")
            sku = row["id"]
            # Orbit catalog IDs are integers; don't use aliases as SKU IDs.
            if not re.fullmatch(r"[1-9][0-9]{0,9}", sku) or int(sku) > 2**31 - 1 or sku in ids:
                raise EdgeError("Invalid or duplicate PAR catalog ID.")
            ids.add(sku)
            name = row["name"]
            aliases = row["aliases"].split("|") if row["aliases"] else []
            if len(aliases) > 12 or any(not safe_label(v) for v in [name, *aliases]):
                raise EdgeError("Invalid item name or alias list.")
            cents = row["priceCents"]
            if not re.fullmatch(r"(?:0|[1-9][0-9]{0,5})", cents) or int(cents) > 100000:
                raise EdgeError("priceCents must be an integer in 0..100000 (USD).")
            active, required = flag(row["active"]), flag(row["requiresModifiers"])
            if active and sku in unavailable_ids:
                active = False
                disabled += 1
            items.append({"id": sku, "name": name, "aliases": aliases, "priceCents": int(cents),
                          "active": active, "requiresModifiers": required})
    except csv.Error:
        raise EdgeError("Malformed CSV.") from None
    if not items:
        raise EdgeError("No reviewed menu items.")
    # Deliberately exclude raw settings, token, address, and status data.
    menu = {"locationId": loc, "locationName": location_name, "items": items}
    pretty = (json.dumps(menu, ensure_ascii=True, indent=2) + "\n").encode()
    request = json.dumps({"menu": menu, "expectedRevision": "0" * 36},
                         ensure_ascii=True, separators=(",", ":")).encode()
    if len(pretty) > COOKIE_TEXT_LIMIT or len(request) > COOKIE_REQUEST_LIMIT:
        raise EdgeError("Reviewed menu exceeds Cookie import size limit; narrow the reviewed menu.")
    return menu, disabled


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    for name in ("probe", "snapshot"):
        cmd = sub.add_parser(name)
        cmd.add_argument("--origin", required=True, help="Authorized HTTPS LAN terminal IP and optional port.")
        cmd.add_argument("--ca-file", help="Optional store CA certificate; TLS verification remains mandatory.")
        if name == "snapshot":
            cmd.add_argument("--location-id", required=True)
            cmd.add_argument("--output", required=True)
    cmd = sub.add_parser("cookie-menu")
    cmd.add_argument("--snapshot", required=True)
    cmd.add_argument("--reviewed-csv", required=True)
    cmd.add_argument("--location-name", required=True)
    cmd.add_argument("--output", required=True)
    cmd.add_argument("--confirm-reviewed", action="store_true", required=True,
                     help="Confirm a manager checked each ID, price, aliases and modifier flag against register.")
    opts = parser.parse_args(argv)
    try:
        if opts.command in ("probe", "snapshot"):
            # Never accept a token on the command line or display it in output.
            local_origin(opts.origin)
            token = os.environ.get("FINP_ORBIT_TOKEN")
            if not token:
                if not sys.stdin.isatty():
                    raise EdgeError("No token configured; use an authorized local token via environment or interactive console.")
                token = getpass.getpass("Authorized Orbit bearer token: ")
            client = Orbit(opts.origin, token, opts.ca_file)
            if opts.command == "probe":
                client.probe()
                print("Health and authenticated read check passed.")
            else:
                write_json(opts.output, client.snapshot(opts.location_id))
                print("Raw menu/availability export saved locally. Review before use; do not upload the raw file.")
        else:
            snapshot = strict_json(bounded_file(opts.snapshot, MAX_SNAPSHOT))
            try:
                csv_text = bounded_file(opts.reviewed_csv, MAX_CSV).decode("utf-8-sig")
            except UnicodeError:
                raise EdgeError("CSV must be UTF-8.") from None
            menu, disabled = reviewed_menu(snapshot, csv_text, opts.location_name)
            write_json(opts.output, menu, COOKIE_TEXT_LIMIT)
            print("Cookie owner-import menu saved. %d reviewed item(s) marked unavailable by POS snapshot." % disabled)
        return 0
    except EdgeError as error:
        print("FINP Orbit: " + str(error), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
