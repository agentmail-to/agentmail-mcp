// Minimum grant for each operation. Resource access and argument-dependent checks
// (e.g. scheduling a draft also needs draft_send) remain with the API on every call.
export const toolPermissions = {
    list_inboxes: 'inbox_read',
    search_inboxes: 'inbox_read',
    get_inbox: 'inbox_read',
    create_inbox: 'inbox_create',
    update_inbox: 'inbox_update',
    delete_inbox: 'inbox_delete',

    list_threads: 'message_read',
    search_threads: 'message_read',
    get_thread: 'message_read',
    get_attachment: 'message_read',
    update_thread: 'message_update',
    delete_thread: 'message_delete',
    list_messages: 'message_read',
    search_messages: 'message_read',
    get_message: 'message_read',
    update_message: 'message_update',
    send_message: 'message_send',
    // The reply and forward routes both require message_send.
    reply_to_message: 'message_send',
    forward_message: 'message_send',

    create_draft: 'draft_create',
    list_drafts: 'draft_read',
    get_draft: 'draft_read',
    update_draft: 'draft_update',
    send_draft: 'draft_send',
    delete_draft: 'draft_delete',

    list_events: 'calendar_event_read',
    get_agenda: 'calendar_event_read',
    get_event: 'calendar_event_read',
    create_event: 'calendar_event_create',
    update_event: 'calendar_event_update',
    delete_event: 'calendar_event_delete',
    respond_to_event: 'calendar_event_update',
    respond_to_invitation: 'calendar_event_update',
    get_calendar: 'calendar_read',
    update_calendar: 'calendar_update',

    list_list_entries: 'list_entry_read',
    get_list_entry: 'list_entry_read',
    create_list_entry: 'list_entry_create',
    delete_list_entry: 'list_entry_delete',

    list_credentials: 'credential_read',
    get_credential: 'credential_read',
    create_credential: 'credential_create',
    proxy_with_credential: 'credential_use',
    list_mcp_tools: 'credential_use',
    call_mcp_tool: 'credential_use',
    list_browsers: 'browser_read',
    get_browser: 'browser_read',
    create_browser: 'browser_create',
    update_browser: 'browser_update',
    // Running code needs what reading a browser's URL does: both grants.
    execute_browser: ['browser_read', 'browser_create'],

    list_apps: 'inbox_read',
    search_apps: 'inbox_read',
    get_app: 'inbox_read',
    list_accounts: 'inbox_read',
    connect_app: 'app_connect',
    authorize_inbox: 'app_connect',
    get_started: 'inbox_read',
} as const

export function permittedTools(permissions: string[], canSelectOrganization: boolean): Set<string> {
    const grants = new Set(permissions)
    const names = new Set<string>()
    for (const [name, permission] of Object.entries(toolPermissions)) {
        const needed: readonly string[] = typeof permission === 'string' ? [permission] : permission
        if (needed.every(grant => grants.has(grant))) names.add(name)
    }
    // An OAuth user may still need to choose an organization before grants can be resolved.
    if (canSelectOrganization) {
        names.add('list_organizations')
        names.add('select_organization')
    }
    return names
}
