'use strict';

/**
 * Does this Bash command actually invoke `gh pr create`? And, for #1541, where
 * does it run and which branch does it name? See `prCreateTargets`.
 *
 * Issue #1410. The gates in `gate.cjs` (`check-before-pr`, `check-before-done`)
 * used to answer this with a single regex applied to raw command text:
 *
 *   /(?:^|&&\s*|\|\|\s*|;\s*)\s*(?:[A-Z_][A-Z0-9_]*=\S+\s+)*gh\s+pr\s+create\b/
 *
 * That was wrong in both directions at once. It MISSED shapes people routinely
 * type — a newline-separated multi-line command, `cat body.md | gh pr create
 * --body-file -`, `( gh pr create )` — each of which opened a PR with every gate
 * silently skipped. And it FIRED on commands that merely quote the literal — a
 * `git commit -m "...gh pr create..."`, a `node -e '...'` probe, a heredoc body —
 * blocking work that has nothing to do with opening a PR.
 *
 * One cause, both symptoms: a regex over raw text cannot tell a command from a
 * string that quotes one. That is why the obvious repair (widen the separator
 * set to include newline and `|`) makes the over-match strictly worse — every
 * heredoc body line starting with the literal would become a match.
 *
 * So: two passes.
 *
 *   1. `sanitizeShellData` blanks the regions that are data rather than command
 *      — comments, heredoc bodies, all quote flavours, escapes — replacing them
 *      with spaces and PRESERVING LENGTH, so nothing outside a blanked region
 *      shifts or merges.
 *   2. `isPrCreateCommand` searches the sanitised text for the literal, then
 *      walks BACKWARDS from each hit to confirm it starts a command.
 *
 * Four traps, three of which are silent BYPASSES (the gate stops blocking with
 * no signal at all), are handled deliberately below and are marked `TRAP` at
 * their sites:
 *
 *   - `<<<` is a herestring, not a heredoc. Reading it as a heredoc opener
 *     means the delimiter is never found, the "body" blanks the rest of the
 *     input, and a real invocation on the next line is swallowed.
 *   - Heredoc headers are matched with a STICKY regex, never against a
 *     fixed-size `slice(i, i + N)` window. A window truncates a bare delimiter
 *     longer than it, registers the truncated prefix as the delimiter, and the
 *     real terminator line then never matches — body blanks to EOF.
 *   - `\` + newline is a line continuation, not a separator: the words after it
 *     are arguments, and heredoc bodies queued on that line do not start there.
 *   - Left-context stays OUT of the regex. `(?:^|[\n;&|(){}])\s*(?:NAME=val\s+)*gh…`
 *     is quadratic on sanitised input (long runs of spaces that `\s*` consumes,
 *     fails on, and backtracks through at every position). Searching for the
 *     literal first and walking back by hand is flat.
 *
 * Mirrored verbatim into `.claude/helpers/pr-create-command.cjs` — the dogfood
 * parity guard enforces byte-identity. Dependency-free CommonJS, `node:`
 * builtins only, so it loads from either location.
 */

var os = require('os');
var path = require('path');

/**
 * Chars that can immediately precede a command word. `<` and `>` are absent on
 * purpose: `> out.txt gh pr create` is a redirect target followed by arguments
 * in the shapes we care about, not a fresh command.
 *
 * The backtick is present — and is deliberately NOT blanked as data the way
 * quotes are. #1410's write-up lists backticks with the quote flavours, but an
 * UNQUOTED backtick is command substitution: blanking it would make
 * `` `gh pr create` `` stop blocking, i.e. exactly the silent-bypass class the
 * issue is about. Backticks inside `"…"` are still blanked with the rest of the
 * quoted run, which is where the over-match risk actually lives.
 */
var SEPARATOR_CHARS = '\n;&|(){}`';

/**
 * Words that may sit between a separator and the command without changing the
 * fact that a command follows. Kept short and literal — anything not listed
 * (e.g. `echo`) correctly makes the walk fail, because its following words are
 * arguments, not a command.
 */
var PREFIX_WORDS = ['!', 'then', 'else', 'elif', 'do', 'time', 'command', 'builtin', 'exec', 'env', 'nohup', 'xargs', 'sudo'];

/** `NAME=value` prefix, e.g. `GH_TOKEN=x gh pr create`. Bounded to one word. */
var ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=\S*$/;

