import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { extractCandidates, MAX_CANDIDATES_PER_FILE, MIN_CANDIDATE_LENGTH } from '../../src/core/secrets/candidates'
import { FAKE_GITHUB_PAT, FAKE_HIGH_ENTROPY_TOKEN } from '../helpers/fakeSecrets'

describe('extractCandidates', () => {
  it('proposes quoted tokens with their exact span and quote kind', () => {
    const text = `const a = "${FAKE_GITHUB_PAT}"\nconst b = '${FAKE_HIGH_ENTROPY_TOKEN}'\n`
    const c = extractCandidates(text)
    expect(c.map((x) => x.token)).toEqual([FAKE_GITHUB_PAT, FAKE_HIGH_ENTROPY_TOKEN])
    for (const x of c) expect(text.slice(x.start, x.end)).toBe(x.token)
    expect(c.map((x) => x.quote)).toEqual([1, 2])
    expect(c.every((x) => x.origin === 'string')).toBe(true)
  })

  it('splits quoted strings with spaces (e.g. Authorization headers)', () => {
    const text = `headers = { Authorization: "Bearer ${FAKE_HIGH_ENTROPY_TOKEN}" }`
    const c = extractCandidates(text)
    expect(c.map((x) => x.token)).toContain(FAKE_HIGH_ENTROPY_TOKEN)
  })

  it('proposes bare assignment values (.env, YAML)', () => {
    const text = `API_TOKEN=${FAKE_HIGH_ENTROPY_TOKEN}\nkey: ${FAKE_HIGH_ENTROPY_TOKEN}x\n`
    const c = extractCandidates(text)
    expect(c.filter((x) => x.origin === 'assignment').map((x) => x.token)).toEqual([
      FAKE_HIGH_ENTROPY_TOKEN,
      FAKE_HIGH_ENTROPY_TOKEN + 'x',
    ])
  })

  it('accepts short or symbol-rich values behind a credential identifier, and those that meet password rules anywhere', () => {
    const pw = 'Tr0ub4dor&3!'
    expect(extractCandidates(`db_password = "${pw}"`).map((x) => [x.token, x.origin])).toEqual([[pw, 'keyword']])
    expect(extractCandidates(`DB_PASSWORD=${pw}`).map((x) => [x.token, x.origin])).toEqual([[pw, 'keyword']])
    expect(extractCandidates(`greeting = "${pw}"`).map((x) => [x.token, x.origin])).toEqual([[pw, 'string']])
    expect(extractCandidates(`GREETING=${pw}`).map((x) => [x.token, x.origin])).toEqual([[pw, 'assignment']])
    const human = ['storm', '1840', '@prairie'].join('')
    expect(extractCandidates(`arg: ${human}`).map((x) => x.token)).toEqual([human])
    for (const other of ['hello w0rld!', 'good-morning!', 'typescript@5.4.2', 'demo@^1.0.0', 'lib-a@>=2.3.4', 'user1@example.com', '/docs/a%20b1', 'wait(100)!']) {
      expect(extractCandidates(`greeting = "${other}"`), other).toEqual([])
    }
    expect(extractCandidates(`password = "short"`)).toEqual([])
  })

  it('reads the password of a URL up to the last @ before the host', () => {
    const pw = ['p', 'ssw0rd', 'R1ver'].join('@')
    for (const [text, password] of [
      [`DSN=postgres://admin:${pw}@db.internal/app`, pw],
      ['u = "redis://:k7Qz9mB2@cache?mail=a@b.example"', 'k7Qz9mB2'],
      ['see http://a:b1@host/x@y', 'b1'],
    ]) {
      expect(extractCandidates(text).map((c) => c.token), text).toContain(password)
    }
  })

  it('proposes the password of a URL with credentials, whatever its charset and length', () => {
    const pw = 'p4$s!w0rd'
    for (const text of [`const dsn = "postgres://admin:${pw}@db.internal:5432/app"`, `DATABASE_URL=mysql://root:${pw}@10.0.0.1/x`]) {
      const c = extractCandidates(text).find((x) => x.token === pw)
      expect(c?.origin).toBe('keyword')
      expect(text.slice(c!.start, c!.end)).toBe(pw)
    }
    expect(extractCandidates('see https://example.com:8080/a@b').map((x) => x.token)).not.toContain('8080/a')
  })

  it('proposes symbol-rich random literals without a credential identifier (Django-style keys)', () => {
    const key = ['x9$k2(m)w7_q', '!e4r&z8t*u3i', '=o5p^l6j#h1g', 'f+d0s-a@'].join('')
    expect(extractCandidates(`value = "${key}"`).map((x) => x.token)).toContain(key)
    for (const code of ['div.card > a:hover, div.card > b', '${user.name}-${user.id}-x9', 'https://example.com/a?b=c&d=1', 'Hello, world! How are you?']) {
      expect(extractCandidates(`value = "${code}"`).map((x) => x.token)).not.toContain(code)
    }
  })

  it('ignores short tokens and multi-line strings', () => {
    expect(extractCandidates(`x = "abc123"`)).toEqual([])
    expect(extractCandidates(`x = "${'a'.repeat(MIN_CANDIDATE_LENGTH - 1)}"`)).toEqual([])
  })

  it('caps the number of candidates per file', () => {
    const text = Array.from({ length: MAX_CANDIDATES_PER_FILE + 50 }, (_, i) => `k${i} = "${String(i).padStart(20, 'q')}"`).join('\n')
    expect(extractCandidates(text)).toHaveLength(MAX_CANDIDATES_PER_FILE)
  })

  it('keeps the values behind a credential name when a file has too many candidates', () => {
    const filler = Array.from({ length: MAX_CANDIDATES_PER_FILE + 50 }, (_, i) => `k${i} = "${String(i).padStart(20, 'q')}"`)
    const text = [...filler, `API_TOKEN=${FAKE_HIGH_ENTROPY_TOKEN}`, 'db_password = "Tr0ub4dor&3!"'].join('\n')
    let dropped = 0
    const c = extractCandidates(text, (n) => (dropped = n))
    expect(c).toHaveLength(MAX_CANDIDATES_PER_FILE)
    expect(dropped).toBe(52)
    expect(c.slice(-2).map((x) => x.token)).toEqual([FAKE_HIGH_ENTROPY_TOKEN, 'Tr0ub4dor&3!'])
    expect(c[0].token).toBe('q'.repeat(19) + '0')
    extractCandidates(filler.slice(0, 10).join('\n'), () => expect.fail('nothing was dropped'))
  })

  it('property: every span is inside the text and reproduces the token', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 400 }), (text) => {
        for (const c of extractCandidates(text)) {
          expect(c.start).toBeGreaterThanOrEqual(0)
          expect(c.end).toBeLessThanOrEqual(text.length)
          expect(text.slice(c.start, c.end)).toBe(c.token)
        }
      }),
      { numRuns: 300 }
    )
  })

  it('property: spans are unique and sorted', () => {
    fc.assert(
      fc.property(fc.array(fc.stringMatching(/^[A-Za-z0-9+/=_-]{0,40}$/), { maxLength: 20 }), (tokens) => {
        const text = tokens.map((t, i) => (i % 2 ? `v${i} = "${t}"` : `V${i}=${t}`)).join('\n')
        const c = extractCandidates(text)
        const keys = c.map((x) => `${x.start}:${x.end}`)
        expect(new Set(keys).size).toBe(keys.length)
        expect([...c].sort((a, b) => a.start - b.start)).toEqual(c)
      })
    )
  })
})

