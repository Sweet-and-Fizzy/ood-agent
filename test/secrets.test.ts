import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keyMaterialPath, keyMaterialText, maskLines, maskSecrets, pathFromPartial, shownContent } from '../shared/secrets.js';

const M = '•'.repeat(8);

test('key=value keeps the key and masks the value', () => {
  assert.equal(maskSecrets('DB_PASSWORD=hunter2'), `DB_PASSWORD=${M}`);
  assert.equal(maskSecrets('api_key=abc123'), `api_key=${M}`);
  assert.equal(maskSecrets('secret_key_base=zzz'), `secret_key_base=${M}`);
});

test('key: value keeps the key and masks the value', () => {
  assert.equal(maskSecrets('password: hunter2'), `password: ${M}`);
  assert.equal(maskSecrets('  client_secret: abc def'), `  client_secret: ${M}`);
  assert.equal(maskSecrets('- token: abc'), `- token: ${M}`);
});

test('a quoted value keeps its quotes', () => {
  assert.equal(maskSecrets('api-key = "abc 123"'), `api-key = "${M}"`);
  assert.equal(maskSecrets("passwd = 'x'"), `passwd = '${M}'`);
  assert.equal(maskSecrets('"password": "hunter2",'), `"password": "${M}",`);
});

test('export KEY=value is masked', () => {
  assert.equal(maskSecrets('export GITHUB_TOKEN=abc'), `export GITHUB_TOKEN=${M}`);
  assert.equal(maskSecrets('export AWS_SECRET_ACCESS_KEY="abc"'), `export AWS_SECRET_ACCESS_KEY="${M}"`);
});

test('every secret word is recognised, in any case', () => {
  for (const key of ['token', 'SECRET', 'Password', 'passwd', 'pwd', 'api_key', 'apikey', 'API-KEY', 'apiKey', 'auth', 'credential', 'credentials', 'private_key', 'access_key', 'accessKey']) {
    assert.equal(maskSecrets(`${key}=Q9!x`), `${key}=${M}`, key);
  }
});

test('oauth_token is masked, because token is one of its parts', () => {
  assert.equal(maskSecrets('oauth_token=abc'), `oauth_token=${M}`);
  assert.equal(maskSecrets('refresh-token: abc'), `refresh-token: ${M}`);
});

test('ordinary lines are untouched', () => {
  for (const line of ['cpus=4', 'author: Jane', 'path: /home/u/auth-notes.txt', 'authority=example.org', 'oauth_callback_url=https://x.org/cb', 'password', '# tokens are kept elsewhere', 'name: author-notes', 'tokenizer=fast', 'secretary: Kim', 'monkey=banana']) {
    assert.equal(maskSecrets(line), line, line);
  }
});

test('a secret word with no value leaves the line as it is', () => {
  assert.equal(maskSecrets('password:'), 'password:');
  assert.equal(maskSecrets('token='), 'token=');
});

test('masking again changes nothing', () => {
  assert.equal(maskSecrets(maskSecrets('password: hunter2')), `password: ${M}`);
});

test('GitHub tokens are masked whole, anywhere in a line', () => {
  const ghp = `ghp_${'a1B2'.repeat(6)}`;
  assert.equal(maskSecrets(`use ${ghp} here`), `use ${M} here`);
  assert.equal(maskSecrets(`x ghs_${'Z'.repeat(20)}`), `x ${M}`);
  const pat = `github_pat_${'A1_'.repeat(10)}`;
  assert.equal(maskSecrets(`curl -u ${pat}`), `curl -u ${M}`);
  assert.equal(maskSecrets('ghp_short'), 'ghp_short');
});

test('OpenAI and Anthropic style keys are masked whole', () => {
  assert.equal(maskSecrets(`key is sk-${'a'.repeat(16)}.`), `key is ${M}.`);
  assert.equal(maskSecrets(`sk-ant-api03-${'Ab_-'.repeat(8)} done`), `${M} done`);
  assert.equal(maskSecrets('sk-short'), 'sk-short');
});