/**
 * Heredoc header, matched STICKY at a known index. Alternatives, in order:
 * `'DELIM'`, `"DELIM"`, `$'DELIM'`, bare DELIM. The quoted forms come first so
 * a quoted delimiter is never mis-read as a bare one starting with a quote.
 */
var HEREDOC_RE = /<<(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\$'([^'\n]*)'|([^\s;&|<>()'"`]+))/y;

/** The invocation itself. No left-context — see the fourth trap above. */
var PR_CREATE_RE = /gh\s+pr\s+create\b/g;

/**
 * Pre-sanitise reject: `gh` as a whole token. A bare `indexOf('gh')` is far too
 * weak — "gh" is a common English digraph, so `highlight`, `github`, `though`,
 * and `flight` all fall through to the full two-pass scan on a hook that runs as
 * a fresh process on every Bash call, at both gate call sites.
 *
 * Safe against false negatives: `PR_CREATE_RE` requires whitespace after `gh`,
 * and sanitising only ever replaces characters with spaces — it never turns a
 * non-word character into a word one — so a `gh` that survives to match here
 * cannot have had a word character in front of it in the raw text.
 *
 * No quantifiers, so the scan is linear with no backtracking.
 */
var GH_TOKEN_RE = /(?:^|[^A-Za-z0-9_])gh(?![A-Za-z0-9_])/;

/** Horizontal whitespace only. `\n` is a separator and must not be skipped as blank. */
function isBlank(ch) {
  return ch === ' ' || ch === '\t' || ch === '\r';
}

/** A `#` opens a comment only when it begins a word. */
function startsWord(cmd, i) {
  if (i === 0) return true;
  var prev = cmd.charAt(i - 1);
  return isBlank(prev) || SEPARATOR_CHARS.indexOf(prev) !== -1;
}

/** Index of the first character of the whitespace/separator-delimited token containing `from`. */
function tokenStartAt(s, from) {
  var k = from;
  while (k > 0 && !isBlank(s.charAt(k - 1)) && SEPARATOR_CHARS.indexOf(s.charAt(k - 1)) === -1) k--;
  return k;
}

/**
 * How deep `$(…)` inside `"…"` inside `$(…)` is followed before giving up and
 * leaving the region blanked. Nothing real nests anywhere near this; the cap
 * exists so a pathological input cannot recurse into a stack overflow.
 */
var MAX_SUBSTITUTION_DEPTH = 8;

/**
 * Replace every data region with spaces, preserving length. What remains is
 * command text — the only thing safe to match a command against.
 *
 * Exported for tests: asserting on the sanitised string is how the blanking
 * rules are pinned independently of the matcher on top of them.
 *
 * @param {string} cmd
 * @param {number} [depth] internal — substitution recursion depth
 * @returns {string} same length as `cmd`
 */
