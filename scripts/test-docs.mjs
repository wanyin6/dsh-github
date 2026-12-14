// Documentation consistency check.
//
// Every count a document states must match what the source actually reports. The
// previous round shipped docs claiming 28 hygiene checks after the code had 36,
// 57 tools after there were 58, and three different assertion totals. A reader
// cannot tell which number is stale, so the docs become unreliable in exactly the
// way the plugin exists to prevent.
//
// This suite reads the real values out of the source and then greps the documents
// for any contradicting claim.
import { readFile } from 'node:fs/promises'
import { HYGIENE_CHECKS } from '../lib/scan.js'
import { ROUTINES } from '../lib/tasks.js'
import { SCOPE_PRESETS, DEFAULT_SCOPES, HIGH_RISK_SCOPES, CAPABILITY_SCOPES } from '../lib/auth.js'

let failures = 0
const check = (label, condition, detail = '') => {
  if (condition) console.log(`  ok   ${label}`)
  else {
    failures += 1
    console.log(`  FAIL ${label}${detail === '' ? '' : ` — ${detail}`}`)
  }
}

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8').catch(() => '')

// ── the real values ───────────────────────────────────────────────────────
const hygiene = HYGIENE_CHECKS.length
const hygieneLocal = HYGIENE_CHECKS.filter((row) => row.scope === 'local').length
const hygieneRemote = HYGIENE_CHECKS.filter((row) => row.scope === 'remote').length
const routines = ROUTINES.length

// The tool count comes from the test suite's own measured value, passed in as an
// argument so this file does not have to re-derive it.
const toolCount = Number(process.argv[2] ?? 0)

console.log(`source: hygiene=${hygiene} (local=${hygieneLocal}, remote=${hygieneRemote}), routines=${routines}, tools=${toolCount || 'not supplied'}, default scopes=${DEFAULT_SCOPES.join('+')}`)

// ── hygiene count ────────────────────────────────────────────────────────
{
  console.log('\n=== hygiene check count ===')
  const acceptance = await read('../docs/ACCEPTANCE.md')
  const detail = await read('../docs/DETAIL.md')

  // The claim must use the real number. A stale "28" or "20 local" is the bug.
  check('ACCEPTANCE states the real total', new RegExp(`\\b${hygiene} 项`).test(acceptance), `expected "${hygiene} 项"`)
  check('ACCEPTANCE does not claim a stale smaller count', !/\b28 项\b/.test(acceptance), 'found "28 项"')
  check('ACCEPTANCE states the real local count', new RegExp(`${hygieneLocal} 本地`).test(acceptance), `expected "${hygieneLocal} 本地"`)
  check('ACCEPTANCE states the real remote count', new RegExp(`${hygieneRemote} 远端`).test(acceptance), `expected "${hygieneRemote} 远端"`)
  check('ACCEPTANCE marks the coverage item done', /\| 10\.5 \| 36 项全覆盖 \| ✅ \|/.test(acceptance), 'the row must be ✅ once the checks exist')
  check('DETAIL states the real total', new RegExp(`### 7\\.1 ${hygiene} 项体检`).test(detail), `expected "### 7.1 ${hygiene} 项体检"`)
  check('DETAIL lists the real count in its module table', new RegExp(`${hygiene} 项体检`).test(detail))
}

// ── routines ─────────────────────────────────────────────────────────────
{
  console.log('\n=== routine count ===')
  const readme = await read('../README.md')
  // `plugin_info` reports routines; the docs must agree with the real catalogue.
  check('the routine count is consistent in README', !/\b9 个 routine\b/.test(readme) || routines === 9, `${routines} routines in source`)
  const acceptance = await read('../docs/ACCEPTANCE.md')
  check('ACCEPTANCE names the real routine count', new RegExp(`\\b${routines} 个维护 routine\\b`).test(acceptance), `expected "${routines} 个维护 routine"`)
}

