"""The owner-approved PasoFi default listing for the protected Android release."""
import hashlib
import json
from pathlib import Path
from urllib.parse import urlsplit

from release import require

PACKAGE = "com.onesa.pasofi"
REPOSITORY = "DruHustle/pasofi"
LANGUAGE = "en-US"
SOURCE = Path(__file__).with_name("play-listing") / LANGUAGE
COPY_DIGEST = "bda9767407d68721f42bac992f4da8d94a0841d3ce924c9b67322f257906d8db"
ASSETS = {
    "icon": (
        ("01-PasoFi-app-icon.png", "03f1708c984e5cda935259d22031a2938e11f80beedb883abb881e59dca259e8"),
    ),
    "featureGraphic": (
        ("02-PasoFi-feature-graphic-draft.png", "3e2435da9fdc50949a059d8dc121b123e20e02683838d7d18f847bc8218ceab3"),
    ),
    "phoneScreenshots": (
        ("03-PasoFi-phone-bundles.png", "98bbb06dc9b91837dd6828ab2f57d65ca5a978465aa0e025b138eb10c3c00c2f"),
        ("04-PasoFi-phone-payment-options.png", "6afb09d2d0504e49ba2b0e40f85dc08b96d4bc25621ceb165c43ca425c2b4f17"),
    ),
}


def verified_bytes(name, digest):
    path = SOURCE / name
    require(path.is_file() and not path.is_symlink() and path.stat().st_size <= 1024 * 1024,
            "An approved Play listing source file is missing or outside its bounds")
    data = path.read_bytes()
    require(hashlib.sha256(data).hexdigest() == digest, "Approved Play listing source digest differs")
    return data


def approved_listing(config):
    require(config.get("repository") == REPOSITORY and config.get("appId") == PACKAGE,
            "Approved Play listing applies only to the existing PasoFi app")
    approved = json.loads(verified_bytes("copy.en-US.json", COPY_DIGEST))
    require(approved["appId"] == PACKAGE and approved["locale"] == LANGUAGE,
            "Approved Play listing package or locale differs")
    listing = {"language": LANGUAGE, "title": approved["appName"], "shortDescription": approved["shortDescription"],
               "fullDescription": approved["fullDescription"]}
    images = {kind: [(digest, verified_bytes(name, digest)) for name, digest in assets]
              for kind, assets in ASSETS.items()}
    return listing, images


def collection(call, url, token, field):
    readback = call("GET", url, token)
    require(isinstance(readback, dict), "Invalid Play listing collection response")
    items = readback.get(field, [])
    require(isinstance(items, list) and all(isinstance(item, dict) for item in items),
            "Invalid Play listing collection items")
    return items


def same_listing(actual, expected):
    return all(actual.get(key) == value for key, value in expected.items()) and not actual.get("video")


def apply_listing(edit_url, token, approved, call):
    listing, images = approved
    listings_url = edit_url + "/listings"
    url = listings_url + "/" + LANGUAGE
    existing = [item for item in collection(call, listings_url, token, "listings")
                if item.get("language") == LANGUAGE]
    require(len(existing) <= 1, "Play returned conflicting default listings")
    verified = bool(existing and same_listing(existing[0], listing))
    if existing and not verified:
        draft = existing[0]
        require(draft.get("title") in ("PasoFi", listing["title"]) and not any(
            draft.get(key) for key in ("shortDescription", "fullDescription", "video")),
            "Play English listing differs from the approved copy or the observed name-only draft")

    expected = {kind: [digest for digest, _ in uploaded] for kind, uploaded in images.items()}
    current = {kind: [item.get("sha256") for item in collection(call, url + "/" + kind, token, "images")]
               for kind in images}
    require(all(current[kind] in ([], expected[kind]) for kind in images),
            "Play English listing has existing images outside the approved set")

    if not verified:
        response = call("PUT", url, token, listing)
        require(same_listing(response, listing), "Play listing update response does not match the approved copy")
    for kind, assets in images.items():
        if not current[kind]:
            media_url = "https://androidpublisher.googleapis.com/upload" + urlsplit(url).path + "/" + kind
            for digest, data in assets:
                response = call("POST", media_url + "?uploadType=media", token, data, "image/png")
                require(response.get("image", {}).get("sha256") == digest,
                        "Play image upload response does not match the approved SHA-256 digest")
        stored = collection(call, url + "/" + kind, token, "images")
        require([item.get("sha256") for item in stored] == expected[kind],
                "Play English listing image readback does not match the approved set")
    require(same_listing(call("GET", url, token), listing),
            "Play English listing readback does not match the approved copy")
    return {"locale": LANGUAGE, "copySha256": COPY_DIGEST, "imageSha256": expected}