function sanitizeShellData(cmd, depth) {
  var n = cmd.length;
  var out = cmd.split('');
  var pending = [];
  var level = depth || 0;
  var i = 0;

  function blank(from, to) {
    var stop = to > n ? n : to;
    for (var k = from; k < stop; k++) out[k] = ' ';
  }

  /** Copy `raw`'s chars back into `out` at `from` — the inverse of `blank`. */
  function restore(from, raw) {
    for (var k = 0; k < raw.length; k++) out[from + k] = raw.charAt(k);
  }

  /** Scan a quoted run from `i` to its closing `close`, honouring `\` escapes if asked. */
  function closingIndex(from, close, escapes) {
    var j = from;
    while (j < n) {
      var ch = cmd.charAt(j);
      if (escapes && ch === '\\') { j += 2; continue; }
      if (ch === close) return j + 1;
      j++;
    }
    return n;
  }

  /**
   * Index of the `)` closing the `(` at `openIdx`, or -1 before `limit`.
   * Skips quoted runs so a `)` inside a string doesn't close the substitution.
   */
  function matchingParen(openIdx, limit) {
    var d = 0;
    var k = openIdx;
    while (k < limit) {
      var ch = cmd.charAt(k);
      if (ch === '\\') { k += 2; continue; }
      if (ch === "'") { k = closingIndex(k + 1, "'", false); continue; }
      if (ch === '"') { k = doubleQuoteEnd(k + 1); continue; }
      if (ch === '(') d++;
      else if (ch === ')') { d--; if (d === 0) return k; }
      k++;
    }
    return -1;
  }

  /**
   * Index just past the `"` that closes the run opened before `from`.
   *
   * Not `closingIndex(from, '"', true)`: quoting RESTARTS inside a command
   * substitution, so in `"a $(cmd "b") c"` the quotes around `b` belong to the
   * substitution and do not end the outer run. Scanning for the next unescaped
   * `"` would cut the run short at `b`'s opening quote and leave the second half
   * — including anything the substitution runs — mis-parsed.
   *
   * Mutually recursive with `matchingParen`; both only ever move forward, so the
   * pair terminates.
   */
  function doubleQuoteEnd(from) {
    var j = from;
    while (j < n) {
      var ch = cmd.charAt(j);
      if (ch === '\\') { j += 2; continue; }
      if (ch === '"') return j + 1;
      if (ch === '$' && cmd.charAt(j + 1) === '(') {
        var close = matchingParen(j + 1, n);
        if (close !== -1) { j = close + 1; continue; }
        j += 2;
        continue;
      }
      if (ch === '`') {
        var bt = cmd.indexOf('`', j + 1);
        if (bt !== -1) { j = bt + 1; continue; }
      }
      j++;
    }
    return n;
  }

  /**
   * A double-quoted run and an unquoted-delimiter heredoc body are data —
   * EXCEPT for the command substitutions inside them, which the shell still
   * runs. Blanking those wholesale would leave `echo "$(gh pr create)"` and its
   * heredoc equivalent as silent bypasses, so restore each `$(…)` / `` `…` ``
   * region over the already-blanked range: its delimiters (both of which the
   * backwards walk reads as separators) plus its body, sanitised in its own
   * right so quoting INSIDE the substitution still applies.
   *
   * `'…'`, `$'…'` and quoted-delimiter heredocs (`<<'EOF'`) are left blanked —
   * the shell does not expand those, so there is nothing to restore.
   */
  function restoreSubstitutions(from, to) {
    if (level >= MAX_SUBSTITUTION_DEPTH) return;
    var k = from;
    while (k < to) {
      var ch = cmd.charAt(k);
      if (ch === '\\') { k += 2; continue; }
      var openLen = 0;
      var close = -1;
      if (ch === '$' && cmd.charAt(k + 1) === '(') {
        openLen = 2;
        close = matchingParen(k + 1, to);
      } else if (ch === '`') {
        openLen = 1;
        close = cmd.indexOf('`', k + 1);
        if (close >= to) close = -1;
      }
      if (close === -1) { k++; continue; }
      restore(k, cmd.slice(k, k + openLen));
      restore(close, cmd.charAt(close));
      restore(k + openLen, sanitizeShellData(cmd.slice(k + openLen, close), level + 1));
      k = close + 1;
    }
  }

  /**
   * Blank one heredoc body, starting at `start` (the first char of the line
   * after the newline that ended the header's logical line).
   *
   * Blanks each body line's content and the terminator line's content, leaving
   * every newline in place — so the text after the heredoc still begins after a
   * real separator, and offsets outside the body are untouched.
   *
   * Returns the index to resume scanning from. An unterminated heredoc blanks to
   * end of input, which is what the shell does with it too.
   */
  function blankHeredocBody(start, delim, stripTabs, expands) {
    var pos = start;
    while (pos < n) {
      var eol = cmd.indexOf('\n', pos);
      var lineEnd = eol === -1 ? n : eol;
      var line = cmd.slice(pos, lineEnd);
      // CRLF: the terminator is the line's content, not its line ending.
      if (line.charAt(line.length - 1) === '\r') line = line.slice(0, -1);
      var candidate = stripTabs ? line.replace(/^\t+/, '') : line;
      blank(pos, lineEnd);
      if (expands) restoreSubstitutions(pos, lineEnd);
      if (candidate === delim) return eol === -1 ? n : eol + 1;
      if (eol === -1) return n;
      pos = eol + 1;
    }
    return n;
  }

  while (i < n) {
    var c = cmd.charAt(i);

    // TRAP: `\` + newline is a line continuation. Blanking BOTH characters keeps
    // the logical line going, so the words after it stay arguments — otherwise
    // `cat <<EOF \` + newline + `gh pr create` reads as a command when the shell
    // reads it as arguments to `cat`. Any other `\x` is an escape; blanking the
    // pair likewise stops `\;` and friends from reading as separators.
    if (c === '\\') {
      blank(i, i + 2);
      i += 2;
      continue;
    }

    if (c === '#' && startsWord(cmd, i)) {
      var eol = cmd.indexOf('\n', i);
      if (eol === -1) eol = n;
      blank(i, eol);
      i = eol;
      continue;
    }

    if (c === '<' && cmd.charAt(i + 1) === '<') {
      // TRAP: `<<<` is a herestring. Skip the operator — its word is handled by
      // the ordinary quote/plain-text rules below.
      if (cmd.charAt(i + 2) === '<') { i += 3; continue; }
      // TRAP: sticky match at `i`, no window, no substring copy.
      HEREDOC_RE.lastIndex = i;
      var h = HEREDOC_RE.exec(cmd);
      if (h) {
        var delim = h[2] !== undefined ? h[2] : h[3] !== undefined ? h[3] : h[4] !== undefined ? h[4] : h[5];
        // A BARE delimiter (`<<EOF`) expands `$(…)` in the body; any quoted form
        // (`<<'EOF'`, `<<"EOF"`, `<<$'EOF'`) suppresses expansion entirely.
        pending.push({ delim: delim, stripTabs: h[1] === '-', expands: h[5] !== undefined });
        blank(i, i + h[0].length);
        i += h[0].length;
        continue;
      }
      // Not a header we recognise (`<< ;`, `<<` at end of input) — treat as text.
      i += 2;
      continue;
    }

    // `$'...'` processes `\` escapes; plain `'...'` does not.
    if (c === '$' && cmd.charAt(i + 1) === "'") {
      var ansiEnd = closingIndex(i + 2, "'", true);
      blank(i, ansiEnd);
      i = ansiEnd;
      continue;
    }

    if (c === "'") {
      var sqEnd = closingIndex(i + 1, "'", false);
      blank(i, sqEnd);
      i = sqEnd;
      continue;
    }

    if (c === '"') {
      var dqEnd = doubleQuoteEnd(i + 1);
      blank(i, dqEnd);
      // Substitutions inside the run still execute — see restoreSubstitutions.
      restoreSubstitutions(i + 1, dqEnd - 1);
      i = dqEnd;
      continue;
    }

    if (c === '\n') {
      i++;
      // Bodies for every heredoc announced on the logical line just ended, in
      // the order they were announced (`cat <<A <<B` reads A's body then B's).
      while (pending.length > 0) {
        var hd = pending.shift();
        i = blankHeredocBody(i, hd.delim, hd.stripTabs, hd.expands);
      }
      continue;
    }

    i++;
  }

  return out.join('');
}

