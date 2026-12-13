"""Provider credential formats, grouped into provider families.

Every generator produces a *synthetic* value with the published shape of a real
credential (prefix, length, charset, separators and, where the format has one,
a valid checksum). None of them is a working credential. Values are generated
at runtime from seeds and never committed (ADR-0012).

The family grouping is what leave-one-family-out (LOFO) evaluation holds out:
a family is a set of formats a scanner author would typically add together, so
holding one out approximates "a provider the model has never seen".
"""

from __future__ import annotations

import json
import random
from collections.abc import Callable
from dataclasses import dataclass
from urllib.parse import quote

from aegis_ml.generators.primitives import (
    ALNUM,
    BASE32,
    BASE62,
    BASE64,
    BASE64URL,
    HEX_LOWER,
    LETTERS,
    LOWER,
    UPPER,
    b64,
    checksummed_token,
    digits,
    rand,
    random_bytes,
    uuid4,
)


@dataclass(frozen=True)
class Secret:
    """A generated value and the character span inside it that is the secret.

    For most formats the whole value is the secret. For URL-shaped credentials
    (webhook URLs, connection strings) the span is the credential component."""

    value: str
    start: int
    end: int

    @staticmethod
    def whole(value: str) -> Secret:
        return Secret(value, 0, len(value))

    @property
    def secret(self) -> str:
        return self.value[self.start : self.end]


@dataclass(frozen=True)
class Format:
    name: str
    family: str
    gen: Callable[[random.Random], Secret]
    #  "token": machine-generated credential; "password": human-chosen secret
    kind: str = "token"
    note: str = ""


FORMATS: list[Format] = []


def fmt(
    name: str, family: str, *, kind: str = "token", note: str = ""
) -> Callable[[Callable[[random.Random], str | Secret]], None]:
    def register(fn: Callable[[random.Random], str | Secret]) -> None:
        def gen(rng: random.Random) -> Secret:
            out = fn(rng)
            return out if isinstance(out, Secret) else Secret.whole(out)

        FORMATS.append(Format(name=name, family=family, gen=gen, kind=kind, note=note))

    return register


def _span(prefix: str, secret: str, suffix: str = "") -> Secret:
    return Secret(prefix + secret + suffix, len(prefix), len(prefix) + len(secret))


# --------------------------------------------------------------------------- aws
@fmt("aws_access_key_id", "aws")
def _aws_akid(rng: random.Random) -> str:
    return rng.choice(["AKIA", "AKIA", "AKIA", "ASIA"]) + rand(rng, BASE32, 16)


@fmt("aws_secret_access_key", "aws")
def _aws_secret(rng: random.Random) -> str:
    return rand(rng, BASE64, 40)


@fmt("aws_session_token", "aws", note="base64 of a binary blob; real tokens are often longer than 512 chars")
def _aws_session(rng: random.Random) -> str:
    head = rng.choice(["IQoJb3JpZ2luX2Vj", "FwoGZXIvYXdzE"])
    return head + b64(random_bytes(rng, rng.randint(260, 360)))[: rng.randint(300, 480)]


@fmt("aws_mws_auth_token", "aws", note="UUID-shaped: indistinguishable from a UUID without context")
def _aws_mws(rng: random.Random) -> str:
    return "amzn.mws." + uuid4(rng)


# --------------------------------------------------------------------------- vcs (GitHub, GitLab, Bitbucket)
for _prefix, _name in [
    ("ghp_", "github_pat"),
    ("gho_", "github_oauth"),
    ("ghu_", "github_user_to_server"),
    ("ghs_", "github_server_to_server"),
    ("ghr_", "github_refresh"),
]:

    def _gh(rng: random.Random, _p: str = _prefix) -> str:
        return checksummed_token(rng, _p)

    fmt(_name, "vcs", note="CRC32 checksum, base62")(_gh)


