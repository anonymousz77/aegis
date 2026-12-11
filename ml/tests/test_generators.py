from __future__ import annotations

import random
import re
import zlib

import pytest

from aegis_ml.generators import FAMILIES, FORMATS, FORMATS_BY_NAME, formats_in, novel_vendor_tokens, sample_spec
from aegis_ml.generators.novel import KNOWN_PREFIXES
from aegis_ml.generators.primitives import (
    BASE62,
    base62_encode,
    checksummed_token,
    crc32_base62,
    uuid4,
    verify_checksummed_token,
)

# Independent shape specifications: the generator must produce values these accept.
SHAPES = {
    "aws_access_key_id": r"(AKIA|ASIA)[A-Z2-7]{16}",
    "aws_secret_access_key": r"[A-Za-z0-9+/]{40}",
    "aws_session_token": r"(IQoJb3JpZ2luX2Vj|FwoGZXIvYXdzE)[A-Za-z0-9+/=]{300,480}",
    "aws_mws_auth_token": r"amzn\.mws\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}",
    "github_pat": r"ghp_[0-9A-Za-z]{36}",
    "github_oauth": r"gho_[0-9A-Za-z]{36}",
    "github_user_to_server": r"ghu_[0-9A-Za-z]{36}",
    "github_server_to_server": r"ghs_[0-9A-Za-z]{36}",
    "github_refresh": r"ghr_[0-9A-Za-z]{36}",
    "github_fine_grained_pat": r"github_pat_[0-9A-Za-z]{22}_[0-9A-Za-z]{59}",
    "gitlab_pat": r"glpat-[0-9A-Za-z_-]{20}",
    "gitlab_runner_token": r"glrt-[0-9A-Za-z_-]{20}",
    "bitbucket_app_password": r"ATBB[0-9A-Za-z]{32}",
    "slack_bot_token": r"xoxb-\d{10,13}-\d{10,13}-[0-9A-Za-z]{24}",
    "slack_user_token": r"xoxp-(\d{10,13}-){3}[0-9a-f]{32}",
    "slack_app_token": r"xapp-1-A[0-9A-Z]{10}-\d{13}-[0-9a-f]{64}",
    "slack_webhook_url": r"https://hooks\.slack\.com/services/T[0-9A-Z]{10}/B[0-9A-Z]{10}/[0-9A-Za-z]{24}",
    "discord_bot_token": r"[A-Za-z0-9]{23,26}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,38}",
    "discord_webhook_url": r"https://discord\.com/api/webhooks/\d{18}/[A-Za-z0-9_-]{68}",
    "telegram_bot_token": r"\d{8,10}:AA[A-Za-z0-9_-]{33}",
    "stripe_secret_key": r"(sk_live_|rk_live_|sk_test_)[0-9A-Za-z]{24,99}",
    "stripe_webhook_secret": r"whsec_[0-9A-Za-z]{32}",
    "square_access_token": r"EAAA[A-Za-z0-9_-]{60}",
    "square_oauth_secret": r"sq0csp-[A-Za-z0-9_-]{43}",
    "shopify_access_token": r"shp(at|ca|pa|ss)_[0-9a-f]{32}",
    "braintree_access_token": r"access_token\$production\$[0-9a-z]{16}\$[0-9a-f]{32}",
    "razorpay_key_secret": r"[0-9A-Za-z]{24}",
    "google_api_key": r"AIza[0-9A-Za-z_-]{35}",
    "google_oauth_client_secret": r"GOCSPX-[0-9A-Za-z_-]{28}",
    "google_oauth_refresh_token": r"1//0[0-9A-Za-z_-]{60,100}",
    "google_oauth_access_token": r"ya29\.[0-9A-Za-z_-]{100,160}",
    "firebase_cloud_messaging_key": r"AAAA[0-9A-Za-z]{7}:APA91b[0-9A-Za-z_-]{134}",
    "openai_api_key": r"sk-([0-9A-Za-z]{20}T3BlbkFJ[0-9A-Za-z]{20}|proj-[0-9A-Za-z_-]{74}T3BlbkFJ[0-9A-Za-z_-]{74})",
    "anthropic_api_key": r"sk-ant-api03-[0-9A-Za-z_-]{93}AA",
    "huggingface_token": r"hf_[A-Za-z]{34}",
    "replicate_api_token": r"r8_[0-9A-Za-z]{37}",
    "groq_api_key": r"gsk_[0-9A-Za-z]{52}",
    "cohere_api_key": r"[0-9A-Za-z]{40}",
    "mistral_api_key": r"[0-9A-Za-z]{32}",
    "sendgrid_api_key": r"SG\.[0-9A-Za-z_-]{22}\.[0-9A-Za-z_-]{43}",
    "twilio_api_key": r"SK[0-9a-f]{32}",
    "twilio_auth_token": r"[0-9a-f]{32}",
    "mailgun_api_key": r"(key-[0-9a-f]{32}|[0-9a-f]{32}-[0-9a-f]{8}-[0-9a-f]{8})",
    "mailchimp_api_key": r"[0-9a-f]{32}-us\d{1,2}",
    "postmark_server_token": r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}",
    "brevo_api_key": r"xkeysib-[0-9a-f]{64}-[0-9A-Za-z]{16}",
    "npm_access_token": r"npm_[0-9A-Za-z]{36}",
    "pypi_upload_token": r"pypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{80,148}",
    "dockerhub_pat": r"dckr_pat_[A-Za-z0-9_-]{27}",
    "hashicorp_vault_token": r"hvs\.[0-9A-Za-z]{24}([0-9A-Za-z]{67})?",
    "terraform_cloud_token": r"[0-9A-Za-z]{14}\.atlasv1\.[0-9A-Za-z]{67}",
    "digitalocean_pat": r"dop_v1_[0-9a-f]{64}",
    "datadog_api_key": r"[0-9a-f]{32}",
    "datadog_app_key": r"[0-9a-f]{40}",
    "linear_api_key": r"lin_api_[0-9A-Za-z]{40}",
    "sentry_user_token": r"sntryu_[0-9a-f]{64}",
    "new_relic_user_key": r"NRAK-[0-9A-Z]{27}",
    "doppler_service_token": r"dp\.st\.(dev|stg|prd)\.[0-9A-Za-z]{40}",
    "cloudflare_api_token": r"[0-9A-Za-z_-]{40}",
    "grafana_service_account_token": r"glsa_[0-9A-Za-z]{32}_[0-9a-f]{8}",
    "heroku_api_key": r"HRKU-[0-9A-Za-z_-]{60}",
    "password_strong": r"[\x21-\x7e]{10,24}",
    "password_human": r"[A-Za-z]+\d{1,4}[!@#$?*]?[a-z]+",
    "passphrase": r"[a-z]+([-_.][a-z]+){2,4}[-_.]\d{2,3}",
    "base64_secret": r"[A-Za-z0-9+/_-]{32,88}={0,2}",
    "hex_secret": r"[0-9a-f]{32}|[0-9a-f]{48}|[0-9a-f]{64}",
    "django_secret_key": r"[a-z0-9!@#$%^&*(\-_=+)]{50}",
    "jwt_token": r"eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+",
    "basic_auth_header": r"[A-Za-z0-9+/]+={0,2}",
    "database_url_password": r"(postgres|postgresql|mysql|mongodb\+srv|redis|amqp)://\w+:[0-9A-Za-z]{12,28}@.+",
}


