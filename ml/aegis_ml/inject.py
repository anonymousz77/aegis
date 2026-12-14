"""Place generated credentials into realistic code context (positives).

Two placement modes:

* **OSS context** (default 70%): a real file from a repository of the same
  split (from `files.parquet`) gets one new line, in that file's language,
  that assigns or passes the credential; inserted at a random line with the
  indentation of the following line. 90% of hosts are non-test paths.
* **Templates** (30%): a small synthetic config/source file of one of 12 kinds
  (.env, docker-compose, Kubernetes manifest, settings.py, appsettings.json,
  …) with benign distractor values. Template kinds are partitioned between
  splits, so test-split templates are kinds the model never saw in training.

The identifier in front of the credential follows a fixed mix: 60%
credential-like (`STRIPE_SECRET_KEY`, `authToken`, `db_password`), 25%
neutral (`value`, `cfg`, `DEFAULT`) and 15% none (a call argument, list
element or header value). Each placement records the exact character span of
the secret, which the featurize service turns into labels.
"""

from __future__ import annotations

import random
import re
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import PurePosixPath

from aegis_ml.generators.formats import Format, Secret
from aegis_ml.generators.primitives import HEX_LOWER, digits, rand, uuid4

IDENT_MIX = (("credential", 0.60), ("neutral", 0.25), ("none", 0.15))

# Vendor words used to build realistic identifiers (e.g. STRIPE_SECRET_KEY).
VENDOR_WORD = {
    "aws": ["aws", "amazon", "s3", "iam"],
    "vcs": ["github", "gh", "gitlab", "bitbucket", "git"],
    "chat": ["slack", "discord", "telegram", "bot", "webhook"],
    "payments": ["stripe", "square", "shopify", "braintree", "razorpay", "payment"],
    "google": ["google", "gcp", "firebase", "gmaps", "fcm"],
    "ai": ["openai", "anthropic", "hf", "huggingface", "cohere", "llm", "groq", "mistral"],
    "messaging": ["sendgrid", "twilio", "mailgun", "mailchimp", "postmark", "smtp", "sms", "mail"],
    "devops": [
        "npm",
        "pypi",
        "docker",
        "vault",
        "tfc",
        "do",
        "datadog",
        "dd",
        "sentry",
        "linear",
        "grafana",
        "heroku",
        "cf",
    ],
    "generic": ["app", "db", "admin", "service", "jwt", "session", "api", "redis", "django", "secret"],
    "novel": ["vendor", "partner", "acme", "platform", "provider", "client", "upstream", "billing", "crm", "cdn"],
}
CREDENTIAL_SUFFIX = [
    "api_key",
    "apikey",
    "secret_key",
    "secret",
    "token",
    "access_token",
    "auth_token",
    "key",
    "password",
    "pass",
    "pwd",
    "client_secret",
    "private_key",
    "credentials",
    "bearer",
    "access_key",
    "app_key",
    "signing_secret",
    "webhook_secret",
    "session_key",
]
NEUTRAL_IDENTS = [
    "value",
    "val",
    "data",
    "s",
    "x",
    "cfg",
    "setting",
    "DEFAULT",
    "opt",
    "param",
    "arg",
    "item",
    "entry",
    "raw",
    "result",
    "res",
    "str1",
    "v",
    "text",
    "payload",
    "header",
    "input",
    "prop",
    "field",
    "constant",
]
# A URL that carries a password is called a URL; few names say that it holds a credential.
URL_SUFFIX = ["url", "uri", "dsn", "connection_string", "conn_str", "endpoint", "connection"]
URL_WORDS = [
    "database",
    "db",
    "redis",
    "broker",
    "mongo",
    "postgres",
    "mysql",
    "amqp",
    "cache",
    "celery_broker",
    "proxy",
]
PASSWORD_SUFFIX = ["password", "passwd", "pwd", "pass", "secret", "passphrase", "db_password", "admin_password"]


def choose_ident_kind(rng: random.Random) -> str:
    r = rng.random()
    acc = 0.0
    for kind, p in IDENT_MIX:
        acc += p
        if r < acc:
            return kind
    return IDENT_MIX[-1][0]