@fmt("github_fine_grained_pat", "vcs")
def _gh_fg(rng: random.Random) -> str:
    return "github_pat_" + rand(rng, ALNUM, 22) + "_" + rand(rng, ALNUM, 59)


@fmt("gitlab_pat", "vcs")
def _gl_pat(rng: random.Random) -> str:
    return "glpat-" + rand(rng, BASE64URL, 20)


@fmt("gitlab_runner_token", "vcs")
def _gl_runner(rng: random.Random) -> str:
    return "glrt-" + rand(rng, BASE64URL, 20)


@fmt("bitbucket_app_password", "vcs")
def _bb(rng: random.Random) -> str:
    return "ATBB" + rand(rng, ALNUM, 32)


# --------------------------------------------------------------------------- chat (Slack, Discord, Telegram)
@fmt("slack_bot_token", "chat")
def _slack_bot(rng: random.Random) -> str:
    return f"xoxb-{digits(rng, rng.randint(10, 13))}-{digits(rng, rng.randint(10, 13))}-{rand(rng, ALNUM, 24)}"


@fmt("slack_user_token", "chat")
def _slack_user(rng: random.Random) -> str:
    return "xoxp-" + "-".join(digits(rng, rng.randint(10, 13)) for _ in range(3)) + "-" + rand(rng, HEX_LOWER, 32)


@fmt("slack_app_token", "chat")
def _slack_app(rng: random.Random) -> str:
    return f"xapp-1-A{rand(rng, UPPER + '0123456789', 10)}-{digits(rng, 13)}-{rand(rng, HEX_LOWER, 64)}"


@fmt("slack_webhook_url", "chat", note="secret span = the T…/B…/… path")
def _slack_hook(rng: random.Random) -> Secret:
    path = f"T{rand(rng, UPPER + '0123456789', 10)}/B{rand(rng, UPPER + '0123456789', 10)}/{rand(rng, ALNUM, 24)}"
    return _span("https://hooks.slack.com/services/", path)


@fmt("discord_bot_token", "chat")
def _discord(rng: random.Random) -> str:
    user_id = digits(rng, rng.randint(17, 19))
    return f"{b64(user_id.encode(), pad=False)}.{rand(rng, BASE64URL, 6)}.{rand(rng, BASE64URL, rng.choice([27, 38]))}"


@fmt("discord_webhook_url", "chat", note="secret span = the webhook token")
def _discord_hook(rng: random.Random) -> Secret:
    return _span(f"https://discord.com/api/webhooks/{digits(rng, 18)}/", rand(rng, BASE64URL, 68))


@fmt("telegram_bot_token", "chat")
def _telegram(rng: random.Random) -> str:
    return f"{digits(rng, rng.randint(8, 10))}:AA{rand(rng, BASE64URL, 33)}"


# --------------------------------------------------------------------------- payments
@fmt("stripe_secret_key", "payments")
def _stripe(rng: random.Random) -> str:
    return rng.choice(["sk_live_", "rk_live_", "sk_test_"]) + rand(rng, ALNUM, rng.choice([24, 99]))


@fmt("stripe_webhook_secret", "payments")
def _stripe_wh(rng: random.Random) -> str:
    return "whsec_" + rand(rng, ALNUM, 32)


@fmt("square_access_token", "payments")
def _square(rng: random.Random) -> str:
    return "EAAA" + rand(rng, BASE64URL, 60)


@fmt("square_oauth_secret", "payments")
def _square_oauth(rng: random.Random) -> str:
    return "sq0csp-" + rand(rng, BASE64URL, 43)


@fmt("shopify_access_token", "payments")
def _shopify(rng: random.Random) -> str:
    return rng.choice(["shpat_", "shpca_", "shppa_", "shpss_"]) + rand(rng, HEX_LOWER, 32)


@fmt("braintree_access_token", "payments")
def _braintree(rng: random.Random) -> str:
    return f"access_token$production${rand(rng, LOWER + '0123456789', 16)}${rand(rng, HEX_LOWER, 32)}"


