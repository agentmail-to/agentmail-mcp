import type { AgentMailToolkit } from 'agentmail-toolkit/mcp'
import { z } from 'zod'

type Tool = ReturnType<AgentMailToolkit['getTools']>[number]

const renames = new Map([
    ['get_agenda', { name: 'list_events', title: 'List Events' }],
    ['respond_to_invitation', { name: 'respond_to_event', title: 'Respond to Event' }],
])

// A renamed tool is listed twice: under its new name and title, then under its old ones.
export function calendarToolListings(tool: Tool): [name: string, tool: Tool][] {
    const rename = renames.get(tool.name)
    if (!rename) return [[tool.name, tool]]
    const { name, title } = rename
    return [
        [name, { ...tool, title, annotations: { ...tool.annotations, title } }],
        [tool.name, tool],
    ]
}

// The toolkit references calendar operations in event fields and in email
// fields such as calendarEventId. Preserve validation and nested metadata.
function calendarField(field: z.ZodType): z.ZodType {
    if (field instanceof z.ZodArray) {
        field = field.clone({ ...field.def, element: calendarField(field.element as z.ZodType) }, { parent: true })
    } else if (field instanceof z.ZodOptional) {
        field = field.clone({ ...field.def, innerType: calendarField(field.unwrap() as z.ZodType) }, { parent: true })
    } else if (field instanceof z.ZodObject) {
        field = field.clone({ ...field.def, shape: calendarFields(field.shape) }, { parent: true })
    }
    if (!field.description) return field
    let description = field.description
    for (const [oldName, { name }] of renames) description = description.replaceAll(oldName, name)
    return description === field.description ? field : field.describe(description)
}

function calendarFields(fields: Record<string, z.ZodType>) {
    return Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, calendarField(field)]))
}

export function calendarToolSchema(tool: Tool): Tool {
    const relatedTools = ['get_event', 'create_event', 'update_event', 'delete_event', 'get_thread', 'list_messages', 'get_message']
    if (!renames.has(tool.name) && !relatedTools.includes(tool.name)) return tool
    return {
        ...tool,
        ...(tool.name === 'get_agenda' && {
            description: 'Uses GET /v0/inboxes/{inbox_id}/calendar/agenda. ' + tool.description,
        }),
        inputSchema: calendarFields(tool.inputSchema as Record<string, z.ZodType>),
        outputSchema: calendarFields(tool.outputSchema as Record<string, z.ZodType>),
    }
}