test('AWS access key ids are masked whole', () => {
  assert.equal(maskSecrets('id AKIAIOSFODNN7EXAMPLE end'), `id ${M} end`);
  assert.equal(maskSecrets('AKIA123'), 'AKIA123');
});

test('Slack tokens are masked whole', () => {
  assert.equal(maskSecrets('bot xoxb-1234567890-abcdefghij ok'), `bot ${M} ok`);
  assert.equal(maskSecrets('xoxz-1234567890'), 'xoxz-1234567890');
});

test('JWTs are masked whole', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJl';
  assert.equal(maskSecrets(`Bearer ${jwt}`), `Bearer ${M}`);
  assert.equal(maskSecrets('eyJabc.def'), 'eyJabc.def');
});

test('a URL with credentials masks only the password', () => {
  assert.equal(maskSecrets('url = postgres://app:s3cr3t@db.example.org:5432/app'), `url = postgres://app:${M}@db.example.org:5432/app`);
  assert.equal(maskSecrets('see https://u:p%40ss@host/x and more'), `see https://u:${M}@host/x and more`);
  assert.equal(maskSecrets('https://example.org:8080/a@b'), 'https://example.org:8080/a@b');
  assert.equal(maskSecrets('https://user@example.org/x'), 'https://user@example.org/x');
});

test('a token inside a labelled line is masked once', () => {
  assert.equal(maskSecrets(`token: ghp_${'a'.repeat(25)}`), `token: ${M}`);
});

test('a line with a trailing carriage return is still masked', () => {
  assert.equal(maskSecrets('password=abc\r'), `password=${M}`);
});

test('the masking helpers are importable from shared, for the page', async () => {
  const shared = await import('../shared/secrets.js');
  assert.equal(shared.maskSecrets('token=x'), `token=${M}`);
  assert.equal(shared.keyMaterialPath('/a/id_rsa'), true);
  assert.equal(shared.keyMaterialText('-----BEGIN PRIVATE KEY-----'), true);
});

test('compact and nested JSON are masked key by key', () => {
  assert.equal(maskSecrets('{"user":"a","password":"b"}'), `{"user":"a","password":"${M}"}`);
  assert.equal(maskSecrets('{"db": {"password": "x"}, "n": 1}'), `{"db": {"password": "${M}"}, "n": 1}`);
  assert.equal(maskSecrets('{"auths":{"r.io":{"auth":"dXNlcjpwYXNz"}}}'), `{"auths":{"r.io":{"auth":"${M}"}}}`);
  assert.equal(maskSecrets('{"token": 12345678, "api_key": abc}'), `{"token": 12345678, "api_key": ${M}}`);
  assert.equal(maskSecrets('{"password": 12345678}'), `{"password": ${M}}`);
});

test('keys with the word glued on are masked', () => {
  for (const key of ['PGPASSWORD', 'DBPASSWORD', 'MYSQL_PWD', 'GITHUBTOKEN', 'DB_PASS', 'passphrase', 'ssh_passphrase']) {
    assert.equal(maskSecrets(`${key}=x1y2`), `${key}=${M}`, key);
  }
});

test('other forms: variables, flags, headers and curl users', () => {
  assert.equal(maskSecrets('$password = "x";'), `$password = "${M}";`);
  assert.equal(maskSecrets('mysql --password hunter2 db'), `mysql --password ${M} db`);
  assert.equal(maskSecrets('mysql --password=hunter2 db'), `mysql --password=${M} db`);
  assert.ok(!maskSecrets('Authorization: Bearer abcdef123456').includes('abcdef123456'));
  assert.ok(!maskSecrets('curl -H "Authorization: Bearer abcdef123456" url').includes('abcdef123456'));
  assert.equal(maskSecrets('Bearer abcdef123456'), `Bearer ${M}`);
  assert.equal(maskSecrets('curl -u me:pw https://x.org'), `curl -u me:${M} https://x.org`);
  assert.equal(maskSecrets('curl --user "me:pw" x'), `curl --user "me:${M}" x`);
});