@fmt("razorpay_key_secret", "payments", note="prefixless 24-char alnum secret")
def _razorpay(rng: random.Random) -> str:
    return rand(rng, ALNUM, 24)


# --------------------------------------------------------------------------- google
@fmt("google_api_key", "google")
def _gapi(rng: random.Random) -> str:
    return "AIza" + rand(rng, BASE64URL, 35)


@fmt("google_oauth_client_secret", "google")
def _goauth(rng: random.Random) -> str:
    return "GOCSPX-" + rand(rng, BASE64URL, 28)


@fmt("google_oauth_refresh_token", "google")
def _grefresh(rng: random.Random) -> str:
    return "1//0" + rand(rng, BASE64URL, rng.randint(60, 100))


@fmt("google_oauth_access_token", "google")
def _gaccess(rng: random.Random) -> str:
    return "ya29." + rand(rng, BASE64URL, rng.randint(100, 160))


@fmt("firebase_cloud_messaging_key", "google")
def _fcm(rng: random.Random) -> str:
    return f"AAAA{rand(rng, ALNUM, 7)}:APA91b{rand(rng, BASE64URL, 134)}"


# --------------------------------------------------------------------------- ai (model providers)
@fmt("openai_api_key", "ai")
def _openai(rng: random.Random) -> str:
    if rng.random() < 0.5:
        return "sk-" + rand(rng, ALNUM, 20) + "T3BlbkFJ" + rand(rng, ALNUM, 20)
    return "sk-proj-" + rand(rng, BASE64URL, 74) + "T3BlbkFJ" + rand(rng, BASE64URL, 74)


@fmt("anthropic_api_key", "ai")
def _anthropic(rng: random.Random) -> str:
    return "sk-ant-api03-" + rand(rng, BASE64URL, 93) + "AA"


@fmt("huggingface_token", "ai")
def _hf(rng: random.Random) -> str:
    return "hf_" + rand(rng, LETTERS, 34)


@fmt("replicate_api_token", "ai")
def _replicate(rng: random.Random) -> str:
    return "r8_" + rand(rng, ALNUM, 37)


@fmt("groq_api_key", "ai")
def _groq(rng: random.Random) -> str:
    return "gsk_" + rand(rng, ALNUM, 52)


@fmt("cohere_api_key", "ai", note="prefixless 40-char alnum")
def _cohere(rng: random.Random) -> str:
    return rand(rng, ALNUM, 40)


@fmt("mistral_api_key", "ai", note="prefixless 32-char alnum")
def _mistral(rng: random.Random) -> str:
    return rand(rng, ALNUM, 32)


# --------------------------------------------------------------------------- messaging (email / SMS)
@fmt("sendgrid_api_key", "messaging")
def _sendgrid(rng: random.Random) -> str:
    return f"SG.{rand(rng, BASE64URL, 22)}.{rand(rng, BASE64URL, 43)}"


@fmt("twilio_api_key", "messaging")
def _twilio_key(rng: random.Random) -> str:
    return "SK" + rand(rng, HEX_LOWER, 32)


@fmt("twilio_auth_token", "messaging", note="prefixless 32 hex: same shape as an MD5 digest")
def _twilio_auth(rng: random.Random) -> str:
    return rand(rng, HEX_LOWER, 32)


@fmt("mailgun_api_key", "messaging")
def _mailgun(rng: random.Random) -> str:
    if rng.random() < 0.5:
        return "key-" + rand(rng, HEX_LOWER, 32)
    return f"{rand(rng, HEX_LOWER, 32)}-{rand(rng, HEX_LOWER, 8)}-{rand(rng, HEX_LOWER, 8)}"


@fmt("mailchimp_api_key", "messaging")
def _mailchimp(rng: random.Random) -> str:
    return f"{rand(rng, HEX_LOWER, 32)}-us{rng.randint(1, 21)}"