// ── scope policy ─────────────────────────────────────────────────────────
{
  console.log('\n=== scope policy ===')
  const readme = await read('../README.md')
  const acceptance = await read('../docs/ACCEPTANCE.md')

  check('README does not list a removed default scope', !/Default scopes: `repo`, `read:org`, `gist`/.test(readme), 'found the old default list')
  check('README states the real default', DEFAULT_SCOPES.every((scope) => readme.includes(scope)) && /developer.*repo.*read:org/s.test(readme))
  check('README documents every preset', Object.keys(SCOPE_PRESETS).every((name) => readme.includes(`\`${name}\``)), JSON.stringify(Object.keys(SCOPE_PRESETS)))
  check('README states that high-risk scopes are never implicit', /never requested implicitly/i.test(readme))
  check('ACCEPTANCE records the smallest default', /默认 \`repo, read:org\`/.test(acceptance), 'the minimal-default row must name the real list')

  // Every high-risk scope must be absent from the default, in code and in docs.
  check('no high-risk scope is in the default', HIGH_RISK_SCOPES.every((scope) => !DEFAULT_SCOPES.includes(scope)), JSON.stringify(DEFAULT_SCOPES))
}

// ── the workflow capability rule ─────────────────────────────────────────
{
  console.log('\n=== the workflow capability rule ===')
  const readme = await read('../README.md')
  const fixes = await read('../docs/FIXES.md')
  const workflowRow = CAPABILITY_SCOPES.find((row) => row.capability === 'modify a workflow file')
  check('the workflow capability is all-of in source', JSON.stringify(workflowRow.allOf) === JSON.stringify(['repo', 'workflow']), JSON.stringify(workflowRow))
  check('the workflow capability has no any-of fallback', (workflowRow.anyOf ?? []).length === 0, JSON.stringify(workflowRow.anyOf))
  check('README states workflow is required in addition to repo', /in addition to|requires.*workflow.*repo|`repo` alone does not grant/i.test(readme) || /ci.*modify workflow files/i.test(readme), 'the ci preset is described as what adds workflow')
  check('FIXES records the rule and its reason', /allOf.*repo.*workflow|repo` alone can/.test(fixes), 'the fix note must explain why anyOf was wrong')
}

// ── assertion totals ─────────────────────────────────────────────────────
{
  console.log('\n=== test baseline ===')
  const files = {
    readme: await read('../README.md'),
    detail: await read('../docs/DETAIL.md'),
    fixes: await read('../docs/FIXES.md'),
    acceptance: await read('../docs/ACCEPTANCE.md'),
  }
  // A specific stale total is the signal; whatever the real total is now, these
  // numbers are known to be from an earlier round.
  const stale = ['164 assertions', '329 断言', '345 assertions', '349 as', '0 of 5 suites', '0 of 9 suites']
  for (const [name, text] of Object.entries(files)) {
    const found = stale.filter((needle) => text.includes(needle))
    check(`${name} carries no stale assertion total`, found.length === 0, JSON.stringify(found))
  }
  check('every doc that states a baseline states the same one', (() => {
    // Only a baseline claim counts: the word "assertions" also appears in prose
    // about the code-review detector ("2 assertion(s) removed"), which is not a
    // test baseline and must not be compared against one.
    const live = [files.readme, files.detail].flatMap((text) => {
      const out = []
      for (const match of text.matchAll(/\*\*(\d+) assertions passed/gi)) out.push(match[1])
      for (const match of text.matchAll(/(\d+) assertions, 0 failures/gi)) out.push(match[1])
      return out
    })
    if (live.length === 0) return false
    return new Set(live).size === 1
  })())
}

// ── tool count ───────────────────────────────────────────────────────────
{
  console.log('\n=== tool count ===')
  const readme = await read('../README.md')
  if (toolCount > 0) {
    const stated = /(\d+) tools in total/.exec(readme)
    check('README states the real tool count', stated !== null && Number(stated[1]) === toolCount, `README says ${stated?.[1]}, source has ${toolCount}`)
  } else {
    console.log('  ..   tool count not supplied; run through test-all.mjs for the full check')
  }
}

// ── no document promises a feature the code lacks ────────────────────────
{
  console.log('\n=== promised tools exist ===')
  const readme = await read('../README.md')
  const declared = [...readme.matchAll(/`(github_[a-z_]+)`/g)].map((match) => match[1])
  const index = await read('../index.js')
  const missing = [...new Set(declared)].filter((name) => !index.includes(`name: '${name.replace(/^github_/, '')}'`))
  check('every tool README names is registered in index.js', missing.length === 0, JSON.stringify(missing))
}

console.log(failures === 0 ? '\ndocumentation: all checks passed' : `\ndocumentation: ${failures} check(s) failed`)
process.exitCode = failures === 0 ? 0 : 1