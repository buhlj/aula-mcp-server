import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { errorMessage } from '../lib/errors.js';
import type { AulaAPIClient } from '@ilenhart/aula-apiclient-ts';
import { childParam, forEachChild, mergeById } from './children.js';

export function registerCalendarTools(
  server: McpServer,
  getClient: () => Promise<AulaAPIClient | null>
) {
  server.registerTool(
    'aula_get_calendar',
    {
      description: 'Get calendar events from Aula (school events, excursions, holidays, lessons, etc.).',
      inputSchema: {
        days_back: z.number().min(0).max(30).default(3).describe('Days to look back (default: 3)'),
        days_forward: z.number().min(1).max(60).default(14).describe('Days to look forward (default: 14)'),
        filter: z
          .enum(['all', 'all_except_lessons', 'lessons_only', 'excursions_only', 'special_events'])
          .default('all_except_lessons')
          .describe('Which event types to include (default: all_except_lessons)'),
        child: childParam,
      },
    },
    async ({ days_back, days_forward, filter, child }) => {
      const client = await getClient();
      if (!client) {
        return {
          content: [{ type: 'text' as const, text: 'Not authenticated. Call aula_login first.' }],
          isError: true,
        };
      }

      try {
        const fetchEvents = () => {
          switch (filter) {
            case 'lessons_only':
              return client.GetCalendarEventsOnlyLessons(days_back, days_forward);
            case 'excursions_only':
              return client.GetCalendarEventsOnlyExcursions(days_back, days_forward);
            case 'special_events':
              return client.GetCalendarEventsSpecialEvents(days_back, days_forward);
            case 'all_except_lessons':
              return client.GetCalendarEventsExceptLessons(days_back, days_forward);
            case 'all':
            default:
              return client.GetCalendarEvents(days_back, days_forward);
          }
        };
        const events = mergeById(await forEachChild(client, child, fetchEvents));

        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                events.map((e) => ({
                  children: e.children,
                  id: e.id,
                  title: e.title,
                  startDateTime: e.startDateTime,
                  endDateTime: e.endDateTime,
                  allDay: e.allDay,
                  type: e.type,
                  institutionName: e.institutionName,
                  creatorName: e.creatorName,
                  addedToInstitutionCalendar: e.addedToInstitutionCalendar,
                  responseRequired: e.responseRequired,
                  responseDeadline: e.responseDeadline,
                })),
                null,
                2
              ),
            },
          ],
        };
      } catch (err) {
        const message = errorMessage(err);
        return {
          content: [{ type: 'text' as const, text: `Failed to fetch calendar: ${message}` }],
          isError: true,
        };
      }
    }
  );
}
