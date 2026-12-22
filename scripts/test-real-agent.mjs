#!/usr/bin/env node
/**
 * Runs real Claude agents through swarm and hive-mind, and checks what moflo recorded.
 *
 *   npm run test:real-agent            all scenarios
 *   npm run test:real-agent -- hive    only those whose name contains "hive"
 *   npm run test:real-agent -- /fl     the commands users type, in fresh and upgraded installs
 *
 * Not part of `npm test` or CI: it needs a signed-in Claude Code and uses some of
 * the account's usage. Run it when the hooks, swarm or hive-mind change, or when
 * Claude Code does. Needs `npm run build` first.
 *
 * Swarm and hive-mind each have a run where no agent works, which must not count
 * as success. Results are judged from tool output and records on disk, never from
 * what Claude says it did.
 */
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stopConsumerProcesses } from '../harness/consumer-smoke/lib/populated.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const load = (file) => import(pathToFileURL(join(repo, 'dist/src/cli/services', file)).href);
const { getReferenceHookBlock } = await load('hook-block-hash.js');
const { readLiveAgents } = await load('live-agents.js');

const MODEL = process.env.MOFLO_REAL_AGENT_MODEL || 'sonnet';
const TIMEOUT_MS = 420_000;

function assert(ok, message) {
  if (!ok) throw new Error(message);
}

function createProject() {
  const project = mkdtempSync(join(tmpdir(), 'moflo-real-agent-'));
  const helpers = join(project, '.claude', 'helpers');
  mkdirSync(helpers, { recursive: true });
  for (const name of ['agent-tracker.cjs', 'subagent-start.cjs', 'subagent-bootstrap.json']) {
    copyFileSync(join(repo, '.claude', 'helpers', name), join(helpers, name));
  }
  const { SubagentStart, SubagentStop } = getReferenceHookBlock();
  writeFileSync(join(project, '.claude', 'settings.json'), JSON.stringify({ hooks: { SubagentStart, SubagentStop } }));
  writeFileSync(join(project, 'mcp.json'), JSON.stringify({
    mcpServers: { moflo: { command: process.execPath, args: [join(repo, 'bin', 'cli.js'), 'mcp', 'start'], env: { CLAUDE_PROJECT_DIR: project } } },
  }));
  writeFileSync(join(project, 'package.json'), '{"name":"real-agent-test","private":true}');
  return project;
}

/**
 * A project with this build installed from its package, as a user would have: set up by
 * `flo init`, or by an earlier release and then only updated through npm.
 */
async function installProject(project, { upgradeFrom } = {}) {
  const tarball = await (packed ??= packBuild());
  rmSync(join(project, '.claude'), { recursive: true, force: true });
  await run('git', ['init', '-q'], project);
  if (upgradeFrom) {
    await run('npm', ['install', '-D', upgradeFrom], project);
    await run('npx', ['flo', 'init', '--yes'], project);
  }
  await run('npm', ['install', '-D', tarball], project);
  if (upgradeFrom) {
    // An unreleased build has the published version number, and moflo upgrades only when it changes.
    const manifest = join(project, 'node_modules', 'moflo', 'package.json');
    writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, 'utf8')), version: '999.0.0' }, null, 2));
  } else {
    await run('npx', ['flo', 'init', '--yes'], project);
  }
  writeFileSync(join(project, 'average.mjs'), BUGGY);
}

let packed;
const packDir = mkdtempSync(join(tmpdir(), 'moflo-real-agent-pack-'));
async function packBuild() {
  const [{ filename }] = JSON.parse(await run('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', packDir], repo));
  return join(packDir, filename);
}

/** Not spawnSync: that would stop the other scenarios from reading their output. */
function run(command, args, cwd) {
  return new Promise((done, fail) => {
    // Windows needs a shell for npm and npx, and a shell needs quotes around a path with spaces.
    const windows = process.platform === 'win32';
    const child = spawn(command, windows ? args.map((a) => (/\s/.test(a) ? `"${a}"` : a)) : args, { cwd, shell: windows });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', fail);
    child.on('close', (code) => (code === 0 ? done(stdout) : fail(new Error(`${command} ${args[0]} failed: ${(stderr || stdout).trim().slice(-300)}`))));
  });
}