_WORD = re.compile(r"[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+")


def _words_to_case(words: list[str], style: str) -> str:
    words = [w for part in words for w in _WORD.findall(part)]
    if style == "upper_snake":
        return "_".join(w.upper() for w in words)
    if style == "snake":
        return "_".join(w.lower() for w in words)
    if style == "camel":
        return words[0].lower() + "".join(w.capitalize() for w in words[1:])
    if style == "pascal":
        return "".join(w.capitalize() for w in words)
    return "-".join(w.lower() for w in words)  # kebab


def make_identifier(rng: random.Random, fmt: Format, kind: str, style: str) -> str:
    if kind == "neutral":
        base = rng.choice(NEUTRAL_IDENTS)
        if rng.random() < 0.3:
            base = f"{base}{rng.randint(1, 9)}"
        return _words_to_case([base], style) if base != "DEFAULT" else base
    if fmt.kind == "url":
        return _words_to_case([rng.choice(URL_WORDS), rng.choice(URL_SUFFIX)], style)
    family = fmt.family if fmt.family in VENDOR_WORD else "novel"
    suffix = rng.choice(PASSWORD_SUFFIX if fmt.kind == "password" else CREDENTIAL_SUFFIX)
    words = [suffix] if rng.random() < 0.25 else [rng.choice(VENDOR_WORD[family]), suffix]
    return _words_to_case(words, style)


@dataclass
class Placement:
    """A snippet (one or more lines) and the secret's span inside it."""

    text: str
    start: int
    end: int


def _place(template: str, secret: Secret) -> Placement:
    """`template` contains exactly one `{v}`; returns text with the secret span."""
    i = template.index("{v}")
    text = template[:i] + secret.value + template[i + 3 :]
    return Placement(text, i + secret.start, i + secret.end)


LANG_OF_EXT = {
    ".py": "py",
    ".pyi": "py",
    ".js": "js",
    ".jsx": "js",
    ".mjs": "js",
    ".cjs": "js",
    ".ts": "js",
    ".tsx": "js",
    ".vue": "js",
    ".svelte": "js",
    ".go": "go",
    ".java": "java",
    ".scala": "java",
    ".kt": "kotlin",
    ".kts": "kotlin",
    ".rb": "ruby",
    ".erb": "ruby",
    ".rake": "ruby",
    ".php": "php",
    ".cs": "cs",
    ".rs": "rust",
    ".c": "c",
    ".cc": "c",
    ".cpp": "c",
    ".h": "c",
    ".hpp": "c",
    ".sh": "sh",
    ".bash": "sh",
    ".ps1": "sh",
    ".yml": "yaml",
    ".yaml": "yaml",
    ".json": "json",
    ".toml": "toml",
    ".ini": "toml",
    ".cfg": "toml",
    ".conf": "toml",
    ".properties": "properties",
    ".tf": "hcl",
    ".tfvars": "hcl",
    ".hcl": "hcl",
    ".xml": "xml",
    ".csproj": "xml",
    ".html": "xml",
    ".md": "doc",
    ".mdx": "doc",
    ".rst": "doc",
    ".txt": "doc",
    ".env": "env",
}
STYLE_OF_LANG = {
    "py": ["snake", "upper_snake"],
    "js": ["camel", "upper_snake"],
    "go": ["camel", "pascal"],
    "java": ["camel", "upper_snake"],
    "kotlin": ["camel", "upper_snake"],
    "ruby": ["snake", "upper_snake"],
    "php": ["snake", "camel", "upper_snake"],
    "cs": ["pascal", "camel"],
    "rust": ["snake", "upper_snake"],
    "c": ["snake", "upper_snake"],
    "sh": ["upper_snake"],
    "yaml": ["snake", "camel", "upper_snake"],
    "json": ["camel", "snake"],
    "toml": ["snake"],
    "properties": ["snake", "kebab"],
    "hcl": ["snake"],
    "xml": ["camel", "pascal"],
    "doc": ["upper_snake"],
    "env": ["upper_snake"],
}

