import json
import ssl
import os
import tempfile
import io
from pathlib import Path
from contextlib import redirect_stdout, redirect_stderr
import unittest
from datetime import datetime, timezone, timedelta
from unittest.mock import patch

import finp_orbit as edge

TOKEN = "example-test-token"
NOW = datetime(2026, 12, 28, 0, 0, tzinfo=timezone.utc)
HEAD = ",".join(edge.COLUMNS) + "\n"


class Response:
    def __init__(self, data=b"{}", status=200, headers=None):
        self.data = data
        self.status = status
        self.headers = {"Content-Type": "application/json", "Content-Length": str(len(data))}
        if headers:
            self.headers.update(headers)

    def getheader(self, name):
        return self.headers.get(name)

    def read1(self, amount):
        out, self.data = self.data[:amount], self.data[amount:]
        return out


class OrbitTest(unittest.TestCase):
    def client(self):
        return edge.Orbit("https://192.168.10.7:9443", TOKEN)

    def test_origin(self):
        self.assertEqual(edge.local_origin("https://10.1.2.3"), ("10.1.2.3", 443))
        self.assertEqual(edge.local_origin("https://[fd12::10]:8443/"), ("fd12::10", 8443))
        self.assertEqual(edge.local_origin("https://172.31.0.8:1"), ("172.31.0.8", 1))
        for value in ("http://10.0.0.1", "https://example.org", "https://127.0.0.1",
                      "https://8.8.8.8", "https://169.254.169.254", "https://100.64.0.1",
                      "https://10.0.0.1:0", "https://10.0.0.1:99999",
                      "https://10.0.0.1@192.168.1.1", "https://10.0.0.1/path",
                      "https://10.0.0.1/?secret=abc", "https://10.0.0.1#",
                      "https://[::ffff:192.168.1.1]", "https://[::1]", "https://[fe80::1]"):
            with self.subTest(value=value), self.assertRaises(edge.EdgeError):
                edge.local_origin(value)

    def test_token_validation(self):
        for token in ("", "abc\r\nOops", "with space", "x"*4097, "é"):
            with self.subTest(token=token[:16]), self.assertRaises(edge.EdgeError):
                edge.bearer(token)
        self.assertEqual(edge.bearer("a.b-c_d"), "a.b-c_d")

    def test_snapshot_requests(self):
        snapshots = [Response(b""), Response(b"Authorized - Pong")]
        snapshots += [Response(json.dumps({"fixture": entity}).encode()) for entity in edge.SETTINGS]
        snapshots += [Response(b'[{"synthetic":true}]'), Response(b"[2,7]")]
        with patch.object(edge.http.client, "HTTPSConnection") as connection:
            cli = connection.return_value
            cli.getresponse.side_effect = snapshots
            result = self.client().snapshot("store-1")
            self.assertEqual(result["schema"], edge.SCHEMA)
            self.assertEqual(result["unavailable"], [2, 7])
            self.assertEqual(set(result["settings"]), set(edge.SETTINGS))
            self.assertNotIn(TOKEN, json.dumps(result))
            calls = cli.request.call_args_list
            self.assertEqual([c.args[1] for c in calls],
                [edge.HEALTH, edge.AUTH] +
                ["/register/v1/Settings?entity=" + ent for ent in edge.SETTINGS] +
                [edge.AVAILABILITY, edge.UNAVAILABLE])
            self.assertTrue(all(c.args[0] == "GET" for c in calls))
            self.assertNotIn("Authorization", calls[0].kwargs["headers"])
            self.assertTrue(all(c.kwargs["headers"]["Authorization"] == "Bearer " + TOKEN for c in calls[1:]))
            reqids = [c.kwargs["headers"]["RequestId"] for c in calls[2:]]
            self.assertEqual(len(set(reqids)), len(reqids))
            self.assertEqual(cli.close.call_count, len(calls))
            self.assertEqual(connection.call_args.args, ("192.168.10.7", 9443))
            ctx = connection.call_args.kwargs["context"]
            self.assertTrue(ctx.check_hostname)
            self.assertEqual(ctx.verify_mode, ssl.CERT_REQUIRED)
            self.assertGreaterEqual(ctx.minimum_version, ssl.TLSVersion.TLSv1_2)

    def test_private_read_only_boundary(self):
        with patch.object(edge.http.client, "HTTPSConnection") as connection:
            for path in ("/register/v1/Order", "/register/v1/Settings", "https://10.0.0.1/",
                         "/register/v1/Settings?entity=Tenders"):
                with self.subTest(path=path), self.assertRaises(edge.EdgeError):
                    self.client()._get(path)
            with self.assertRaises(edge.EdgeError):
                self.client()._get(edge.AVAILABILITY, authenticated=False)
            connection.assert_not_called()

    def test_no_redirect_retry_or_leak(self):
        for status in (301, 302, 401, 503):
            with self.subTest(status=status), patch.object(edge.http.client, "HTTPSConnection") as connection:
                cli = connection.return_value
                cli.getresponse.return_value = Response(TOKEN.encode(), status=status, headers={"Location": "https://example.org"})
                with self.assertRaises(edge.EdgeError) as error:
                    self.client().probe()
                self.assertIn(str(status), str(error.exception))
                self.assertNotIn(TOKEN, str(error.exception))
                self.assertEqual(cli.request.call_count, 1)
                cli.close.assert_called_once()

    def test_size_type_and_json_fail_closed(self):
        for response in (
            Response(b"{}", headers={"Content-Length": str(edge.MAX_BODY+1)}),
            Response(b"{}", headers={"Content-Length": "bogus"}),
            Response(b"{}", headers={"Content-Length": "3"}),
            Response(b"{}", headers={"Content-Encoding": "gzip"}),
            Response(b"<html>", headers={"Content-Type": "text/html"}),
            Response(b'{"a":1,"a":2}'),
            Response(b'{"x":NaN}'),
            Response(b'{"x":1e999}'),
            Response(json.dumps({"unexpected":TOKEN}).encode()),
            Response(b"not-json"),
            Response(b"23"),
            Response(b"x"*(edge.MAX_BODY+1), headers={"Content-Length": None}),
        ):
            with self.subTest(length=len(response.data)), patch.object(edge.http.client, "HTTPSConnection") as connection:
                connection.return_value.getresponse.return_value = response
                with self.assertRaises(edge.EdgeError):
                    self.client()._get(edge.UNAVAILABLE)
                connection.return_value.close.assert_called_once()

    def test_tls_error_sanitized(self):
        with patch.object(edge.http.client, "HTTPSConnection") as connection:
            connection.return_value.request.side_effect = ssl.SSLCertVerificationError(TOKEN)
            with self.assertRaises(edge.EdgeError) as error:
                self.client().probe()
            self.assertNotIn(TOKEN, str(error.exception))
            connection.return_value.close.assert_called_once()