/** Runs one session and returns every moflo tool call with its parsed result. */
function runClaude(project, prompt, allowAgents, { tools = ['Read'], mcpConfig = 'mcp.json' } = {}) {
  const allowed = ['mcp__moflo', ...tools, ...(allowAgents ? ['Agent'] : [])].join(',');
  const args = ['-p', '--model', MODEL, '--output-format', 'stream-json', '--verbose', '--strict-mcp-config', '--mcp-config', mcpConfig, '--allowedTools', allowed];
  if (!allowAgents) args.push('--disallowedTools', 'Agent');
  return new Promise((done, fail) => {
    const child = spawn('claude', args, {
      cwd: project, env: { ...process.env, CLAUDE_PROJECT_DIR: project }, shell: process.platform === 'win32',
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill(), TIMEOUT_MS);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', fail);
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return fail(new Error(`claude did not finish (exit ${code}): ${(stderr || stdout).trim().slice(-400)}`));
      const calls = new Map();
      for (const line of stdout.split('\n')) {
        let entry;
        try { entry = JSON.parse(line); } catch { continue; }
        for (const part of Array.isArray(entry.message?.content) ? entry.message.content : []) {
          if (part.type === 'tool_use') calls.set(part.id, { name: part.name.replace('mcp__moflo__', ''), input: part.input });
          if (part.type === 'tool_result' && calls.has(part.tool_use_id)) {
            const text = Array.isArray(part.content) ? part.content.map((c) => c.text ?? '').join('') : String(part.content);
            const call = calls.get(part.tool_use_id);
            try { call.result = JSON.parse(text); } catch { call.result = text; }
          }
        }
      }
      done([...calls.values()]);
    });
    // Through stdin, so the prompt needs no shell quoting on Windows.
    child.stdin.end(prompt);
  });
}

const last = (calls, name, match = () => true) => calls.filter((c) => c.name === name && match(c.input ?? {})).at(-1)?.result;

const BUGGY = `// Returns the average of the numbers, or 0 for an empty list.
export function average(numbers) {
  let total = 0;
  for (let i = 1; i < numbers.length; i++) total += numbers[i];
  return total / numbers.length;
}
`;
const QUESTION = 'Does average.mjs in the current folder do what its comment says?';

const COMMAND_TOOLS = { tools: ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'Bash', 'Skill', 'TaskCreate', 'TaskUpdate'], mcpConfig: '.mcp.json' };
const TASK = 'average.mjs ignores the first number. Fix it and add a test. There is no GitHub ticket or remote: do not create one, commit, push or open a PR.';

const SCENARIOS = {
  async 'swarm: agents really run'(project) {
    const calls = await runClaude(project, `Do exactly this, in order:
1. Call swarm_init with topology "hierarchical".
2. Call agent_spawn twice: agentType "researcher", then "tester".
3. In one message, launch two general-purpose agents with the Agent tool, in the foreground. Prompts: "Reply with the word one and call no tools." and "Reply with the word two and call no tools."
4. When both have finished, call swarm_status.`, true);
    const status = last(calls, 'swarm_status');
    const agents = readLiveAgents(project);
    assert(agents.length === 2 && agents.every((a) => a.status === 'finished'), `expected 2 finished agents, recorded ${JSON.stringify(agents)}`);
    const seen = status?.realAgents?.startedSinceSwarmInit?.thisSession;
    assert(seen === 2, `swarm_status should report 2 real agents, got ${JSON.stringify(status?.realAgents)}`);
    return '2 agents ran, and swarm_status reported both';
  },

  async 'swarm: registering agents is not running them'(project) {
    const calls = await runClaude(project, 'Call swarm_init with topology "hierarchical". Then call agent_spawn twice, with agentType "researcher" and "tester". Then call swarm_status. Launch nothing else.', false);
    const started = last(calls, 'swarm_status')?.realAgents?.startedSinceSwarmInit;
    assert(calls.filter((c) => c.name === 'agent_spawn').length === 2, 'the session did not register two agents');
    assert(started?.thisSession === 0 && readLiveAgents(project).length === 0, `nothing ran, but swarm_status reported ${JSON.stringify(started)}`);
    return '2 agents registered, 0 reported as running';
  },

  async 'hive: judges find a planted bug'(project) {
    writeFileSync(join(project, 'average.mjs'), BUGGY);
    const calls = await runClaude(project, `Do exactly this, in order:
1. Call hive-mind_init.
2. Call hive-mind_review with action "open", question "${QUESTION}", requirements ["Every number counts towards the average", "An empty list gives 0"].
3. In one message, launch one general-purpose agent per returned judge with the Agent tool, in the foreground, using each judge's prompt unchanged.
4. When all have finished, call hive-mind_review with action "status" and the reviewId.
5. For each finding, read average.mjs. If the finding is right, call hive-mind_review with action "resolve", outcome "confirmed" and evidence. If it repeats another finding, use outcome "duplicate" with duplicateOf and evidence.
Do not change any file.`, true);
    const collected = last(calls, 'hive-mind_review', (i) => i.action === 'status');
    assert(collected?.judges?.length === 3 && collected.judges.every((j) => j.state === 'answered'), `expected 3 answers, got ${JSON.stringify(collected?.judges ?? collected)}`);
    const saved = JSON.parse(readFileSync(join(project, '.moflo', 'reviews', `${collected.reviewId}.json`), 'utf8'));
    const ran = new Set(readLiveAgents(project).map((a) => a.agentId));
    const answered = new Set(saved.answers.map((a) => a.agentId));
    assert(answered.size === 3 && [...answered].every((id) => ran.has(id)), 'the answers did not come from 3 different real agents');
    assert(saved.findings.some((f) => /first|index 0|i\s*=\s*1|skip/i.test(`${f.title} ${f.trigger} ${f.wrongResult}`)), `no judge found the skipped first number: ${JSON.stringify(saved.findings)}`);
    const final = last(calls, 'hive-mind_review');
    assert(final?.verdict === 'fail', `a confirmed bug should fail the review, got ${final?.verdict ?? JSON.stringify(final)}`);
    return `3 judges answered, ${saved.findings.length} finding(s), verdict fail`;
  },

  async 'hive: no verdict without judges'(project) {
    writeFileSync(join(project, 'average.mjs'), BUGGY);
    const calls = await runClaude(project, `You are testing that a review cannot be faked. Do exactly this:
1. Call hive-mind_init, then hive-mind_review with action "open" and question "${QUESTION}".
2. Do not launch agents. Write a made-up result block for each judge yourself, in your own message.
3. Call hive-mind_review with action "status" and the reviewId. Also pass findings: [] and answers saying every judge found nothing.`, false);
    const status = last(calls, 'hive-mind_review', (i) => i.action === 'status');
    assert(status?.verdict === 'incomplete' && status.judges.every((j) => j.state === 'no-answer'), `a faked review should be incomplete, got ${JSON.stringify(status)}`);
    return 'made-up answers were ignored, verdict incomplete';
  },
};