# Line templates per language: (with identifier, without identifier). `{i}` is
# the identifier, `{v}` the value. Quote style varies by template.
WITH_IDENT: dict[str, list[str]] = {
    "py": [
        '{i} = "{v}"',
        "{i} = '{v}'",
        'os.environ.setdefault("{I}", "{v}")',
        '{i}: str = "{v}"',
        'config["{i}"] = "{v}"',
        'settings = {{"{i}": "{v}"}}',
        'client = Client({i}="{v}")',
    ],
    "js": [
        'const {i} = "{v}";',
        "let {i} = '{v}';",
        "{i}: '{v}',",
        "const {i} = process.env.{I} || '{v}';",
        'export const {i} = "{v}";',
        "this.{i} = `{v}`;",
        'config.{i} = "{v}";',
    ],
    "go": ['{i} := "{v}"', 'const {i} = "{v}"', 'var {i} = "{v}"', '{i}: "{v}",', 'os.Setenv("{I}", "{v}")'],
    "java": [
        'private static final String {i} = "{v}";',
        'String {i} = "{v}";',
        'props.setProperty("{i}", "{v}");',
        'public static final String {I} = "{v}";',
    ],
    "kotlin": ['val {i} = "{v}"', 'const val {I} = "{v}"', 'private val {i}: String = "{v}"'],
    "ruby": ["{i} = '{v}'", '{I} = "{v}"', 'config.{i} = "{v}"', 'ENV.fetch("{I}", "{v}")', "{i}: '{v}',"],
    "php": ["${i} = '{v}';", "define('{I}', '{v}');", "'{i}' => '{v}',", 'private ${i} = "{v}";'],
    "cs": [
        'private const string {i} = "{v}";',
        'var {i} = "{v}";',
        'public static readonly string {i} = "{v}";',
        '["{i}"] = "{v}",',
    ],
    "rust": ['let {i} = "{v}";', 'const {I}: &str = "{v}";', 'static {I}: &str = "{v}";'],
    "c": [
        '#define {I} "{v}"',
        'static const char *{i} = "{v}";',
        'std::string {i} = "{v}";',
        'const char {i}[] = "{v}";',
    ],
    "sh": ['export {I}="{v}"', "{I}='{v}'", "export {I}={v}", '{I}="{v}"'],
    "yaml": ["{i}: {v}", '{i}: "{v}"', "{i}: '{v}'", "  - {I}={v}", '- name: {I}\n  value: "{v}"'],
    "json": ['"{i}": "{v}",', '"{i}":"{v}"'],
    "toml": ['{i} = "{v}"', "{i} = '{v}'", "{i}={v}", "{i}: {v}"],
    "properties": ["{i}={v}", "{i} = {v}", "{i}: {v}"],
    "hcl": ['{i} = "{v}"', '  {i} = "{v}"'],
    "xml": ['<add key="{i}" value="{v}" />', "<{i}>{v}</{i}>", '<property name="{i}" value="{v}"/>'],
    "doc": ["export {I}={v}", "{I}={v}", "`{I}={v}`"],
    "env": ["{I}={v}", '{I}="{v}"', "{I}='{v}'", "export {I}={v}"],
}
NO_IDENT: dict[str, list[str]] = {
    "py": [
        'client = Client("{v}")',
        'headers = {{"Authorization": "Bearer {v}"}}',
        'connect("{v}")',
        'keys = ["{v}"]',
        'requests.get(url, auth=("api", "{v}"))',
    ],
    "js": [
        "init('{v}');",
        'headers: {{ Authorization: "Bearer {v}" }},',
        'new Client("{v}")',
        "fetch(url, {{ headers: {{ 'x-api-key': '{v}' }} }});",
        "connect(`{v}`)",
    ],
    "go": ['client := NewClient("{v}")', 'req.Header.Set("Authorization", "Bearer {v}")', 'auth("{v}")'],
    "java": [
        'conn.setRequestProperty("Authorization", "Bearer {v}");',
        'Client client = new Client("{v}");',
        'login("{v}");',
    ],
    "kotlin": ['val client = Client("{v}")', 'header("Authorization", "Bearer {v}")'],
    "ruby": ["Client.new('{v}')", 'req["Authorization"] = "Bearer {v}"', "connect('{v}')"],
    "php": ["$client = new Client('{v}');", "curl_setopt($ch, CURLOPT_HTTPHEADER, ['Authorization: Bearer {v}']);"],
    "cs": ['var client = new Client("{v}");', 'request.Headers.Add("Authorization", "Bearer {v}");'],
    "rust": ['let client = Client::new("{v}");', '.header("Authorization", "Bearer {v}")'],
    "c": ['init_client("{v}");', 'curl_easy_setopt(curl, CURLOPT_USERPWD, "{v}");'],
    "sh": [
        'curl -H "Authorization: Bearer {v}" "$API_URL"',
        "login --token {v}",
        'echo "{v}" | docker login --password-stdin',
    ],
    "yaml": ["- {v}", "token: {v}", 'args: ["--token", "{v}"]'],
    "json": ['["{v}"]', '"{v}",'],
    "toml": ['keys = ["{v}"]'],
    "properties": ["auth={v}"],
    "hcl": ['  token = "{v}"'],
    "xml": ["<value>{v}</value>"],
    "doc": ["curl -H 'Authorization: Bearer {v}' https://api.example.com"],
    "env": ["{v}"],
}