/**
 * Does the token at `idx` in sanitised text `s` begin a command? True when what
 * precedes it is the start of input, a separator, or a run of `NAME=value` /
 * command-prefix words that itself bottoms out at one of those.
 */
function startsCommand(s, idx) {
  // The hit must be the whole command word. `PR_CREATE_RE` carries no leading
  // `\b`, so it can land mid-token — and the backwards walk below would then
  // read a TRUNCATED prefix as a command prefix: `dogh pr create` yields `do`,
  // which is in PREFIX_WORDS, and `FOO=bargh pr create` yields `FOO=bar`, which
  // matches ASSIGNMENT_RE. Both are one unrelated token; both used to over-match.
  //
  // A leading `\b` would not fix it on its own — `\b` admits `=`, so the command
  // in `FOO=gh pr create` (which is `pr`, not `gh`) would still walk back over
  // `FOO=` and report a command start.
  //
  // Checking the whole token rather than just the character before it also keeps
  // an invocation BY PATH working: `/usr/bin/gh pr create`, `./gh pr create`, and
  // on Windows `C:/tools/gh` or `/c/tools/gh` — the forms that are valid command
  // words for the shell the Bash tool runs.
  //
  // Only `/` is accepted as the separator, deliberately. A `\` is an ESCAPE here
  // and is blanked in pass 1, so it can never reach this token; accepting it too
  // would be unreachable code. The cost is that a backslash-escaped invocation
  // (`C:\tools\gh`, or `\gh`) is not recognised — a miss, not an over-block, and
  // the same miss the pre-#1410 regex had. Blanking the escape is what makes
  // `echo a\; gh pr create` correctly NOT read as a command, which is worth more.
  var tokenStart = tokenStartAt(s, idx);
  var token = s.slice(tokenStart, idx + 2);
  if (token !== 'gh' && !/\/gh$/.test(token)) return false;

  var i = tokenStart;
  for (;;) {
    while (i > 0 && isBlank(s.charAt(i - 1))) i--;
    if (i === 0) return true;
    if (SEPARATOR_CHARS.indexOf(s.charAt(i - 1)) !== -1) return true;
    var end = i;
    i = tokenStartAt(s, i);
    if (i === end) return false;
    var word = s.slice(i, end);
    if (!ASSIGNMENT_RE.test(word) && PREFIX_WORDS.indexOf(word) === -1) return false;
  }
}