class ReviewedMenuTest(unittest.TestCase):
    def snapshot(self):
        return {"schema": edge.SCHEMA, "locationId": "store-1",
                "capturedAt": NOW.isoformat(), "unavailable": [2],
                "settings": {"raw": "not-for-Cookie"}, "availability": {}}

    def test_cookie_export_exact_contract(self):
        manifest = HEAD + "1,Classic Burger,burger|classic,799,true,false\n2,Fries,,199,true,false\n3,Combo,,999,true,true\n"
        menu, disabled = edge.reviewed_menu(self.snapshot(), manifest, "Store 1", NOW)
        self.assertEqual(menu, {"locationId":"store-1", "locationName":"Store 1", "items":[
            {"id":"1","name":"Classic Burger","aliases":["burger","classic"],"priceCents":799,"active":True,"requiresModifiers":False},
            {"id":"2","name":"Fries","aliases":[],"priceCents":199,"active":False,"requiresModifiers":False},
            {"id":"3","name":"Combo","aliases":[],"priceCents":999,"active":True,"requiresModifiers":True},
        ]})
        self.assertEqual(disabled, 1)
        self.assertNotIn("not-for-Cookie", json.dumps(menu))

    def test_invalid_or_unknown_values(self):
        rows = [
            "1,Burger,,599,true,\n", "1,Burger,,599,yes,false\n",
            "1,Burger,,5.99,true,false\n", "1,Burger,,100001,true,false\n",
            "0,Burger,,599,true,false\n", "1,Burger,|burger,599,true,false\n",
            "1,<script>,,599,true,false\n", "1,Burger,,599,true,false,extra\n",
            "1, Burger,,599,true,false\n", "1,Burger ,,599,true,false\n",
            "1,.Burger,,599,true,false\n", "1,Burger, alias,599,true,false\n",
            "1,Burger,,599,true,false\n1,Burger,,123,true,true\n", ""
        ]
        for row in rows:
            with self.subTest(row=row), self.assertRaises(edge.EdgeError):
                edge.reviewed_menu(self.snapshot(), HEAD + row, "Store 1", NOW)
        many = HEAD + "".join("%d,Item %d,,100,true,false\n" % (n,n) for n in range(1,102))
        with self.assertRaises(edge.EdgeError):
            edge.reviewed_menu(self.snapshot(), many, "Store 1", NOW)

    def test_cookie_text_and_request_limits(self):
        long_aliases = "|".join("Alias %02d " % n + "X"*69 for n in range(12))
        rows = "".join("%d,Item %d,%s,100,true,false\n" % (n,n,long_aliases) for n in range(1,101))
        with self.assertRaisesRegex(edge.EdgeError, "Cookie import size limit"):
            edge.reviewed_menu(self.snapshot(), HEAD + rows, "Store 1", NOW)
        with self.assertRaises(edge.EdgeError):
            edge.reviewed_menu(self.snapshot(), HEAD + "1,Burger,,599,true,false\n", "Store 1 ", NOW)

    def test_stale_unknown_and_wrong_network_export(self):
        invalid = [
            {"schema":"other"}, {"unavailable":{"ids":[2]}},
            {"unavailable":["2"]}, {"unavailable":[True]}, {"unavailable":[0]},
            {"capturedAt":(NOW-timedelta(minutes=16)).isoformat()},
            {"capturedAt":(NOW+timedelta(minutes=1)).isoformat()},
            {"capturedAt":"2026-01-01T12:00:00"}, {"locationId":"a/b"}
        ]
        for overrides in invalid:
            with self.subTest(overrides=overrides), self.assertRaises(edge.EdgeError):
                edge.reviewed_menu({**self.snapshot(), **overrides}, HEAD + "1,Burger,,599,true,false\n", "Store 1", NOW)

