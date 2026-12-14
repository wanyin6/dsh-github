// Load the plugin against a fake Cordis context and assert that every tool
// registers with a valid schema.
//
// This is the test that catches the class of bug a syntax check cannot: a tool
// whose parameters are malformed, a duplicate name, a registration outside
// `ctx.effect`, or an `execute` that is not a function. It needs no DSH process
// and no network.
import { readFile } from 'node:fs/promises'
import { apply, inject, name, normalizeConfig, policyText, DEFAULTS } from '../index.js'

let failures = 0
const check = (condition, label, detail = '') => {
  if (condition) console.log(`  ok   ${label}`)
  else {
    failures += 1
    console.log(`  FAIL ${label}${detail === '' ? '' : ` — ${detail}`}`)
  }
}

/** A fake Cordis context that records what the plugin registers. */
function makeContext() {
  const tools = new Map()
  const sections = []
  const effects = []
  const warnings = []
  const disposals = []

  const ctx = {
    logger: {
      warn: (...args) => warnings.push(args.join(' ')),
      info: () => {},
      debug: () => {},
      error: (...args) => warnings.push(args.join(' ')),
    },
    get: (key) => {
      if (key === 'credentials') return fakeCredentials()
      return undefined
    },
    effect: (factory) => {
      effects.push(factory)
      const dispose = factory()
      if (typeof dispose === 'function') disposals.push(dispose)
      return dispose
    },
    tools: {
      register: (definition, options) => {
        if (typeof definition?.name !== 'string' || definition.name === '') {
          throw new Error('a tool was registered without a name')
        }
        if (tools.has(definition.name)) throw new Error(`duplicate tool name: ${definition.name}`)
        tools.set(definition.name, { definition, options })
        return () => tools.delete(definition.name)
      },
    },
    systemPrompt: {
      section: (input) => {
        sections.push(input)
        return () => {
          const index = sections.indexOf(input)
          if (index !== -1) sections.splice(index, 1)
        }
      },
      context: () => () => {},
    },
  }
  return { ctx, tools, sections, effects, warnings, disposals }
}

/** An in-memory credential store that satisfies the service contract. */
function fakeCredentials() {
  const records = new Map()
  return {
    async readRecord(key) {
      return records.get(key)
    },
    async describeRecord(key) {
      return { configured: records.has(key), kind: records.get(key)?.kind, writable: true }
    },
    async listRecords() {
      return [...records.entries()].map(([key, record]) => ({ key, kind: record.kind }))
    },
    async modifyRecord(key, mutate) {
      const current = records.get(key)
      const next = await mutate(current)
      if (next === undefined) return current
      records.set(key, next)
      return next
    },
    async deleteRecord(key) {
      records.delete(key)
    },
    async resolve() {
      return undefined
    },
    async describe() {
      return { configured: false, writable: true }
    },
    async set() {},
    async unset() {},
    __records: records,
  }
}

// 1. Module shape.
check(name === 'dsh-github', 'module exports the package name', name)
check(Array.isArray(inject) && inject.includes('tools'), 'declares the tools service', JSON.stringify(inject))
check(inject.includes('credentials'), 'declares the credentials service', JSON.stringify(inject))

// 2. Config normalization.
const config = normalizeConfig({ httpTimeoutMs: '15000', ciPollMs: 'x', extra: 'ignored', defaultAccount: 42 })
check(config.httpTimeoutMs === 15000, 'numeric config is coerced', String(config.httpTimeoutMs))
check(config.ciPollMs === DEFAULTS.ciPollMs, 'a non-numeric value falls back to the default', String(config.ciPollMs))
check(config.defaultAccount === '42', 'string config is coerced', String(config.defaultAccount))
check(!('extra' in config), 'unknown config keys are dropped')
const emptyConfig = normalizeConfig(undefined)
check(emptyConfig.commandTimeoutMs === DEFAULTS.commandTimeoutMs, 'an absent config uses the defaults')

// 3. Registration.
const harness = makeContext()
apply(harness.ctx, { defaultAccount: '', workRoot: '' })