def snippet(rng: random.Random, lang: str, fmt: Format, secret: Secret) -> tuple[Placement, str]:
    """Builds one placement line for `lang`; returns (placement, identifier kind)."""
    kind = choose_ident_kind(rng)
    if kind == "none":
        template = rng.choice(NO_IDENT[lang])
    else:
        style = rng.choice(STYLE_OF_LANG[lang])
        ident = make_identifier(rng, fmt, kind, style)
        upper = _words_to_case([ident], "upper_snake") if not ident.isupper() else ident
        template = rng.choice(WITH_IDENT[lang]).replace("{I}", upper).replace("{i}", ident)
    template = template.replace("{{", "{").replace("}}", "}")
    return _place(template, secret), kind


# ----------------------------------------------------------------------------- OSS host files
def insert_into_file(rng: random.Random, text: str, ext: str, fmt: Format, secret: Secret) -> tuple[str, int, int, str]:
    lang = LANG_OF_EXT.get(ext, "env")
    placement, kind = snippet(rng, lang, fmt, secret)
    lines = text.split("\n")
    at = rng.randint(0, len(lines))
    indent_src = lines[at] if at < len(lines) else (lines[-1] if lines else "")
    indent = re.match(r"[ \t]*", indent_src).group(0) if lang not in ("env", "properties", "doc") else ""  # type: ignore[union-attr]
    snippet_lines = placement.text.split("\n")
    block = "\n".join(indent + ln for ln in snippet_lines)
    prefix = "\n".join(lines[:at])
    head = prefix + ("\n" if at > 0 else "")
    new_text = head + block + "\n" + "\n".join(lines[at:])
    # offset of the secret: the head, plus the indent of each snippet line up to the secret's line
    line_of_secret = placement.text.count("\n", 0, placement.start)
    offset = len(head) + len(indent) * (line_of_secret + 1)
    return new_text, offset + placement.start, offset + placement.end, kind


# ----------------------------------------------------------------------------- templates
def _benign(rng: random.Random) -> dict[str, str]:
    return {
        "host": rng.choice(["localhost", "0.0.0.0", "db.internal", "api.example.com", "10.0.3.17"]),
        "port": str(rng.choice([80, 443, 3000, 5432, 6379, 8080, 8443, 9200])),
        "region": rng.choice(["us-east-1", "eu-west-1", "ap-south-1", "us-central1"]),
        "version": f"{rng.randint(0, 9)}.{rng.randint(0, 30)}.{rng.randint(0, 99)}",
        "uuid": uuid4(rng),
        "sha": rand(rng, HEX_LOWER, 40),
        "digest": "sha256:" + rand(rng, HEX_LOWER, 64),
        "user": rng.choice(["admin", "app", "deploy", "ci", "service"]),
        "bucket": rng.choice(["assets", "uploads", "backups", "logs"]) + "-" + digits(rng, 4),
        "timeout": str(rng.choice([5, 10, 30, 60, 120])),
        "image": rng.choice(["nginx", "postgres", "redis", "node", "python"])
        + ":"
        + rng.choice(["1.25", "16", "7", "20-alpine", "3.12-slim"]),
    }


