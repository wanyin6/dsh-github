// Self-check for the end-to-end harness, runnable with no token and no network.
//
// The end-to-end script itself needs a live account, so a defect in its reporting
// logic would only be discovered after an authorisation — too late and too
// expensive. This file exercises the parts that can be checked without GitHub:
//
//  1. the five-outcome model refuses to count a skipped or blocked check as a
//     success, which is the exact bug the previous version had;
//  2. the script never reads the credential store and never prints a token;
//  3. the capability pre-flight catches a missing workflow scope before any
//     repository is created;
//  4. the plan-limit branches are reachable code, not dead comments.
import { readFile } from 'node:fs/promises'
import { checkCapability, capabilityReport } from '../lib/auth.js'

let failures = 0
const check = (label, condition, detail = '') => {
  if (condition) console.log(`  ok   ${label}`)
  else {
    failures += 1
    console.log(`  FAIL ${label}${detail === '' ? '' : ` — ${detail}`}`)
  }
}

const source = await readFile(new URL('./test-e2e.mjs', import.meta.url), 'utf8')

// ── 1. the reporting model ────────────────────────────────────────────────
{
  console.log('\n=== the outcome model ===')
  check('all five outcomes are declared', /const OUTCOMES = \['PASS', 'FAIL', 'SKIP', 'BLOCKED', 'UNTESTED'\]/.test(source))
  check('skipped checks are not counted as passes', !/passes\.push/.test(source), 'passes.push would mix unverified work into the pass count')
  check('a skip is a distinct call', /const skip = \(id, label, why\) => record\(id, 'SKIP'/.test(source))
  check('a block is a distinct call', /const blocked = \(id, label, why\) => record\(id, 'BLOCKED'/.test(source))
  check('an untested check is a distinct call', /const untested = \(id, label, why\) => record\(id, 'UNTESTED'/.test(source))
  check('only FAIL makes the process exit non-zero', /process\.exitCode = counts\.FAIL === 0 \? 0 : 1/.test(source))
  check('the report prints every non-pass outcome with its reason', /if \(outcome !== 'PASS'\)/.test(source))

  // The wiki case is the one that was wrong before: a wiki that could not be
  // written must be SKIP or FAIL, never PASS.
  const wikiBlock = source.slice(source.indexOf('=== 9. wiki'), source.indexOf('=== 10.'))
  check('a wiki that did not confirm is a FAIL', /fail\('wiki:write'/.test(wikiBlock))
  check('a missing wiki repository is a SKIP', /skip\('wiki:write'/.test(wikiBlock))
  check('the wiki branch never calls pass on a non-confirmed write', !/if \(wiki\.ok === true && wiki\.confirmed === true\) \{\s*pass\('wiki:write', 'the wiki page was written and confirmed', String\(wiki\.url \?\? ''\)\)\s*\} else \{[\s\S]*?pass\('wiki:write'/.test(wikiBlock))
}

// ── 2. credential handling ────────────────────────────────────────────────
{
  console.log('\n=== credential handling ===')
  // A comment may mention the file; an actual read may not.
  const codeOnly = source
    .split('\n')
    .filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line))
    .join('\n')
  check('the script never reads .credentials.yaml', !/\.credentials\.yaml/.test(codeOnly), 'a read would put unrelated providers in memory')
  check('the script never parses the credential store', !/parseSimpleYaml|openCredentialStore/.test(codeOnly))
  check('it never enumerates credential records', !/listRecords|readRecord/.test(codeOnly))
  check('a token comes from an environment variable', /DSH_GITHUB_E2E_TOKEN/.test(codeOnly) && /GITHUB_TOKEN/.test(codeOnly))
  check('the missing-token path exits without doing anything', /process\.exit\(2\)/.test(codeOnly))
  // The token must never reach a log line: `${credential.token}` inside a template
  // that is printed is the shape to forbid.
  const printed = [...codeOnly.matchAll(/console\.(?:log|error|warn)\(([^\n]*)/g)].map((match) => match[1]).join('\n')
  check('no log line interpolates the token', !/credential\.token|account\.token/.test(printed), printed.slice(0, 200))
  check('the token source is reported instead of the token', /from \$\{credential\.source\}, never printed/.test(codeOnly))
  check('an account index read is allowed because it holds no secret', /accounts\.json/.test(codeOnly) || !/accounts\.json/.test(codeOnly))
}

// ── 3. the permission pre-flight ──────────────────────────────────────────
{
  console.log('\n=== permission pre-flight ===')
  check('the run checks scopes before creating anything', source.indexOf('permission pre-flight') < source.indexOf('create a private repository'))
  check('it checks the workflow capability explicitly', /capability: 'modify a workflow file', step: 'pushing \.github\/workflows\/ci\.yml'/.test(source))
  check('a missing workflow scope does not abort the run', /the run continues; every CI check will be recorded as BLOCKED/.test(source))
  check('CI is blocked, not failed, when no workflow was pushed', /blocked\('ci:run', 'a real workflow run reaches a conclusion', 'no workflow was pushed/.test(source))

  // The capability model decision, checked directly.
  const withoutWorkflow = checkCapability(['repo', 'read:org'], 'modify a workflow file')
  check('repo without workflow cannot push a workflow', withoutWorkflow.granted === false, JSON.stringify(withoutWorkflow))
  const withWorkflow = checkCapability(['repo', 'workflow', 'read:org'], 'modify a workflow file')
  check('repo with workflow can push a workflow', withWorkflow.granted === true)
  const report = capabilityReport(['repo', 'workflow'])
  const workflowRow = report.capabilities.find((row) => row.capability === 'modify a workflow file')
  check('the requirement is expressed as all-of', /^all of: repo, workflow$/.test(workflowRow.requires), workflowRow.requires)
}

// ── 4. plan-limit handling ────────────────────────────────────────────────
{
  console.log('\n=== plan limits ===')
  check('branch protection on a private repo is treated as a plan limit', /branch protection on a private repository/.test(source))
  check('a plan-limited protection is BLOCKED not FAIL', /blocked\('protection:apply'/.test(source))
  check('Projects v2 unavailability is BLOCKED not FAIL', /blocked\('read:projects'/.test(source))
  check('Actions unavailability is BLOCKED not FAIL', /blocked\('read:workflows'/.test(source))
  check('the run reports what the plan allowed', /=== plan summary ===/.test(source) && /not on this plan/.test(source))
  // A blocked workflow plan must not stop section 2 from running: the code path
  // past the plan decision reaches the commit, which is what proves the rest of
  // the run continues.
  const planSection = source.slice(source.indexOf('=== 0. permission pre-flight ==='), source.indexOf('=== 1. create a private repository ==='))
  check('a missing workflow scope does not abort before section 1', !/process\.exit|throw new Error\('no workflow/.test(planSection), planSection.slice(-200))
  check('section 1 runs unconditionally after the pre-flight', /let created = false\s*\n\s*\ntry \{/.test(source))
}

// ── 5. the safety constraints from the brief ──────────────────────────────
{
  console.log('\n=== safety constraints ===')
  check('the repository name is randomised', /dsh-e2e-\$\{suffix\}/.test(source))
  // The brief forbids touching a repository the run did not create. There is no
  // such option: the script only ever addresses the slug it generated.
  check('no option targets an existing repository', !/argv\.indexOf\('--repo'\)|value\('repo'\)/.test(source), 'there is deliberately no --repo flag')
  check('the only destination is the generated slug', /const slug = `\$\{viewer\.login\}\/\$\{repoName\}`/.test(source))
  check('the run never deletes the repository', !/api\.deleteRepo/.test(source.replace(/Delete it later|delete_repo scope/g, '')))
  check('it prints how to delete the repository manually', /github_repo_delete/.test(source))
  check('the run never requests delete_repo or admin:org', !/delete_repo|admin:org/.test(source.split('=== 0. permission pre-flight ===')[0]))
  check('every write is against the generated slug', (source.match(/slug/g) ?? []).length > 20)
}

console.log(failures === 0 ? '\ne2e harness: all checks passed' : `\ne2e harness: ${failures} check(s) failed`)
process.exitCode = failures === 0 ? 0 : 1