def test_catalogue_size_and_families() -> None:
    assert len(FORMATS) >= 40
    assert len(FAMILIES) == 9
    assert all(len(formats_in(f)) >= 4 for f in FAMILIES)
    assert len({f.name for f in FORMATS}) == len(FORMATS)


def test_every_format_has_a_shape_spec() -> None:
    assert set(SHAPES) == set(FORMATS_BY_NAME)


@pytest.mark.parametrize("fmt", FORMATS, ids=lambda f: f.name)
def test_format_shape_and_determinism(fmt) -> None:  # type: ignore[no-untyped-def]
    rng = random.Random(1234)
    values = [fmt.gen(rng) for _ in range(200)]
    shape = re.compile(SHAPES[fmt.name])
    for s in values:
        assert shape.fullmatch(s.value), (fmt.name, s.value[:12])
        assert 0 <= s.start < s.end <= len(s.value)
    again = [fmt.gen(random.Random(1234)) for _ in range(1)]
    assert again[0] == values[0]
    assert len({s.value for s in values}) > 190  # random, not constant


def test_span_formats_point_at_the_credential() -> None:
    rng = random.Random(5)
    s = FORMATS_BY_NAME["database_url_password"].gen(rng)
    assert s.value[s.start - 1] == ":" and s.value[s.end] == "@"
    hook = FORMATS_BY_NAME["slack_webhook_url"].gen(rng)
    assert hook.value[: hook.start].endswith("/services/") and hook.secret.startswith("T")


