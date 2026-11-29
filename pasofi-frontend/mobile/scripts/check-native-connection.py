"""Read-only live native protocol check, without a session or payment input."""
import argparse
import json
import urllib.error
import urllib.parse
import urllib.request


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, response, code, message, headers, target):
        return None


def check(origin):
    parsed = urllib.parse.urlsplit(origin)
    if (parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password
            or parsed.port or parsed.path or parsed.query or parsed.fragment or origin != "https://" + parsed.hostname):
        raise ValueError("Expected one exact public HTTPS origin without a trailing slash")
    opener = urllib.request.build_opener(NoRedirect())

    def read(path):
        request = urllib.request.Request(origin + path, headers={
            "Origin": origin, "X-PasoFi-Native-Customer": "1", "Accept": "application/json"})
        try:
            response = opener.open(request, timeout=15)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            data = response.read(65537)
            if len(data) > 65536 or "application/json" not in response.headers.get("Content-Type", ""):
                raise ValueError("The native probe did not receive bounded JSON")
            if response.headers.get("Set-Cookie"):
                raise ValueError("An unauthenticated native read unexpectedly set a cookie")
            return response.status, json.loads(data)

    status, capabilities = read("/api/capabilities")
    if status != 200 or capabilities.get("mobileCookies") is not True or capabilities.get("nativeCustomerApiVersion") != 1:
        raise ValueError("Native capabilities do not advertise an enabled protocol version 1")
    status, session = read("/api/session")
    if status != 401 or session.get("error") != "not_authenticated":
        raise ValueError("The native session route did not preserve the fresh guest authentication boundary")
    status, locations = read("/api/sites")
    if status != 200 or not isinstance(locations.get("sites"), list):
        raise ValueError("The native public sites route was unavailable")
    print("Native protocol version 1 enabled; fresh guest session rejected with 401; sites readable; no session cookie issued.")
    print("This is public transport evidence, not authenticated-session, payment or physical-device acceptance.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--origin", required=True)
    args = parser.parse_args()
    try:
        check(args.origin)
    except Exception as error:
        parser.exit(1, "Native connection check failed: " + str(error) + "\n")