describe('names and values in one token', () => {
  const VALUE = ['k7Qz9', 'mB2xV', 'c4Lt8', 'wRp1'].join('')
  const tokens = (text: string): string[] => extractCandidates(text).map((c) => c.token)

  it.each([
    ['.npmrc', `//registry.npmjs.org/:_authToken=${VALUE}`],
    ['cookie', `'Set-Cookie' => 'sid=${VALUE}; path=/'`],
    ['quoted pair', `"session=${VALUE}"`],
    ['systemd', `Environment=SESSION=${VALUE}`],
  ])('%s: proposes the value without its name', (_, text) => {
    expect(tokens(text)).toEqual([VALUE])
    expect(text.slice(extractCandidates(text)[0].start)).toMatch(new RegExp(`^${VALUE}`))
  })

  it('finds a short value behind a credential name inside a longer token', () => {
    expect(tokens('//registry.npmjs.org/:_password=aG9yc2U4')).toEqual(['aG9yc2U4'])
  })

  it('keeps padding, and a password that contains an equals sign', () => {
    const padded = `${VALUE}abc==`
    expect(tokens(`key = "${padded}"`)).toEqual([padded])
    expect(tokens(`password = "corn=${VALUE}"`)).toContain(`corn=${VALUE}`)
  })
})

describe('short values inside one token', () => {
  const tokens = (text: string): string[] => extractCandidates(text).map((c) => c.token)

  it('proposes the whole token when its value is too short to stand alone', () => {
    const value = ['ab', 'cd1234', 'efgh'].join('')
    expect(tokens(`"session=${value}"`)).toEqual([`session=${value}`])
    expect(tokens(`"password=${value}"`)).toEqual([value])
  })
})