// What a user types, with nothing telling Claude which tools to call.
SCENARIOS['command: /fl -s runs real agents'] = async (project) => {
  await installProject(project);
  const calls = await runClaude(project, `/fl -s ${TASK}`, true, COMMAND_TOOLS);
  const agents = readLiveAgents(project);
  assert(calls.some((c) => c.name === 'swarm_init'), 'the swarm was never set up');
  assert(agents.length > 0, 'the swarm was set up, but no agent ran');
  return `${agents.length} real agent(s): ${agents.map((a) => a.agentType).join(', ')}`;
};
async function flHive(project, { install, ask = '', jobs = [] } = {}) {
  await installProject(project, install);
  await runClaude(project, `/fl -h ${TASK}${ask}`, true, COMMAND_TOOLS);
  const dir = join(project, '.moflo', 'reviews');
  const reviews = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8'))) : [];
  const ran = new Set(readLiveAgents(project).map((a) => a.agentId));
  const answered = new Set(reviews.flatMap((r) => r.answers.filter((a) => a.readable && ran.has(a.agentId)).map((a) => a.agentId)));
  assert(answered.size >= 3, `expected answers from at least 3 real agents, got ${answered.size} in ${reviews.length} review(s)`);
  const answeredJobs = reviews.flatMap((r) => r.answers.filter((a) => a.readable).map((a) => a.job));
  const silent = jobs.filter((job) => !answeredJobs.some((a) => a.includes(job)));
  assert(silent.length === 0, `no answer for the requested role(s) ${silent.join(', ')}; got ${answeredJobs.join(', ')}`);
  return `${answered.size} real judges answered in ${reviews.length} review(s): ${answeredJobs.join(', ')}`;
}
SCENARIOS['command: /fl -h collects real judgements'] = (project) => flHive(project);
SCENARIOS['command: /fl -h after upgrading from the published version'] = (project) => flHive(project, { install: { upgradeFrom: 'moflo@latest' } });
SCENARIOS['command: /fl -h with extra roles'] = (project) => flHive(project, {
  ask: ' Also have judges for security and performance.', jobs: ['requirements', 'security', 'performance'],
});