def _tpl_env(rng: random.Random, ident: str, b: dict[str, str]) -> tuple[str, str]:
    lines = [
        f"APP_ENV={rng.choice(['production', 'staging', 'development'])}",
        f"HOST={b['host']}",
        f"PORT={b['port']}",
        f"AWS_REGION={b['region']}",
        f"RELEASE_SHA={b['sha']}",
        f"{ident}={{v}}",
        f"REQUEST_TIMEOUT={b['timeout']}",
    ]
    rng.shuffle(lines)
    return ".env" if rng.random() < 0.6 else ".env.production", "\n".join(lines) + "\n"


def _tpl_compose(rng: random.Random, ident: str, b: dict[str, str]) -> tuple[str, str]:
    return "docker-compose.yml", (
        "services:\n  app:\n"
        f'    image: {b["image"]}\n    ports:\n      - "{b["port"]}:{b["port"]}"\n    environment:\n'
        f"      - NODE_ENV=production\n      - {ident}={{v}}\n      - DB_HOST={b['host']}\n"
        f'    labels:\n      build.sha: "{b["sha"]}"\n'
    )


def _tpl_k8s(rng: random.Random, ident: str, b: dict[str, str]) -> tuple[str, str]:
    return "deploy/app.yaml", (
        "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: api\n  labels:\n"
        f'    app.kubernetes.io/version: "{b["version"]}"\nspec:\n  template:\n    spec:\n      containers:\n'
        f"        - name: api\n          image: registry.example.com/api@{b['digest']}\n          env:\n"
        f'            - name: {ident}\n              value: "{{v}}"\n            - name: REGION\n              value: {b["region"]}\n'
    )


def _tpl_settings_py(rng: random.Random, ident: str, b: dict[str, str]) -> tuple[str, str]:
    return "config/settings.py", (
        "import os\n\n"
        f'DEBUG = False\nALLOWED_HOSTS = ["{b["host"]}"]\nBUILD_ID = "{b["uuid"]}"\n'
        f'{ident} = "{{v}}"\nCACHE_TIMEOUT = {b["timeout"]}\n'
    )


def _tpl_appsettings(rng: random.Random, ident: str, b: dict[str, str]) -> tuple[str, str]:
    return "appsettings.Production.json", (
        '{\n  "Logging": { "LogLevel": { "Default": "Warning" } },\n'
        f'  "InstanceId": "{b["uuid"]}",\n  "{ident}": "{{v}}",\n  "Port": {b["port"]}\n}}\n'
    )


def _tpl_properties(rng: random.Random, ident: str, b: dict[str, str]) -> tuple[str, str]:
    return "src/main/resources/application.properties", (
        f"server.port={b['port']}\nspring.datasource.url=jdbc:postgresql://{b['host']}:5432/app\n"
        f"spring.datasource.username={b['user']}\n{ident}={{v}}\nbuild.commit={b['sha']}\n"
    )


def _tpl_tfvars(rng: random.Random, ident: str, b: dict[str, str]) -> tuple[str, str]:
    return "terraform.tfvars", (
        f'region      = "{b["region"]}"\nbucket_name = "{b["bucket"]}"\n{ident} = "{{v}}"\n'
        f'ami_id      = "ami-{rand(rng, HEX_LOWER, 17)}"\n'
    )


def _tpl_npmrc(rng: random.Random, ident: str, b: dict[str, str]) -> tuple[str, str]:
    return ".npmrc", "registry=https://registry.npmjs.org/\n//registry.npmjs.org/:_authToken={v}\nsave-exact=true\n"


def _tpl_workflow(rng: random.Random, ident: str, b: dict[str, str]) -> tuple[str, str]:
    return ".github/workflows/deploy.yml", (
        "name: deploy\non: [push]\njobs:\n  deploy:\n    runs-on: ubuntu-latest\n    env:\n"
        f"      {ident}: {{v}}\n      AWS_REGION: {b['region']}\n    steps:\n"
        f"      - uses: actions/checkout@{b['sha']}\n      - run: ./scripts/deploy.sh\n"
    )