@fmt("postmark_server_token", "messaging", note="UUID-shaped: indistinguishable from a UUID without context")
def _postmark(rng: random.Random) -> str:
    return uuid4(rng)


@fmt("brevo_api_key", "messaging")
def _brevo(rng: random.Random) -> str:
    return f"xkeysib-{rand(rng, HEX_LOWER, 64)}-{rand(rng, ALNUM, 16)}"


# --------------------------------------------------------------------------- devops (registries, CI, infra, observability)
@fmt("npm_access_token", "devops", note="CRC32 checksum, base62")
def _npm(rng: random.Random) -> str:
    return checksummed_token(rng, "npm_")


@fmt("pypi_upload_token", "devops")
def _pypi(rng: random.Random) -> str:
    return "pypi-AgEIcHlwaS5vcmc" + b64(random_bytes(rng, rng.randint(60, 110)), url=True, pad=False)


@fmt("dockerhub_pat", "devops")
def _docker(rng: random.Random) -> str:
    return "dckr_pat_" + rand(rng, BASE64URL, 27)


@fmt("hashicorp_vault_token", "devops")
def _vault(rng: random.Random) -> str:
    return "hvs." + rand(rng, BASE62, rng.choice([24, 91]))


@fmt("terraform_cloud_token", "devops")
def _tfc(rng: random.Random) -> str:
    return f"{rand(rng, ALNUM, 14)}.atlasv1.{rand(rng, ALNUM, 67)}"


@fmt("digitalocean_pat", "devops")
def _do(rng: random.Random) -> str:
    return "dop_v1_" + rand(rng, HEX_LOWER, 64)


@fmt("datadog_api_key", "devops", note="prefixless 32 hex")
def _dd_api(rng: random.Random) -> str:
    return rand(rng, HEX_LOWER, 32)


@fmt("datadog_app_key", "devops", note="prefixless 40 hex: same shape as a SHA-1 digest")
def _dd_app(rng: random.Random) -> str:
    return rand(rng, HEX_LOWER, 40)


@fmt("linear_api_key", "devops")
def _linear(rng: random.Random) -> str:
    return "lin_api_" + rand(rng, ALNUM, 40)


@fmt("sentry_user_token", "devops")
def _sentry(rng: random.Random) -> str:
    return "sntryu_" + rand(rng, HEX_LOWER, 64)


@fmt("new_relic_user_key", "devops")
def _newrelic(rng: random.Random) -> str:
    return "NRAK-" + rand(rng, UPPER + "0123456789", 27)


@fmt("doppler_service_token", "devops")
def _doppler(rng: random.Random) -> str:
    return f"dp.st.{rng.choice(['dev', 'stg', 'prd'])}.{rand(rng, ALNUM, 40)}"


@fmt("cloudflare_api_token", "devops", note="prefixless 40-char base64url")
def _cf(rng: random.Random) -> str:
    return rand(rng, BASE64URL, 40)


@fmt("grafana_service_account_token", "devops")
def _grafana(rng: random.Random) -> str:
    return f"glsa_{rand(rng, ALNUM, 32)}_{rand(rng, HEX_LOWER, 8)}"


@fmt("heroku_api_key", "devops")
def _heroku(rng: random.Random) -> str:
    return "HRKU-" + rand(rng, BASE64URL, 60)