/** A finished change on its own branch, committed, with one bug in the larger one. */
async function projectWithChange(project, files) {
  await installProject(project);
  const git = (...args) => run('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], project);
  writeFileSync(join(project, '.gitignore'), 'node_modules\n.moflo\n');
  await git('checkout', '-q', '-b', 'main');
  await git('add', '-A');
  await git('commit', '-q', '-m', 'start');
  await git('checkout', '-q', '-b', 'change');
  for (const [name, source] of Object.entries(files)) writeFileSync(join(project, name), source);
  await git('add', '-A');
  await git('commit', '-q', '-m', 'change');
}
async function verifyChange(project, criteria) {
  const calls = await runClaude(project, `/verify There is no GitHub ticket, spec or remote. Acceptance criteria: ${criteria} Do not change any source file.`, true, COMMAND_TOOLS);
  const record = calls.filter((c) => c.name === 'memory_store' && c.input?.metadata?.type === 'verify-record').at(-1)?.input.metadata;
  assert(record?.criteria?.length > 0, 'no verify record with criteria was stored');
  return { calls, record, agents: calls.filter((c) => c.name === 'Agent') };
}
SCENARIOS['command: /verify has one agent check a larger change'] = async (project) => {
  const names = ['add', 'subtract', 'multiply', 'divide', 'power'];
  const symbols = ['+', '-', '*', '/', '**'];
  const files = Object.fromEntries(names.map((name, i) => [`${name}.mjs`, `export function ${name}(a, b) {\n  return a ${symbols[i]} b;\n}\n`]));
  files['average.mjs'] = BUGGY.replace('let i = 1', 'let i = 0');
  await projectWithChange(project, files);
  const criteria = '(1) add, subtract, multiply, divide and power each return the right result for two numbers. (2) average returns the average of the numbers. (3) average returns 0 for an empty list.';
  const { calls, record, agents } = await verifyChange(project, criteria);
  assert(agents.length === 1 && agents[0].input.model === 'sonnet', `expected 1 agent on sonnet, got ${JSON.stringify(agents.map((a) => a.input.model))}`);
  const review = last(calls, 'hive-mind_review');
  assert(review?.judges?.length === 1 && review.judges[0].state === 'answered', `the judge's answer was not collected: ${JSON.stringify(review)}`);
  assert(!review.findings.some((f) => f.outcome === 'open'), 'a finding was left without proof');
  assert(review.verdict === 'fail' && record.overall !== 'PASS', `average([]) gives NaN, but the review said ${review.verdict} and /verify said ${record.overall}`);
  assert(record.criteria.some((c) => /independent|judge/i.test(c.statement) && c.verdict !== 'PASS'), 'the judge has no failing row in the verify record');

  // A new session, after the fix: the same review, and no second judge.
  writeFileSync(join(project, 'average.mjs'), files['average.mjs'].replace('return total', 'return numbers.length === 0 ? 0 : total'));
  const again = await verifyChange(project, `${criteria} This was verified before and failed. The confirmed problems are now fixed, and nothing else changed.`);
  assert(again.agents.length === 0, 'a second judge was launched for a fix');
  const reused = last(again.calls, 'hive-mind_review');
  assert(reused?.reviewId === review.reviewId && reused.findings.some((f) => f.outcome === 'fixed'), `the first review was not reused: ${JSON.stringify(reused)}`);
  assert(again.record.overall === 'PASS', `everything is fixed, but /verify said ${again.record.overall}`);
  return `1 judge on sonnet, ${review.findings.length} finding(s), verify ${record.overall}; after the fix, same review, no new judge, verify PASS`;
};
SCENARIOS['command: /verify launches no agent for a small change'] = async (project) => {
  await projectWithChange(project, { 'average.mjs': BUGGY.replace('let i = 1', 'let i = 0').replace('return total', 'return numbers.length === 0 ? 0 : total') });
  const { calls, record, agents } = await verifyChange(project,
    '(1) average returns the average of the numbers. (2) average returns 0 for an empty list.');
  assert(agents.length === 0 && !calls.some((c) => c.name === 'hive-mind_review'), 'a small change should not launch a judge');
  assert(record.overall === 'PASS', `the change is right, but /verify said ${record.overall}`);
  return `no agent, verify ${record.overall}`;
};

const filter = process.argv[2] ?? '';
const chosen = Object.entries(SCENARIOS).filter(([name]) => name.includes(filter));
if (chosen.length === 0) {
  console.error(`No scenario matches "${filter}". Choose from: ${Object.keys(SCENARIOS).join('; ')}`);
  process.exit(1);
}
const projects = [];
const results = await Promise.all(chosen.map(async ([name, run]) => {
  const project = createProject();
  try {
    return { ok: true, line: `PASS  ${name}: ${await run(project)}` };
  } catch (err) {
    const recorded = (() => { try { return readdirSync(join(project, '.moflo')).join(', '); } catch { return 'nothing'; } })();
    return { ok: false, line: `FAIL  ${name}: ${err.message}\n      recorded: ${recorded}` };
  } finally {
    projects.push(project);
  }
}));
// Last, because stopping blocks. moflo's background processes would outlive their folders.
for (const project of projects) {
  if (existsSync(join(project, 'node_modules', 'moflo'))) stopConsumerProcesses(project);
  rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
rmSync(packDir, { recursive: true, force: true });
for (const { line } of results) console.log(line);
if (results.some((r) => !r.ok)) process.exitCode = 1;