/** Offsets of the first `max` invocations in sanitised text `s`. */
function findInvocations(s, max) {
  var found = [];
  var m;
  PR_CREATE_RE.lastIndex = 0;
  while (found.length < max && (m = PR_CREATE_RE.exec(s)) !== null) {
    if (startsCommand(s, m.index)) found.push(m.index);
  }
  return found;
}

/**
 * True when `cmd` invokes `gh pr create` as a command — not when it merely
 * contains those words inside a string, comment, or heredoc body.
 *
 * @param {string} cmd raw Bash command text (Claude Code's `tool_input.command`)
 * @returns {boolean}
 */
function isPrCreateCommand(cmd) {
  // Fast reject before sanitising. These gates run on EVERY Bash call, and a
  // large non-`gh` command would otherwise pay the full two-pass cost. `indexOf`
  // first because it is the cheapest possible screen; the token check then
  // discards the digraph false positives (`highlight`, `github`, `though`) that
  // `indexOf` alone lets through.
  if (typeof cmd !== 'string' || cmd.indexOf('gh') === -1) return false;
  if (!GH_TOKEN_RE.test(cmd)) return false;
  return findInvocations(sanitizeShellData(cmd), 1).length > 0;
}

/**
 * Past these the caller is told nothing, and gates the PR. Each invocation costs
 * git calls, and a hook that runs out of time lets the PR through.
 */
var MAX_INVOCATIONS = 5;
var MAX_CDS = 50;
var MAX_MAYBE = 50;

/** Words that may come before `cd` and still leave it running in this shell. */
var CD_PREFIX_WORDS = ['!', 'if', 'elif', 'while', 'until', 'then', 'else', 'do', 'time', 'command', 'builtin'];

/** Git Bash writes `C:\x` as `/c/x`, which Node on Windows reads as `\c\x`. */
function toNativePath(p) {
  return process.platform === 'win32' ? p.replace(/^\/([a-z])(?=\/|$)/i, '$1:/') : p;
}

/** Is the character at `i` a separator, and not the `&` of `2>&1` or `&>file`? */
function isSeparatorAt(s, i) {
  var ch = s.charAt(i);
  if (SEPARATOR_CHARS.indexOf(ch) === -1) return false;
  return ch !== '&' || (!/[<>]/.test(s.charAt(i - 1)) && s.charAt(i + 1) !== '>');
}

/**
 * The words of `raw`, up to a redirect or comment, with quotes and escapes
 * resolved. A word only the shell can work out (`$DIR`, a glob, `~user`) is null.
 */