# --------------------------------------------------------------------------- generic (no vendor)
_DJANGO_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789!@#$%^&*(-_=+)"
_WORDS = [
    "amber",
    "anchor",
    "apple",
    "arrow",
    "aspen",
    "autumn",
    "badger",
    "basil",
    "beacon",
    "birch",
    "bison",
    "bloom",
    "bramble",
    "breeze",
    "cactus",
    "canyon",
    "cedar",
    "cinder",
    "clover",
    "cobalt",
    "comet",
    "copper",
    "coral",
    "cosmos",
    "crane",
    "crimson",
    "dawn",
    "delta",
    "denim",
    "drift",
    "ember",
    "falcon",
    "fern",
    "fjord",
    "flint",
    "forest",
    "garnet",
    "glacier",
    "granite",
    "harbor",
    "hazel",
    "heron",
    "indigo",
    "iris",
    "ivory",
    "jasper",
    "juniper",
    "kelp",
    "lagoon",
    "lantern",
    "lemon",
    "lilac",
    "lotus",
    "lunar",
    "maple",
    "marble",
    "meadow",
    "mesa",
    "mint",
    "monarch",
    "moss",
    "nectar",
    "nova",
    "oak",
    "ocean",
    "olive",
    "onyx",
    "orbit",
    "orchid",
    "otter",
    "pebble",
    "pepper",
    "pine",
    "plum",
    "prairie",
    "quartz",
    "raven",
    "reef",
    "river",
    "robin",
    "saffron",
    "sage",
    "sierra",
    "slate",
    "sparrow",
    "spruce",
    "storm",
    "summit",
    "thistle",
    "thunder",
    "topaz",
    "tundra",
    "velvet",
    "violet",
    "walnut",
    "willow",
    "zephyr",
]


@fmt(
    "password_strong",
    "generic",
    kind="password",
    note="random printable; candidate only behind a credential identifier",
)
def _pw_strong(rng: random.Random) -> str:
    alphabet = ALNUM + "!@#%^&*-_=+?.~"
    return rand(rng, alphabet, rng.randint(10, 24))


def _pw_human_value(rng: random.Random) -> str:
    w = rng.choice(_WORDS)
    w = w.capitalize() if rng.random() < 0.6 else w
    return w + str(rng.randint(1, 9999)) + rng.choice(["!", "@", "#", "$", "", "?", "*"]) + rng.choice(_WORDS)


@fmt("password_human", "generic", kind="password", note="word + digits + symbol, low entropy")
def _pw_human(rng: random.Random) -> str:
    return _pw_human_value(rng)


@fmt("passphrase", "generic", kind="password")
def _passphrase(rng: random.Random) -> str:
    sep = rng.choice(["-", "_", "."])
    return sep.join(rng.sample(_WORDS, rng.randint(3, 5))) + sep + str(rng.randint(10, 999))


@fmt("base64_secret", "generic", note="e.g. JWT signing secret, Rails master key")
def _b64_secret(rng: random.Random) -> str:
    return b64(random_bytes(rng, rng.choice([24, 32, 48, 64])), url=rng.random() < 0.3)


@fmt("hex_secret", "generic", note="e.g. os.urandom(32).hex(); same shape as a hash digest")
def _hex_secret(rng: random.Random) -> str:
    return rand(rng, HEX_LOWER, rng.choice([32, 48, 64]))


@fmt("django_secret_key", "generic")
def _django(rng: random.Random) -> str:
    return rand(rng, _DJANGO_CHARS, 50)


@fmt("jwt_token", "generic")
def _jwt(rng: random.Random) -> str:
    alg = rng.choice(["HS256", "RS256", "HS512", "ES256"])
    header = b64(json.dumps({"alg": alg, "typ": "JWT"}, separators=(",", ":")).encode(), url=True, pad=False)
    claims: dict[str, int | str] = {
        "sub": digits(rng, rng.randint(6, 12)),
        "iat": rng.randint(1_600_000_000, 1_800_000_000),
    }
    if rng.random() < 0.5:
        claims["name"] = rng.choice(_WORDS).capitalize()
    if rng.random() < 0.5:
        claims["exp"] = int(claims["iat"]) + rng.choice([3600, 86400, 604800])
    payload = b64(json.dumps(claims, separators=(",", ":")).encode(), url=True, pad=False)
    sig_len = {"HS256": 32, "HS512": 64, "RS256": 256, "ES256": 64}[alg]
    return f"{header}.{payload}.{b64(random_bytes(rng, sig_len), url=True, pad=False)}"