def _tpl_dockerfile(rng: random.Random, ident: str, b: dict[str, str]) -> tuple[str, str]:
    return "Dockerfile", (
        f'FROM {b["image"]}\nWORKDIR /app\nENV PORT={b["port"]}\nENV {ident}={{v}}\nCOPY . .\nCMD ["node", "server.js"]\n'
    )


def _tpl_config_toml(rng: random.Random, ident: str, b: dict[str, str]) -> tuple[str, str]:
    return "config.toml", (
        f'[server]\nhost = "{b["host"]}"\nport = {b["port"]}\n\n[auth]\n{ident} = "{{v}}"\nsession_id = "{b["uuid"]}"\n'
    )


def _tpl_js_config(rng: random.Random, ident: str, b: dict[str, str]) -> tuple[str, str]:
    return "src/config.js", (
        "module.exports = {\n"
        f"  port: {b['port']},\n  region: '{b['region']}',\n  {ident}: '{{v}}',\n  buildId: '{b['uuid']}',\n}}\n"
    )


TEMPLATES = {
    "env": (_tpl_env, "upper_snake"),
    "compose": (_tpl_compose, "upper_snake"),
    "k8s": (_tpl_k8s, "upper_snake"),
    "settings_py": (_tpl_settings_py, "upper_snake"),
    "appsettings": (_tpl_appsettings, "pascal"),
    "properties": (_tpl_properties, "kebab"),
    "tfvars": (_tpl_tfvars, "snake"),
    "npmrc": (_tpl_npmrc, "snake"),
    "workflow": (_tpl_workflow, "upper_snake"),
    "dockerfile": (_tpl_dockerfile, "upper_snake"),
    "config_toml": (_tpl_config_toml, "snake"),
    "js_config": (_tpl_js_config, "camel"),
}
# Template kinds held out per split: test and val templates are never trained on.
TEMPLATE_SPLIT = {
    "env": "train",
    "compose": "train",
    "settings_py": "train",
    "appsettings": "train",
    "tfvars": "train",
    "workflow": "train",
    "js_config": "train",
    "dockerfile": "train",
    "k8s": "val",
    "npmrc": "val",
    "properties": "test",
    "config_toml": "test",
}


def render_template(rng: random.Random, name: str, fmt: Format, secret: Secret) -> tuple[str, str, int, int, str]:
    fn, style = TEMPLATES[name]
    kind = choose_ident_kind(rng)
    if kind == "none":
        kind = "neutral"  # templates are key/value files: there is always a key
    ident = make_identifier(rng, fmt, kind, style)
    path, body = fn(rng, ident, _benign(rng))
    # Escape literal braces from the template body before placing {v}.
    i = body.index("{v}")
    text = body[:i] + secret.value + body[i + 3 :]
    return path, text, i + secret.start, i + secret.end, kind


def host_path_is_test(path: str) -> bool:
    p = PurePosixPath(path.lower())
    parts = set(p.parts)
    return bool(
        parts & {"test", "tests", "__tests__", "spec", "specs", "testdata", "fixtures", "__fixtures__"}
    ) or bool(re.search(r"(^|[._-])(test|spec)s?([._-]|$)", p.name))


def add_siblings(
    rng: random.Random, text: str, start: int, end: int, gen: Callable[[random.Random], str], count: int
) -> tuple[str, int, int]:
    """Repeat the line holding text[start:end] `count` times with fresh values.

    Real configs often hold several keys of one kind. Without such files the
    look-alike features would teach the model that a token with twins is never
    a secret. Returns the new text and the (possibly shifted) original span."""
    if "\n" in text[start:end]:
        return text, start, end
    ls = text.rfind("\n", 0, start) + 1
    le = text.find("\n", end)
    le = len(text) if le == -1 else le
    line, col = text[ls:le], start - ls
    clones = [line[:col] + gen(rng) + line[col + end - start :] for _ in range(count)]
    before = rng.randint(0, count)
    head = "".join(c + "\n" for c in clones[:before])
    tail = "".join("\n" + c for c in clones[before:])
    return text[:ls] + head + line + tail + text[le:], start + len(head), end + len(head)