def test_github_and_npm_checksums_are_valid_crc32_base62() -> None:
    rng = random.Random(9)
    for name, prefix in [("github_pat", "ghp_"), ("github_oauth", "gho_"), ("npm_access_token", "npm_")]:
        for _ in range(50):
            tok = FORMATS_BY_NAME[name].gen(rng).value
            assert verify_checksummed_token(tok, prefix)
            body = tok[len(prefix) : -6]
            assert tok[-6:] == base62_encode(zlib.crc32(body.encode()) & 0xFFFFFFFF, 6)
    # a corrupted body fails the checksum
    tok = checksummed_token(random.Random(1), "ghp_")
    bad = tok[:5] + ("A" if tok[5] != "A" else "B") + tok[6:]
    assert not verify_checksummed_token(bad, "ghp_")


def test_base62_encoding() -> None:
    assert base62_encode(0, 6) == "000000"
    assert base62_encode(61, 1) == BASE62[61]
    assert base62_encode(62, 2) == "10"
    assert base62_encode(0xFFFFFFFF, 6) == "4gfFC3"
    with pytest.raises(ValueError):
        base62_encode(62**6, 6)
    assert len(crc32_base62("abc")) == 6


def test_uuid4_is_rfc4122_v4() -> None:
    rng = random.Random(3)
    for _ in range(100):
        u = uuid4(rng)
        assert re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}", u)


def test_novel_vendors_avoid_known_prefixes_and_are_consistent() -> None:
    rng = random.Random(42)
    for _ in range(500):
        spec = sample_spec(rng)
        assert spec.prefix not in KNOWN_PREFIXES
        assert not any(spec.prefix.startswith(k) or k.startswith(spec.prefix) for k in KNOWN_PREFIXES)
    pairs = novel_vendor_tokens(random.Random(1), n_vendors=20, per_vendor=5)
    assert len(pairs) == 100
    for spec, secret in pairs:
        head = (spec.prefix.upper() if spec.upper_prefix else spec.prefix) + spec.sep
        assert secret.value.startswith(head)
        body_chars = len(secret.value) - len(head) - (len(spec.env) + 1 if spec.env else 0)
        expected = spec.body_len + (spec.segments - 1) + (6 if spec.checksum else 0)
        assert body_chars == expected


def test_no_generated_value_is_a_known_documentation_example() -> None:
    rng = random.Random(77)
    examples = {"AKIA" + "IOSFODNN7EXAMPLE", "wJalrXUtnFEMI/K7MDENG/bPxRfiCY" + "EXAMPLEKEY"}
    for fmt in FORMATS:
        for _ in range(20):
            assert fmt.gen(rng).secret not in examples