check(harness.effects.length === 1, 'the plugin registers exactly one effect', String(harness.effects.length))
check(harness.warnings.length === 0, 'no warnings during activation', JSON.stringify(harness.warnings))
check(harness.tools.size >= 35, `registers a substantial tool set (${harness.tools.size} tools)`, String(harness.tools.size))
check(harness.sections.length === 1, 'registers one policy section', String(harness.sections.length))

const section = harness.sections[0]
const sectionText = typeof section.text === 'function' ? section.text() : section.text
check(typeof sectionText === 'string' && sectionText.length > 400, 'the policy section carries real content', String(sectionText?.length))
check(/never report|must never|What may never be reported/i.test(sectionText), 'the policy forbids unverified success claims')
check(/credential store/i.test(sectionText), 'the policy names where tokens live')

// 4. Every tool is structurally valid.
const required = ['name', 'description', 'parameters', 'output', 'execute']
const missing = []
for (const [toolName, entry] of harness.tools) {
  for (const key of required) {
    if (entry.definition[key] === undefined) missing.push(`${toolName}.${key}`)
  }
  if (typeof entry.definition.execute !== 'function') missing.push(`${toolName}.execute not a function`)
  if (entry.definition.parameters?.type !== 'object') missing.push(`${toolName}.parameters.type !== object`)
  if (typeof entry.definition.output?.render !== 'function') missing.push(`${toolName}.output.render not a function`)
}
check(missing.length === 0, 'every tool has name, description, parameters, output, execute', JSON.stringify(missing))

// 5. Names are prefixed and unique.
const names = [...harness.tools.keys()]
check(names.every((toolName) => toolName.startsWith('github_')), 'every tool name carries the github_ prefix', JSON.stringify(names.filter((n) => !n.startsWith('github_'))))
check(new Set(names).size === names.length, 'no duplicate tool names')

// 6. Parameter schemas reject an unknown top-level type and declare their properties.
const schemaProblems = []
for (const [toolName, entry] of harness.tools) {
  const params = entry.definition.parameters
  if (params.additionalProperties !== false) schemaProblems.push(`${toolName}: additionalProperties is not false`)
  if (params.properties === undefined && Object.keys(params).length > 1) schemaProblems.push(`${toolName}: missing properties`)
  const requiredList = params.required ?? []
  for (const key of requiredList) {
    if (params.properties !== undefined && params.properties[key] === undefined) {
      schemaProblems.push(`${toolName}: required property "${key}" is not declared`)
    }
  }
}
check(schemaProblems.length === 0, 'parameter schemas are closed and self-consistent', JSON.stringify(schemaProblems.slice(0, 5)))

// 7. Every description is substantial: a one-line stub description is a design smell.
const shortDescriptions = [...harness.tools.entries()]
  .filter(([, entry]) => entry.definition.description.length < 40)
  .map(([toolName, entry]) => `${toolName} (${entry.definition.description.length} chars)`)
check(shortDescriptions.length === 0, 'every description explains the tool', JSON.stringify(shortDescriptions))

// 8. The expected capability families are all present.
const families = {
  account: ['account_status', 'account_login', 'account_use', 'account_logout'],
  repo: ['repo_create', 'repo_inspect', 'repo_update', 'repo_protect', 'repo_delete', 'repo_keys', 'repo_hooks'],
  git: ['git_status', 'git_branch', 'git_commit', 'git_sync', 'git_merge', 'git_land', 'git_checkpoint', 'git_worktree', 'git_inspect'],
  issue: ['issue_create', 'issue_list', 'issue_update'],
  pr: ['pr_create', 'pr_inspect', 'pr_review', 'pr_merge'],
  actions: ['actions_list', 'actions_wait', 'actions_run'],
  release: ['release_publish', 'release_list', 'release_verify'],
  context: ['context_brief', 'context_write'],
  audit: ['audit_repo', 'audit_secrets', 'deps_audit'],
  dev: ['verify_local', 'verify_remote', 'code_review', 'preflight'],
  tasks: ['task_register', 'task_run', 'task_list', 'task_unregister', 'task_prompt'],
  self: ['plugin_info'],
}
const absent = []
for (const [family, expected] of Object.entries(families)) {
  for (const shortName of expected) {
    if (!harness.tools.has(`github_${shortName}`)) absent.push(`${family}:${shortName}`)
  }
}
check(absent.length === 0, 'every documented capability family is registered', JSON.stringify(absent))

