"""Check the built or deployed public discovery files without notifying search engines."""
import argparse
import re
from pathlib import Path
from urllib.request import HTTPRedirectHandler, build_opener
from xml.etree import ElementTree

ROOT = "https://pasofi.mobile.onesa.eu/"
WEB = Path(__file__).resolve().parents[1]
NS = "{http://www.sitemaps.org/schemas/sitemap/0.9}"


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def check(live=False):
    def read(name):
        if not live:
            return (WEB / "dist" / name).read_text(encoding="utf-8")
        url = ROOT + name
        with build_opener(NoRedirect).open(url, timeout=15) as response:
            if response.status != 200 or response.url != url:
                raise ValueError(f"Unexpected status or redirect for {name}")
            return response.read(65536).decode("utf-8")

    robots = read("robots.txt")
    if robots != (WEB / "public/robots.txt").read_text(encoding="utf-8"):
        raise ValueError("robots.txt does not match this release")
    if "Sitemap: " + ROOT + "sitemap.xml" not in robots.splitlines():
        raise ValueError("Missing canonical sitemap in robots.txt")
    sitemap = ElementTree.fromstring(read("sitemap.xml"))
    locations = [item.text for item in sitemap.iter(NS + "loc")]
    if sitemap.tag != NS + "urlset" or locations != [ROOT]:
        raise ValueError("Only the canonical PasoFi homepage belongs in the sitemap")
    workflow = (WEB.parents[1] / ".github/workflows/indexnow.yml").read_text(encoding="utf-8")
    match = re.search(r'^ +proof_file = "([a-f0-9]{32})\.txt"$', workflow, re.MULTILINE)
    if not match:
        raise ValueError("Cannot identify the IndexNow ownership file")
    key = match.group(1)
    if read(key + ".txt").strip() != key:
        raise ValueError("IndexNow ownership proof does not match its filename")
    print("Verified PasoFi robots.txt, homepage sitemap and IndexNow proof")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--live", action="store_true", help="Check the canonical public site")
    check(parser.parse_args().live)