test('more token shapes are masked whole', () => {
  for (const token of [`hf_${'a'.repeat(34)}`, `glpat-${'a'.repeat(20)}`, `AIza${'a'.repeat(35)}`, `sk_live_${'a'.repeat(24)}`, `npm_${'a'.repeat(36)}`]) {
    assert.equal(maskSecrets(`x ${token} y`), `x ${M} y`, token);
  }
  assert.equal(maskSecrets('the task-force-alpha-beta-gamma plan'), 'the task-force-alpha-beta-gamma plan');
});

test('a URL password that holds an @ is masked up to the last @', () => {
  assert.equal(maskSecrets('https://user:p@ss@example.com/x'), `https://user:${M}@example.com/x`);
});

test('a secret on the line after a bare key is masked', () => {
  assert.deepEqual(maskLines(['db:', '  password:', '    hunter2', '  host: x']), ['db:', '  password:', `    ${M}`, '  host: x']);
  assert.deepEqual(maskLines(['token: |', '  line one', '  line two', 'next: 1']), ['token: |', `  ${M}`, `  ${M}`, 'next: 1']);
  assert.deepEqual(maskLines(['- secret:', '    abc', '- name: y']), ['- secret:', `    ${M}`, '- name: y']);
  assert.deepEqual(maskLines(['password:', 'other: 1']), ['password:', 'other: 1']);
});

test('values that are not secrets are left alone', () => {
  for (const line of ['max_tokens: 4096', 'token_type: bearer', 'auth_method = "none"', 'PASSWORD_FILE=/etc/x', 'password_min_length = 8', 'num_tokens = 512', 'token = get_token()', 'self.token = token', 'token = args.token', 'access_token = os.environ["TOK"]', 'token: ${TOKEN}', 'password = true', 'token: null', 'token: 4096', 'auth: kerberos', 'auth = ldap', 'password: ${DB_PW}', 'password: "${DB_PW}"', 'password = os.environ["PW"]', 'password = os.getenv("PW")', 'password = getenv("PW")', 'password = process.env.PW', 'password = ENV["PW"]', 'PASSWORD=$DB_PW', 'password = false', 'password: null', 'api_key = args.api_key', 'auth_url=https://x.org/login', 'ssh_auth_sock=/tmp/a']) {
    assert.equal(maskSecrets(line), line, line);
  }
  assert.equal(maskSecrets('password = "hunter2"'), `password = "${M}"`);
  assert.equal(maskSecrets('token: abc123def456'), `token: ${M}`);
  assert.equal(maskSecrets('password: hunter'), `password: ${M}`);
});

test('masking is linear in the length of a line', () => {
  const size = 1024 * 1024;
  const inputs: Record<string, string> = {
    letters: 'a'.repeat(size),
    digits: '7'.repeat(size),
    equals: '='.repeat(size),
    colons: ':'.repeat(size),
    quotes: '"'.repeat(size),
    ats: '@'.repeat(size),
    words: 'password '.repeat(size / 9),
    keyed: 'a='.repeat(size / 2),
    urls: 'a://b:'.repeat(size / 6),
    schemes: 'a://'.repeat(size / 4),
    jwt: 'eyJ'.repeat(size / 3),
    shapes: 'sk-ghp_'.repeat(size / 7),
    mixed: 'a:"@='.repeat(size / 5),
    spaces: `a${' '.repeat(size)}b`,
  };
  for (const [name, text] of Object.entries(inputs)) {
    const start = performance.now();
    maskSecrets(text);
    const took = performance.now() - start;
    assert.ok(took < 200, `${name} took ${took.toFixed(0)} ms`);
  }
});

test('key material is recognised by name', () => {
  for (const path of ['/h/.ssh/id_rsa', '/h/id_ed25519_sk', '/h/id_ecdsa', '/h/x.ppk', '/h/x.jks', '/h/x.keystore', '/h/AuthKey.p8', '/h/x.gpg', '/h/.gnupg/secring.gpg', '/h/.netrc', '/h/.pgpass', '/h/.git-credentials', '/h/.vault-token', '/h/.aws/credentials', '/h/.docker/config.json', '/h/.kube/config', '/h/prod-kubeconfig.yaml', '/h/kubeconfig']) {
    assert.equal(keyMaterialPath(path), true, path);
  }
  for (const path of ['/h/id_list.txt', '/h/id_rsa.pub', '/h/notes.txt', '/h/config.json', '/h/.docker/other.json', '/h/credentials']) {
    assert.equal(keyMaterialPath(path), false, path);
  }
});