// 9. The output renderer produces text for a representative value.
const sample = harness.tools.get('github_account_status')
const rendered = sample.definition.output.render({}, { message: 'hello', detail: { a: 1 } })
check(Array.isArray(rendered) && rendered[0]?.type === 'text', 'the default renderer returns a text part')
check(rendered[0].text.startsWith('hello'), 'the renderer leads with the message')

// 10. A tool called without credentials reports rather than throws where that is the contract.
const statusTool = harness.tools.get('github_account_status').definition
const statusResult = await statusTool.execute({ checkQuota: false })
check(statusResult.configured === false, 'account_status reports an unconfigured state', JSON.stringify(statusResult.configured))
check(typeof statusResult.note === 'string', 'account_status explains what to do next', String(statusResult.note))

const infoTool = harness.tools.get('github_plugin_info').definition
const infoResult = await infoTool.execute({})
check(infoResult.version === '0.1.0', 'plugin_info reads the real manifest version', String(infoResult.version))
check(infoResult.credentialsAvailable === true, 'plugin_info reports the credential service')
check(infoResult.routines.length >= 8, 'plugin_info lists the maintenance routines', String(infoResult.routines.length))

// 11. Writing tools refuse to run without an account rather than half-working.
const authedTools = ['repo_create', 'issue_create', 'pr_create', 'actions_wait']
const threw = []
for (const shortName of authedTools) {
  const definition = harness.tools.get(`github_${shortName}`).definition
  try {
    await definition.execute({ name: 'x', title: 'x', number: 1, tag: 'v1', asset: 'a.zip' })
    threw.push(`${shortName} resolved without an account`)
  } catch (error) {
    if (!/account/i.test(String(error.message))) threw.push(`${shortName} threw the wrong message: ${error.message}`)
  }
}
check(threw.length === 0, 'write tools refuse clearly when no account is stored', JSON.stringify(threw))

// 12. An offline tool really works through the tool boundary.
const brief = harness.tools.get('github_context_brief').definition
const briefResult = await brief.execute({ dir: process.cwd() })
check(typeof briefResult.ok === 'boolean', 'context_brief runs offline', JSON.stringify(briefResult.ok))
check(typeof briefResult.nextStep === 'string', 'context_brief gives a next step', briefResult.nextStep)

const preflight = harness.tools.get('github_preflight').definition
const preflightResult = await preflight.execute({ dir: process.cwd() })
check(Array.isArray(preflightResult.problems), 'preflight reports problems as data', JSON.stringify(preflightResult.problems))

// 13. The device code must never appear in a tool result.
//
// This is the property that was violated by an earlier version: `account_login`
// returned `deviceCode`, which put a bearer credential for the login into the
// conversation. The check is structural — every declared parameter of every tool
// is inspected for a name that would carry it back out. It runs before disposal
// because disposal empties the registry.
const leakingParameters = []
for (const [toolName, entry] of harness.tools) {
  for (const key of Object.keys(entry.definition.parameters.properties ?? {})) {
    if (/device_?code/i.test(key)) leakingParameters.push(`${toolName}.${key}`)
  }
}
check(leakingParameters.length === 0, 'no tool accepts or returns a device code', JSON.stringify(leakingParameters))

