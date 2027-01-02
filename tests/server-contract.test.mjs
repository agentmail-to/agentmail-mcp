import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const manifest = JSON.parse(
  await readFile(new URL('../mcp-manifest.json', import.meta.url), 'utf8'),
)

const coreTools = [
  'list_inboxes',
  'get_inbox',
  'create_inbox',
  'update_inbox',
  'delete_inbox',
  'list_threads',
  'get_thread',
  'update_thread',
  'delete_thread',
  'list_messages',
  'get_attachment',
  'send_message',
  'reply_to_message',
  'forward_message',
  'update_message',
  'create_draft',
  'list_drafts',
  'get_draft',
  'update_draft',
  'send_draft',
  'delete_draft',
  // Calendar (agentmail-toolkit 0.16.0), out of Labs for every US production
  // organization since Oct 19 2026. On OAuth (a console JWT) the calendar
  // routes run behind the same authorizer as mail, and the calendar
  // permissions follow the message ones: a console JWT holds them unless the
  // organization's content-deny policy denies them, which answers 403.
  'list_events',
  'get_event',
  'create_event',
  'update_event',
  'delete_event',
  'respond_to_event',
  'get_calendar',
  'update_calendar',
  // auth_me is deliberately absent: excluded from the hosted catalog only
  // (organization/pod/API-key identifiers are unnecessary on the OpenAI
  // surface); it remains available in agentmail-toolkit for other consumers.
  //
  // The app marketplace, catalog additions, and the inbox allow/block lists
  // come from agentmail-toolkit 0.8.0; 0.10.0 renamed the provider tools
  // (list_providers, search_providers, get_provider, connect_provider) to
  // the app tools outright, with no aliases.
  'list_credentials',
  'get_credential',
  'create_credential',
  'proxy_with_credential',
  'list_mcp_tools',
  'call_mcp_tool',
  'list_browsers',
  'get_browser',
  'create_browser',
  'update_browser',
  // Runs code on a browser through POST .../browsers/{browser_id}/execute (agentmail-sdk 0.5.73).
  'execute_browser',
  'list_apps',
  'get_app',
  'list_accounts',
  'connect_app',
  // authorize_inbox (agentmail-toolkit 0.12.0) finishes a sign-in the app's
  // own Sign in with AgentID page started, so it reaches apps that are not
  // registered with AgentID, where connect_app 404s.
  'authorize_inbox',
  'get_message',
  'list_list_entries',
  'get_list_entry',
  'create_list_entry',
  'delete_list_entry',
  // Old names of tools above, listed for ChatGPT. It offers its model a stored copy of the
  // catalog and refuses to call a name that the live tools/list leaves out. Remove one only
  // after ChatGPT itself offers the replacement.
  'search_inboxes',
  'search_threads',
  'search_messages',
  'search_apps',
  'get_agenda',
  'respond_to_invitation',
]
const oauthTools = ['list_organizations', 'select_organization']
// Always empty now: credential requirements are enforced by the API, not
// refused client-side by auth kind.
const apiKeyOnlyTools = []

test('runtime manifest has the canonical tool contract exactly once', () => {
  const names = manifest.tools.map(({ name }) => name)
  assert.equal(new Set(names).size, names.length)
  assert.deepEqual(
    names.filter((name) => !oauthTools.includes(name)).sort(),
    coreTools.sort(),
  )
  assert.deepEqual(
    manifest.tools.filter(({ oauthOnly }) => oauthOnly).map(({ name }) => name).sort(),
    oauthTools.sort(),
  )
  assert.deepEqual(
    manifest.tools.filter(({ apiKeyOnly }) => apiKeyOnly).map(({ name }) => name).sort(),
    apiKeyOnlyTools.sort(),
  )
  for (const tool of manifest.tools) {
    assert.equal(tool.inputSchema?.type, 'object', `${tool.name} input schema`)
    assert.ok(tool.description, `${tool.name} description`)
  }
})

test('get_thread exposes backward message pagination', () => {
  const tool = manifest.tools.find(({ name }) => name === 'get_thread')
  assert.equal(tool.inputSchema.properties.limit.maximum, 100)
  assert.ok(tool.inputSchema.properties.pageToken)
  assert.ok(tool.outputSchema.properties.count)
  assert.ok(tool.outputSchema.properties.limit)
  assert.ok(tool.outputSchema.properties.nextPageToken)
  assert.match(tool.description, /first page contains the newest messages/)
})

test('tools that can email external recipients keep their confirmation hints', () => {
  for (const name of ['create_draft', 'update_draft', 'create_event', 'update_event', 'delete_event', 'respond_to_event', 'respond_to_invitation']) {
    const { annotations } = manifest.tools.find((tool) => tool.name === name)
    assert.equal(annotations.destructiveHint, true, `${name} destructiveHint`)
    assert.equal(annotations.openWorldHint, true, `${name} openWorldHint`)
  }
})

test('delete_event leaves out the internal deletionId', () => {
  const tool = manifest.tools.find(({ name }) => name === 'delete_event')
  assert.ok(tool.outputSchema.properties.success)
  assert.equal('deletionId' in tool.outputSchema.properties, false)
})

test('every API tool in the contract has an explicit discovery permission', async () => {
  const { toolPermissions } = await import('../packages/server/build/tool-permissions.js')
  assert.equal(toolPermissions.list_events, 'calendar_event_read')
  assert.equal(toolPermissions.respond_to_event, 'calendar_event_update')
  assert.equal(toolPermissions.get_agenda, toolPermissions.list_events)
  assert.equal(toolPermissions.respond_to_invitation, toolPermissions.respond_to_event)
  assert.deepEqual(Object.keys(toolPermissions).sort(), [...coreTools, 'get_started'].sort())
})