test('key material is recognised in text, PGP and PuTTY included', () => {
  assert.equal(keyMaterialText('-----BEGIN PGP PRIVATE KEY BLOCK-----\nabc'), true);
  assert.equal(keyMaterialText('-----BEGIN OPENSSH PRIVATE KEY-----'), true);
  assert.equal(keyMaterialText('PuTTY-User-Key-File-3: ssh-ed25519\nEncryption: none'), true);
  assert.equal(keyMaterialText('-----BEGIN CERTIFICATE-----'), false);
  assert.equal(keyMaterialText('-----BEGIN PGP PUBLIC KEY BLOCK-----'), false);
});

test('displayed content is masked per line and capped, or named as key material', () => {
  assert.deepEqual(shownContent('/h/a.env', 'HOST=a\nAPI_KEY=zzz\n'), { text: `HOST=a\nAPI_KEY=${M}\n` });
  assert.deepEqual(shownContent('/h/id_rsa', 'k'), { keyBytes: 1 });
  assert.deepEqual(shownContent('/h/a.txt', '-----BEGIN PRIVATE KEY-----\nzz'), { keyBytes: 30 });
  const long = shownContent('/h/a.txt', `x${'y'.repeat(5000)}`);
  assert.ok('text' in long && long.text.length === 4097 && long.text.endsWith('\u2026'));
});

test('the path is read from arguments that are still arriving', () => {
  assert.equal(pathFromPartial('{"path":"/home/a.env","content":"API_KEY=sec'), '/home/a.env');
  assert.equal(pathFromPartial('{"content":"API_KEY=sec'), undefined);
  assert.equal(pathFromPartial('{"path":"/home/a'), undefined);
});

test('a password-family value is masked whatever its shape', () => {
  for (const [line, key] of [['password: 12345678', 'password: '], ['PASSWORD=123456', 'PASSWORD='], ['password: $up3rS3cret', 'password: '], ['password: correct.horse.battery', 'password: '], ['password: Secret(1)', 'password: '], ['password = getpass_value', 'password = '], ['secret: 42', 'secret: '], ['passphrase=abc.def', 'passphrase='], ['PGPASSWORD=12345', 'PGPASSWORD='], ['db_pass: x1', 'db_pass: ']] as const) {
    assert.equal(maskSecrets(line), `${key}${M}`, line);
  }
  assert.equal(maskSecrets('PASSWORD=$DB_PW'), 'PASSWORD=$DB_PW');
});

test('a token-family value that is a word is masked unless it names a secret', () => {
  assert.equal(maskSecrets('token: my_token_value'), `token: ${M}`);
  assert.equal(maskSecrets('auth: kerberos'), 'auth: kerberos');
  assert.equal(maskSecrets('auth: Zm9vOmJhcg=='), `auth: ${M}`);
  assert.equal(maskSecrets('auth: averyveryverylongwordhere'), `auth: ${M}`);
  assert.equal(maskSecrets('max_tokens: 4096'), 'max_tokens: 4096');
});

test('a URL with an empty user has its password masked', () => {
  assert.equal(maskSecrets('redis://:hunter2@host:6379'), `redis://:${M}@host:6379`);
});

test('a => separator and the quotes are kept', () => {
  assert.equal(maskSecrets('password => "x"'), `password => "${M}"`);
  assert.equal(maskSecrets("'token' => 'abc123'"), `'token' => '${M}'`);
});

test('a mapping under a bare secret key is masked by its own keys', () => {
  assert.deepEqual(maskLines(['secret:', '  key: value', '  password: hunter2', 'next: 1']), ['secret:', '  key: value', `  password: ${M}`, 'next: 1']);
  assert.deepEqual(maskLines(['secret:', '  hunter2']), ['secret:', `  ${M}`]);
  assert.deepEqual(maskLines(['token: |', '  user: a', '  b']), ['token: |', `  ${M}`, `  ${M}`]);
});