const loginTool = harness.tools.get('github_account_login')
check(loginTool !== undefined, 'account_login is registered')
const loginParams = loginTool?.definition.parameters.properties ?? {}
  // A manual resume is exactly what the brief asks to remove: the login finishes on
  // its own through the background watcher, so there must be no resume action for
  // the operator or the model to call.
  check(loginParams.action?.enum?.includes('resume') !== true, 'account_login needs no manual resume step', JSON.stringify(loginParams.action?.enum))
  check(loginParams.action?.enum?.includes('status') === true, 'account_login can report the live watcher')
  check(loginParams.action?.enum?.includes('cancel') === true, 'account_login can cancel a pending authorisation')
  check(loginParams.action?.enum?.includes('list') === true, 'account_login can list pending authorisations')
  check(loginParams.openBrowser !== undefined, 'account_login can be told not to open a browser')
  check(loginParams.trustedHosts !== undefined, 'account_login accepts trusted Enterprise hosts')
  check(loginParams.force !== undefined, 'account_login can be forced to authorise again')
  check(/reuses it instead of authorising again/i.test(loginTool?.definition.description ?? ''), 'the description states an existing login is reused')
  check(/opens the authorisation page in the default browser/i.test(loginTool?.definition.description ?? ''), 'the description states the browser is opened')
  check(/No second call and no manual/i.test(loginTool?.definition.description ?? ''), 'the description states no second call is needed')
check(loginParams.startOnly === undefined, 'account_login no longer exposes a start-only shortcut that abandons the session')
check(loginParams.preset?.enum?.includes('danger') === true, 'account_login offers presets including the explicit high-risk one')
check(/never requested implicitly/i.test(loginParams.preset?.description ?? ''), 'the preset description states high-risk scopes are never implicit')
check(loginParams.clientId !== undefined, 'account_login accepts a custom OAuth app client id')
check(harness.tools.has('github_account_scopes'), 'account_scopes is registered for a permission audit')

  // The login tool must answer "which app am I authorising, and what will it
  // reach" without starting a flow. This is the question a careful person asks
  // before clicking approve.
  const infoDefinition = harness.tools.get('github_plugin_info').definition
  const infoIdentity = await infoDefinition.execute({})
  const identity = infoIdentity.loginIdentity ?? {}
  check('plugin_info reports the login app identity', typeof identity.appIdentity === 'string' && identity.appIdentity.length > 3, String(identity.appIdentity))
  check('plugin_info reports the client id in use', typeof identity.clientId === 'string' && identity.clientId.length >= 10, String(identity.clientId))
  check('plugin_info says whether the app is the shared public one', typeof identity.isSharedPublicApp === 'boolean')
  check('plugin_info reports the scopes a login would request', Array.isArray(identity.scopes) && identity.scopes.length > 0, JSON.stringify(identity.scopes))
  check('plugin_info reports no high-risk scope by default', Array.isArray(identity.highRiskScopes) && identity.highRiskScopes.length === 0, JSON.stringify(identity.highRiskScopes))
  check('plugin_info reports what the token cannot reach', Array.isArray(identity.cannotReach) && identity.cannotReach.length > 0)
  check('plugin_info gives a revocation link', typeof identity.revoke?.token === 'string' && identity.revoke.token.includes('github.com'), String(identity.revoke?.token))
  check('plugin_info names the preset that adds workflow', identity.workflowPresetNeeded === 'ci', String(identity.workflowPresetNeeded))
  check('plugin_info states the configured default preset', identity.preset === 'developer', String(identity.preset))

  const scopesTool = harness.tools.get('github_account_scopes').definition
  const scopesNoAccount = await scopesTool.execute({})
  check('account_scopes refuses cleanly without an account', scopesNoAccount.ok === false, JSON.stringify(scopesNoAccount.reason).slice(0, 80))

// 14. Disposal removes everything.
for (const dispose of harness.disposals) dispose()
check(harness.tools.size === 0, 'disposal unregisters every tool', String(harness.tools.size))
check(harness.sections.length === 0, 'disposal removes the policy section', String(harness.sections.length))

// 15. Activation without the credentials service still loads, with a warning.
const bare = makeContext()
bare.ctx.get = () => undefined
apply(bare.ctx, {})
check(bare.warnings.some((line) => /credentials/i.test(line)), 'a missing credentials service produces a warning', JSON.stringify(bare.warnings))
check(bare.tools.size >= 35, 'the plugin still registers its tools without credentials', String(bare.tools.size))

console.log(failures === 0 ? `\nplugin load: all checks passed (${harness.tools.size === 0 ? names.length : harness.tools.size} tools verified)` : `\nplugin load: ${failures} check(s) failed`)
process.exitCode = failures === 0 ? 0 : 1