@fmt("basic_auth_header", "generic", note="base64(user:password) after 'Basic '")
def _basic(rng: random.Random) -> str:
    user = rng.choice(_WORDS) + str(rng.randint(1, 99))
    pw = rand(rng, ALNUM + "!@#%", rng.randint(10, 20))
    return b64(f"{user}:{pw}".encode())


# Symbols that may stand in the password of a URL as they are; others are percent-encoded.
_URL_SAFE = "!$&*+=-_.~"
_URL_HOSTS = ["db", "prod-db", "cache", "mq", "pg", "mongo", "redis", "broker", "ftp", "proxy"]
_URL_DOMAINS = [".internal", ".rds.amazonaws.com", ".cluster.local", ".acme.io", ".corp.net", ".svc", "-1.prod", ""]
_URL_LOCAL_HOSTS = ["localhost", "127.0.0.1", "0.0.0.0", "db", "host.docker.internal"]
_URL_TAILS = {
    "postgres": [":5432/app", "/app?sslmode=require", "/main"],
    "postgresql": [":5432/app", "/orders", ":5433/main?sslmode=disable"],
    "postgresql+psycopg2": [":5432/app", "/main"],
    "mysql": [":3306/main", "/shop?charset=utf8mb4"],
    "mysql+pymysql": [":3306/main", "/shop"],
    "mariadb": [":3306/main"],
    "mongodb": [":27017/admin", "/app?authSource=admin"],
    "mongodb+srv": ["/admin?retryWrites=true", "/app"],
    "redis": [":6379/0", "/1", ""],
    "rediss": [":6380/0", ""],
    "amqp": [":5672/", "/vhost", ""],
    "amqps": [":5671/", "/vhost"],
    "https": ["/simple/", "/repo.git", "/api/v1", ""],
    "http": [":3128", ":9200", ""],
    "ftp": ["/backup", ""],
    "smtp": [":587", ":25"],
    "sftp": [":22/upload", ""],
}


def _url_password(rng: random.Random) -> str:
    r = rng.random()
    if r < 0.55:
        return rand(rng, ALNUM, rng.randint(10, 28))
    if r < 0.70:
        return rand(rng, ALNUM + _URL_SAFE, rng.randint(10, 24))
    if r < 0.80:
        return rand(rng, HEX_LOWER, rng.choice([16, 24, 32, 40]))
    pw = _pw_human_value(rng) if r < 0.95 else rand(rng, ALNUM + "!@#%^&*", rng.randint(10, 20))
    # "@" has to be escaped, and sometimes is not.
    return quote(pw, safe=_URL_SAFE + ("@" if rng.random() < 0.3 else ""))


@fmt("database_url_password", "generic", kind="url", note="secret span = the password inside a connection URL")
def _db_url(rng: random.Random) -> Secret:
    # Databases and queues most of the time, other services with a login in the URL now and then.
    scheme = rng.choice(
        [s for s in _URL_TAILS for _ in range(1 if s in ("https", "http", "ftp", "smtp", "sftp") else 2)]
    )
    user = rng.choice(["app", "admin", "svc", "api", "root", "deploy", "postgres", "", rng.choice(_WORDS)])
    if scheme not in ("redis", "rediss") and not user:
        user = "service_" + rng.choice(_WORDS)
    if rng.random() < 0.15:
        host = rng.choice(_URL_LOCAL_HOSTS)
    else:
        host = rng.choice([*_URL_HOSTS, rng.choice(_WORDS)]) + rng.choice(_URL_DOMAINS)
    return _span(f"{scheme}://{user}:", _url_password(rng), f"@{host}{rng.choice(_URL_TAILS[scheme])}")


FORMATS_BY_NAME = {f.name: f for f in FORMATS}
FAMILIES = sorted({f.family for f in FORMATS})


def formats_in(family: str) -> list[Format]:
    return [f for f in FORMATS if f.family == family]
