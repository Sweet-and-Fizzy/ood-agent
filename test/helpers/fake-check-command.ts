// Makes a shell script that stands in for `xdmod-mcp check-token`: it reads
// the token from standard input and answers by its value, as the real check
// does. t0k-ok passes, t0k-warn is a token for another user (exit 3),
// t0k-hang never answers, t0k-slow... passes after a second and t0k-slower... after two, t0k-wrap runs
// a long sleep without exec, as a wrapper script would, and writes the
// sleep's pid to `pidFile`, t0k-cap.* is printed on standard output so the
// output cap falls inside it, t0k-split.* is printed in two pieces with a line
// on standard error between, t0k-secret.* prints only the part after its
// first dot, and anything else is refused (exit 1). A token that
// reaches its argv or environment makes it fail with "token leaked", so a
// test expecting ok sees the leak. Each call records its argv in `argsLog`.
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function fakeCheckCommand(): { command: string; argsLog: string; pidFile: string } {
  const dir = mkdtempSync(join(tmpdir(), 'ood-agent-check-'));
  const command = join(dir, 'xdmod-mcp');
  const argsLog = join(dir, 'args.log');
  const pidFile = join(dir, 'grandchild.pid');
  writeFileSync(argsLog, '');
  writeFileSync(
    command,
    `#!/bin/sh
printf '%s\\n' "$*" >> '${argsLog}'
# The token comes on descriptor 3 with --token-fd 3, in SVC_TOKEN for a server
# whose pass_as is env, and otherwise on standard input.
case " $* " in
  *" --token-fd 3 "*) IFS= read -r token <&3; via=fd;;
  *) if [ -n "\${SVC_TOKEN:-}" ]; then token=$SVC_TOKEN; via=env; else IFS= read -r token; via=stdin; fi;;
esac
printf 'via=%s\n' "$via" >> '${argsLog}'
case "$*" in *"$token"*) echo "token leaked into argv"; exit 1;; esac
if [ "$via" != env ] && env | grep -F -q -- "$token"; then echo "token leaked into the environment"; exit 1; fi
case "$token" in
  t0k-ok) echo ok; exit 0;;
  t0k-warn) echo "this token belongs to otheruser, not the expected user"; exit 3;;
  t0k-hang) exec sleep 30;;
  t0k-wrap) sleep 30 & echo $! > '${pidFile}'; wait;;
  t0k-slower*) sleep 2; echo ok; exit 0;;
  t0k-slow*) sleep 1; echo ok; exit 0;;
  t0k-cap.*) head -c 65516 /dev/zero | tr '\\0' '\\n'; printf 'bad token %s\\n' "$token"; exit 1;;
  t0k-split.*)
    printf 'bad token %s' "$(printf '%s' "$token" | cut -c1-12)"; sleep 0.2
    echo "a line on standard error" >&2; sleep 0.2
    printf '%s\\n' "$(printf '%s' "$token" | cut -c13-)"; exit 1;;
  t0k-secret.*) printf 'bad key %s\\n' "\${token#*.}"; exit 1;;
  *) echo "XDMoD refused the token" >&2; exit 1;;
esac
`,
  );
  chmodSync(command, 0o755);
  return { command, argsLog, pidFile };
}
