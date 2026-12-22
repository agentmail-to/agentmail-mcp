import type { AgentMailToolkit } from 'agentmail-toolkit/mcp'
import { z } from 'zod'

type Tool = ReturnType<AgentMailToolkit['getTools']>[number]

// The toolkit reuses the event fields directly, in an events array, and in
// mutation results under event (optional on delete). Keep their validation
// and metadata intact while pointing clients at the hosted name.
function calendarField(field: z.ZodType): z.ZodType {
    if (field.description?.includes('get_agenda')) {
        return field.describe(field.description.replaceAll('get_agenda', 'list_events'))
    }
    if (field instanceof z.ZodArray) {
        return field.clone({ ...field.def, element: calendarField(field.element as z.ZodType) }, { parent: true })
    }
    if (field instanceof z.ZodOptional) {
        return field.clone({ ...field.def, innerType: calendarField(field.unwrap() as z.ZodType) }, { parent: true })
    }
    if (field instanceof z.ZodObject) {
        return field.clone({ ...field.def, shape: calendarFields(field.shape) }, { parent: true })
    }
    return field
}

function calendarFields(fields: Record<string, z.ZodType>) {
    return Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, calendarField(field)]))
}

export function calendarToolSchema(tool: Tool): Tool {
    const calendarTools = ['get_agenda', 'get_event', 'create_event', 'update_event', 'delete_event', 'respond_to_invitation']
    if (!calendarTools.includes(tool.name)) return tool
    const title = 'List Events'
    return {
        ...tool,
        ...(tool.name === 'get_agenda' && {
            title,
            annotations: { ...tool.annotations, title },
            description: 'Uses GET /v0/inboxes/{inbox_id}/calendar/agenda. ' + tool.description,
        }),
        inputSchema: calendarFields(tool.inputSchema as Record<string, z.ZodType>),
        outputSchema: calendarFields(tool.outputSchema as Record<string, z.ZodType>),
    }
}
