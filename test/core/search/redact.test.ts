import { describe, expect, it } from 'vitest'
import { blankSecrets } from '../../../src/core/search/redact'

const PASSWORD = ['Maple', '42', 'river'].join('')

describe('what enters the search index', () => {
  it.each([`DB_PASSWORD = "${PASSWORD}"`, `db_password: ${PASSWORD}`, `<password>${PASSWORD}</password>`, `postgres://app:${PASSWORD}@db/app`])(
    'is free of a short password in %s',
    (text) => {
      const out = blankSecrets(`a\n${text}\nb`, 'app.txt')
      expect(out).not.toContain('Maple')
      expect(out).toHaveLength(text.length + 4)
      expect(out.split('\n')).toHaveLength(3)
    }
  )

  it.each([
    ['app.ts', 'const password = "abc123"', 'abc123'],
    ['app.ts', 'const dbPassword: string = "correct horse battery"', 'horse'],
    ['app.py', "API_TOKEN = 'quartz'", 'quartz'],
    ['app.json', '{ "password": "quartz" }', 'quartz'],
    ['app.yaml', 'password: correcthorse', 'correcthorse'],
    ['app.ini', 'db.password=correct horse', 'horse'],
    ['deploy.sh', 'export DB_PASSWORD=quartz', 'quartz'],
    ['deploy.sh', 'run --password=quartz --verbose', 'quartz'],
    ['Dockerfile', 'ENV DB_PASSWORD quartz', 'quartz'],
    ['build/Dockerfile.prod', 'ARG DB_PASS=quartz', 'quartz'],
    ['app.py', 'password = b"quartz"', 'quartz'],
    ['app.py', 'password = """quartz"""', 'quartz'],
    ['app.cs', 'var password = @"quartz";', 'quartz'],
    ['compose.yml', 'command: password=quartz', 'quartz'],
    ['compose.yml', 'command: --password=quartz', 'quartz'],
    ['compose.yml', 'command: mysqld --password=quartz', 'quartz'],
    ['app.yaml', 'basicAuth: quartz', 'quartz'],
    ['README.md', 'The password: quartz (please change it)', 'quartz'],
    // Types between the name and the value.
    ['a.rs', 'const DB_PASSWORD: &str = "green quartz";', 'quartz'],
    ['a.rs', "static DB_PASSWORD: &'static str = \"quartz\";", 'quartz'],
    ['a.go', 'var dbPassword string = "quartz"', 'quartz'],
    ['a.go', 'var dbPassword = []byte("quartz")', 'quartz'],
    ['a.c', 'char password[] = "quartz";', 'quartz'],
    ['a.c', 'static const char *password = "quartz";', 'quartz'],
    ['a.c', '#define DB_PASSWORD "quartz"', 'quartz'],
    ['a.java', 'private static final String PASSWORD = "quartz";', 'quartz'],
    ['a.ts', 'password?: string = "quartz"', 'quartz'],
    ['a.ts', 'let password: string | null = "quartz"', 'quartz'],
    ['a.py', 'password: str | None = "quartz"', 'quartz'],
    ['a.py', 'password: Optional[str] = "quartz"', 'quartz'],
    // Values on the next line.
    ['a.yaml', 'db:\n  password: |\n    green quartz\n  user: app', 'quartz'],
    ['a.yaml', 'password: >-\n  green\n\n  quartz', 'quartz'],
    ['a.yaml', 'password:\n  quartz', 'quartz'],
    ['a.ts', 'const password =\n  "green quartz"', 'quartz'],
    ['a.py', 'password = (\n    "green quartz"\n)', 'quartz'],
    ['a.py', 'password = \\\n    "green quartz"', 'quartz'],
    ['a.py', 'password = """\ngreen quartz\n"""', 'quartz'],
    // Quotes inside values without quotes.
    ['a.yaml', "password: don'tquartz1", 'don'],
    ['a.properties', 'password=ab"quartz', 'ab"'],
    ['a.yaml', 'password: quartz=green', 'quartz'],
    // No separator at all.
    ['a.xml', '<password>quartz</password>', 'quartz'],
    ['a.xml', '<db:password type="plain">green quartz</db:password>', 'quartz'],
    ['web.config', '<add key="DbPassword" value="quartz" />', 'quartz'],
    ['a.plist', '<key>Password</key>\n<string>quartz</string>', 'quartz'],
    ['a.sh', 'mysql --password quartz', 'quartz'],
    ['ci.yml', "run: login --token 'green quartz' --quiet", 'quartz'],
    ['a.php', "define('DB_PASSWORD', 'quartz');", 'quartz'],
    ['a.go', 'os.Setenv("DB_PASSWORD", "quartz")', 'quartz'],
    ['a.java', 'config.setPassword("quartz");', 'quartz'],
    ['.env.local', 'PASSWORD=green quartz', 'quartz'],
    // A pass over the text does not skip what an earlier pass had no reason to see.
    ['a.go', 'os.Setenv("API_TOKEN", "quartz")\ntoken := get()\npassword := "green"', 'quartz'],
  ])('is free of a value the detector would not look at, in %s: %s', (file, text, secret) => {
    const out = blankSecrets(text, file)
    expect(out).not.toContain(secret)
    expect(out).toHaveLength(text.length)
  })

  it('takes linear time on hostile text', () => {
    const started = performance.now()
    for (const part of ['a', 'password', 'password=', 'password: a', 'a.', 'password="\\', 'password=\n', '<password>', '--password ', 'password: |\n ', 'password="""', "('password', ", 'password x[']) blankSecrets(part.repeat(1_000_000 / part.length), 'a.yaml')
    expect(performance.now() - started).toBeLessThan(20_000)
  }, 60_000)

  it.each([
    ['docs/login.md', 'Authentication: users sign in with SAML through the company portal'],
    ['docs/login.md', 'Author: Grace Hopper'],
    ['model.yaml', 'max_tokens: 4096'],
    ['model.yaml', 'tokenizer: wordpiece'],
    ['deploy.sh', 'TOKEN=$(get-token)'],
  ])('keeps what only sounds like a credential, in %s: %s', (file, text) => {
    expect(blankSecrets(text, file)).toBe(text)
  })

  it('takes whole blocks, and nothing after them', () => {
    const out = blankSecrets('db:\n  password: |\n    green\n    quartz\n  user: app', 'a.yaml')
    expect(out.split('\n').map((l) => l.trim())).toEqual(['db:', 'password: |', '', '', 'user: app'])
    expect(blankSecrets('password:\n  min_length: 12\n', 'a.yaml')).toBe('password:\n  min_length: 12\n')
  })

  it('keeps the sentence after a credential name in prose', () => {
    expect(blankSecrets('Token: a short string from the portal', 'a.md')).toContain('short string from the portal')
  })

  it('keeps code that only handles a credential', () => {
    const code = 'const token = request.headers.authorization\nif (password === confirmation) save(password)\n'
    expect(blankSecrets(code, 'app.ts')).toBe(code)
    for (const file of ['app.environment.ts', 'app.env.ts', 'environment.py']) expect(blankSecrets('token = getToken(user)', file)).toBe('token = getToken(user)')
    const documented = 'def check(password):\n    """Compares it."""\n'
    expect(blankSecrets(documented, 'app.py')).toBe(documented)
    const fenced = 'Set the token:\n\n```yaml\nname: app\n```\n'
    expect(blankSecrets(fenced, 'a.md')).toBe(fenced)
    const manual = 'login --user=<username> --password=<password>\nThen go on.\n'
    expect(blankSecrets(manual, 'a.md')).toContain('Then go on.')
    const closing = 'log(`token=`, a)\nnext(a)\nlog(`b`)\n'
    expect(blankSecrets(closing, 'a.ts')).toContain('next(a)')
    expect(blankSecrets('validate(password, "strict")', 'app.ts')).toBe('validate(password, "strict")')
  })
})