class CliExportTest(unittest.TestCase):
    def test_snapshot_review_import_and_no_overwrite(self):
        # Exercise the actual CLI argument parser and file I/O, mocking only
        # the terminal connection's response boundary.
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            snapshot, reviewed, output = root/"raw.json", root/"reviewed.csv", root/"cookie.json"
            reviewed.write_text(HEAD + "2,Fries,,299,true,false\n", encoding="utf-8")
            responses = [Response(b""), Response(b"Authorized - Pong")]
            responses += [Response(b"{}") for _ in edge.SETTINGS]
            responses += [Response(b"[]"), Response(b"[2]")]
            args = ["snapshot","--origin","https://10.0.0.2","--location-id","store-1","--output",str(snapshot)]
            with patch.dict(os.environ, {"FINP_ORBIT_TOKEN": TOKEN}), \
                 patch.object(edge.http.client, "HTTPSConnection") as connection, redirect_stdout(io.StringIO()):
                connection.return_value.getresponse.side_effect = responses
                self.assertEqual(edge.main(args), 0)
            self.assertNotIn(TOKEN, snapshot.read_text())
            if os.name == "posix":
                self.assertEqual(snapshot.stat().st_mode & 0o777, 0o600)
            args = ["cookie-menu","--snapshot",str(snapshot),"--reviewed-csv",str(reviewed),
                    "--location-name","Store 1","--confirm-reviewed","--output",str(output)]
            with redirect_stdout(io.StringIO()):
                self.assertEqual(edge.main(args), 0)
            result = output.read_bytes()
            obj = json.loads(result)
            self.assertFalse(obj["items"][0]["active"])
            with redirect_stderr(io.StringIO()):
                self.assertEqual(edge.main(args), 1)
            self.assertEqual(output.read_bytes(), result)


if __name__ == "__main__":
    unittest.main()