function readWords(raw) {
  var words = [];
  var word = '';
  var started = false;
  var readable = true;
  function end() {
    if (started) words.push(readable ? word : null);
    word = '';
    started = false;
    readable = true;
  }
  for (var i = 0; i < raw.length; i++) {
    var ch = raw.charAt(i);
    if (ch === '\\' && /[\r\n]/.test(raw.charAt(i + 1))) {
      i += raw.charAt(i + 1) === '\r' && raw.charAt(i + 2) === '\n' ? 2 : 1;
    } else if (isBlank(ch) || ch === '\n') {
      end();
    } else if (ch === '<' || ch === '>' || ch === '&') { // `&` only as in `&>file`
      if (/^\d+$/.test(word)) started = false; // the `2` of `2>file`
      break;
    } else if (ch === '#' && !started) {
      break;
    } else if (ch === "'") {
      var close = raw.indexOf("'", i + 1);
      started = true;
      if (close === -1) { readable = false; break; }
      word += raw.slice(i + 1, close);
      i = close;
    } else if (ch === '"') {
      started = true;
      for (i++; i < raw.length && raw.charAt(i) !== '"'; i++) {
        var q = raw.charAt(i);
        if (q === '$' || q === '`') readable = false;
        // Inside "…" a backslash escapes only these; `"C:\x"` keeps its own.
        if (q === '\\' && /[$`"\\]/.test(raw.charAt(i + 1))) q = raw.charAt(++i);
        word += q;
      }
      if (i >= raw.length) readable = false;
    } else if (ch === '~' && !started) {
      started = true;
      if (/^~(?:[\/\s]|$)/.test(raw.slice(i, i + 2))) word = os.homedir();
      else readable = false;
    } else {
      started = true;
      if (/[$`*?\[]/.test(ch)) readable = false;
      word += ch === '\\' ? raw.charAt(++i) : ch;
    }
  }
  end();
  return words;
}

/** The directory `cd <words>` leads to from `dir`, or null when that cannot be read. */
function changeDir(dir, name, words) {
  var operands = words.filter(function (w) { return w === null || !/^-[A-Za-z@-]+$/.test(w); });
  if (name === 'pushd' && operands.length < words.length) return null; // `-n` stays put
  if (operands.length === 0 && name === 'cd') return os.homedir();
  if (operands.length !== 1 || operands[0] === null || /^[-+]\d*$/.test(operands[0])) return null;
  var to = toNativePath(operands[0]);
  if (path.isAbsolute(to)) return path.resolve(to);
  return dir === null ? null : path.resolve(dir, to);
}

/** `--head "$(…)"` spelling out the branch that is used without `--head` anyway. */
var CURRENT_BRANCH_RE = /^\s*"?\$\(\s*git (?:branch --show-current|rev-parse --abbrev-ref HEAD|symbolic-ref --short HEAD)\s*\)"?(?=\s|$)/;

/**
 * The branch `--head` names for the invocation at `idx`. Null without one, and
 * undefined when only the shell can tell.
 */
function headOf(cmd, s, idx) {
  // `--body "$(cat …)"` leaves its substitution in `s`. Skip over it, so a flag
  // after it is found and one inside it is not.
  var depth = 0;
  var inTick = false;
  var flags = '';
  for (var i = idx; i < s.length; i++) {
    var ch = s.charAt(i);
    if (ch === '`') inTick = !inTick;
    else if (ch === '(') depth++;
    else if (ch === ')') { if (depth === 0) break; depth--; }
    else if (!inTick && depth === 0) {
      // Among arguments a brace is plain text, as in `--title {x}`.
      if (isSeparatorAt(s, i) && ch !== '{' && ch !== '}') break;
      flags += ch;
      continue;
    }
    flags += ' ';
  }
  // `-fH x` groups gh's value-less short flags with `-H`. The last flag wins.
  var re = /[ \t](?:--head(?=[=\s]|$)|-[defw]*H)=?/g;
  var from = -1;
  var m;
  while ((m = re.exec(flags)) !== null) from = idx + m.index + m[0].length;
  if (from === -1) return null;
  var value = cmd.slice(from, idx + flags.length);
  return CURRENT_BRANCH_RE.test(value) ? null : readWords(value)[0] || undefined;
}

/** PowerShell's spelling of what `prCreateTargets` reads, in Bash's. */
function fromPowerShell(cmd) {
  return cmd
    .replace(/@(['"])\r?\n[\s\S]*?\n\1@/g, "''") // here-string
    .replace(/`\r?\n/g, ' ')
    .replace(/`/g, ' ')
    .replace(/\\/g, '/')
    .replace(/(^|[\n;&|({])([ \t]*)(?:Set-Location|Push-Location|chdir|sl)(?=\s)/gi, '$1$2cd')
    .replace(/(^|[\n;&|({])([ \t]*)Pop-Location\b/gi, '$1$2popd');
}

/**
 * Where each `gh pr create` in `cmd` runs, and the branch it names.
 *
 * Follows `cd` the way the shell does: one inside `( … )` ends with it, and one
 * in a pipeline or the background never reaches the commands after it. One that
 * may not have run (`[ -d x ] && cd x; …`, an `if` branch) leaves `dir` null.
 * `git -C <dir>` is ignored on purpose, since it does not move `gh`.
 *
 * @param {string} cmd raw command text
 * @param {string} cwd directory the command starts in
 * @param {boolean} [powerShell] `cmd` is PowerShell, not Bash
 * @returns {Array<{dir: string|null, maybe: string[], head: string|null|undefined}>|null}
 *   `dir` is null when only the shell can tell, and `maybe` then lists the
 *   directories it may be, whether or not they exist. The whole result is null when there is too much to
 *   follow. `head` is null when absent and undefined when, like
 *   `"$BRANCH"`, only the shell can tell.
 */
function prCreateTargets(cmd, cwd, powerShell) {
  if (powerShell) cmd = fromPowerShell(cmd);
  var s = sanitizeShellData(cmd);
  var hits = findInvocations(s, MAX_INVOCATIONS + 1);
  if (hits.length > MAX_INVOCATIONS) return null;

  function scope(dir) {
    return {
      dir: dir,
      listDir: dir, // where the current `a && b` list began; `&` returns there
      tentative: false, // the last `cd` ran only if what came before it succeeded
      blocks: 0, // open `if`, loops and `{`
      cdInBlock: false,
    };
  }
  function leaveBranch() {
    if (now.cdInBlock) now.dir = null;
    now.cdInBlock = false;
  }

  var targets = [];
  var now = scope(path.resolve(toNativePath(cwd)));
  var seen = new Set([now.dir]);
  var cds = 0;
  var outer = [];
  var inTick = false;
  var prevSep = '';
  var i = 0;
  while (i < s.length && hits.length > 0) {
    var end = i;
    while (end < s.length && !isSeparatorAt(s, end)) end++;
    var sep = s.charAt(end);
    if ((sep === '&' || sep === '|') && s.charAt(end + 1) === sep) sep += sep;
    var text = s.slice(i, end);

    var wordRe = /\S+/g;
    var word;
    while ((word = wordRe.exec(text)) !== null) {
      if (/^(?:if|while|until|for|case|select)$/.test(word[0])) now.blocks++;
      else if (/^(?:else|elif|fi|done|esac)$/.test(word[0])) {
        leaveBranch();
        if (!/^el/.test(word[0])) now.blocks--;
      }
      if (CD_PREFIX_WORDS.indexOf(word[0]) === -1 && !ASSIGNMENT_RE.test(word[0])) break;
    }

    while (hits.length > 0 && hits[0] < end) {
      if (now.dir === null && seen.size > MAX_MAYBE) return null;
      targets.push({ dir: now.dir, maybe: now.dir === null ? Array.from(seen) : [], head: headOf(cmd, s, hits.shift()) });
    }

    if (word && /^(?:cd|pushd|popd)$/.test(word[0]) && prevSep !== '|' && sep !== '|') {
      if (++cds > MAX_CDS) return null;
      // An operand cut off by `{`, `(` or a backtick is one only the shell can expand.
      var unreadable = word[0] === 'popd' || /[{(`]/.test(sep);
      var words = unreadable ? [null] : readWords(cmd.slice(i + wordRe.lastIndex, end));
      now.dir = changeDir(now.dir, word[0], words);
      // From every place it may start, since an earlier `cd` may not have run.
      Array.from(seen).slice(0, MAX_MAYBE).forEach(function (from) {
        var to = changeDir(from, word[0], words);
        if (to !== null) seen.add(to);
      });
      if (prevSep === '||') now.dir = null;
      if (prevSep === '&&') now.tentative = true;
      if (now.blocks > 0) now.cdInBlock = true;
    }

    // A line may break after `&&`, `||` and `|` without ending the list.
    var listEnds = sep === ';' || sep === '&' || (sep === '\n' && (text.trim() || !/^[&|]/.test(prevSep)));
    if (sep === '&') now.dir = now.listDir;
    else if (now.tentative && (listEnds || sep === '||')) now.dir = null;
    if (listEnds || sep === '||') now.tentative = false;
    if (listEnds) now.listDir = now.dir;

    if (sep === '{') now.blocks++;
    else if (sep === '}') { leaveBranch(); now.blocks--; }
    else if (sep === '(' || (sep === '`' && !inTick)) { outer.push(now); now = scope(now.dir); }
    else if (sep === ')' || sep === '`') now = outer.pop() || scope(null);
    if (sep === '`') inTick = !inTick;
    if (sep !== '\n' || listEnds) prevSep = sep;
    i = end + sep.length;
    if (!sep) break;
  }
  return targets;
}

module.exports = {
  isPrCreateCommand: isPrCreateCommand,
  prCreateTargets: prCreateTargets,
  sanitizeShellData: sanitizeShellData,
};