describe('strings that are public by definition', () => {
  const sha = ['37530c08780fa6f6dbb5', '6a633de4b81169bdd174'].join('')
  const tokens = (text: string): string[] => extractCandidates(text).map((c) => c.token)

  it('does not propose a pinned commit, but does propose the same hash elsewhere', () => {
    expect(tokens(`    ref: ${sha}`)).toEqual([])
    expect(tokens(`git checkout "${sha}"`)).toEqual([])
    expect(tokens(`git cherry-pick ${sha}`)).toEqual([])
    expect(tokens(`- uses: actions/checkout@${sha}`)).toEqual([])
    expect(tokens(`token: ${sha}`)).toEqual([sha])
  })

  it('proposes a hash that only looks pinned', () => {
    expect(tokens(`{"payments":{"checkout":"${sha}"}}`)).toEqual([sha])
    expect(tokens(`secret.revision = "${sha}"`)).toEqual([sha])
    expect(tokens(`# last commit\n"${sha}"`)).toEqual([sha])
  })

  it('does not propose constants from specifications', () => {
    expect(tokens('WS_KEY = b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11"')).toEqual([])
    expect(tokens('"da39a3ee5e6b4b0d3255bfef95601890afd80709"')).toEqual([])
  })

  it('does not propose GUIDs in the notation of .NET and the Windows registry', () => {
    const guid = ['020354EE-5073', '4BB5-9AA2', 'A7EADA8CAD09'].join('-')
    for (const line of [
      `<Project>{${guid}}</Project>`,
      `<ProjectGuid>{${guid}}</ProjectGuid>`,
      `Project("{${guid}}") = "Core", "Core.csproj", "{${guid}}"`,
      `[assembly: Guid("${guid}")]`,
    ]) {
      expect(tokens(line), line).toEqual([])
    }
    expect(tokens(`server_token = "${guid}"`)).toEqual([guid])
    expect(tokens(`apiKey="{${guid}}"`)).toEqual([`{${guid}}`])
    expect(tokens(`value = "${guid}"`)).toEqual([guid])
  })

  it('does not propose trace identifiers of the W3C', () => {
    const trace = ['00', 'ecdd1f5a7e1068ac9b0d044aa165ca4c', '3be53185e6024eb4', '01'].join('-')
    expect(tokens(`traceparent: ${trace}`)).toEqual([])
    expect(tokens(`headers = { traceparent: "${trace}" }`)).toEqual([])
  })

  it('does not propose an invitation to a Slack workspace', () => {
    const invite = ['enQtNzk4MTIwMzQ1Njc4LWQ1', 'ZGI3MzliYzZhZWEyNzYxYzA3NjE0'].join('')
    const link = `https://join.slack.com/t/aegisers/shared_invite/${invite}`
    expect(tokens(`Join [our Slack](${link}) and say hello`)).toEqual([])
    expect(tokens(`slack = "${link}"`)).toEqual([])
    expect(tokens(`slack: ${link}`)).toEqual([])
    expect(tokens(`<a href="${link.replace('/enQt', '/zt-1a~enQt')}">`)).toEqual([])
    expect(tokens(`invite = "${invite}"`)).toEqual([invite])
  })

  it('does not propose the commit of a Composer package', () => {
    expect(tokens(`"reference": "${sha}"`)).toEqual([])
    expect(tokens(`'reference' => '${sha}',`)).toEqual([])
    expect(tokens(`"preference": "${sha}"`)).toEqual([sha])
  })

  it('does not propose a call that yields the secret', () => {
    expect(tokens('secret_key = base64.urlsafe_b64decode(fernet_key)')).toEqual([])
  })
})

describe('values without quotes and without a telling name', () => {
  const VALUE = ['k7Qz9', 'mB2xV', 'c4Lt8', 'wRp1'].join('')
  // Shaped like Django's generated SECRET_KEY, with "%q" and "()" in it by chance.
  const DJANGO = ['rj#ef5vbvo#tcp*jekf8n=x', '(ujr=)(juj!qpo0%qt+0trm@9xn'].join('')
  const tokens = (text: string): string[] => extractCandidates(text).map((c) => c.token)

  it.each([
    ['XML element', `<value>${VALUE}</value>`, VALUE],
    ['YAML list item', `args:\n  - ${VALUE}\n`, VALUE],
    ['generated key, quoted', `x = "${DJANGO}"`, DJANGO],
    ['generated key in .env', `STR_1=${DJANGO}\n`, DJANGO],
    ['password in a call', 'login("F@rKavKz1x?M")', 'F@rKavKz1x?M'],
    ['header in a shell command', "curl -H 'Authorization: Bearer lantern72@fjord'", 'lantern72@fjord'],
  ])('%s', (_, text, expected) => {
    expect(tokens(text)).toContain(expected)
  })

  it.each([
    ['XML text of words', '<artifactId>spring-boot-starter-parent</artifactId>'],
    ['YAML list of words', '  - some-ordinary-package-name'],
    ['prose about bearer tokens', 'Use the Bearer authentication scheme.'],
    ['placeholder call and short selector', 'a = "t(\'Item1?\')"; b = "#Section2"'],
    ['format string', 'log("%s:%d (%s) [%v] <%q> {%x} #%d!", a)'],
    ['regular expression', 'const re = "^(?:[a-z0-9]+)@(?:\\\\w+)#{2,}$!%&=;:"'],
  ])('leaves out %s', (_, text) => {
    expect(tokens(text)).toEqual([])
  })
})
