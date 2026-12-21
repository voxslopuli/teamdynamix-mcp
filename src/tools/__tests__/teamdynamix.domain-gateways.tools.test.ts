import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createConfiguredTeamDynamixClient } from '../../services/teamdynamix/client.factory.js';
import { registerTeamDynamixDomainGatewayTools } from '../teamdynamix.domain-gateways.tools.js';

vi.mock('../../services/teamdynamix/client.factory.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../services/teamdynamix/client.factory.js')>();
  return { ...actual, createConfiguredTeamDynamixClient: vi.fn() };
});

const ATTACHMENT_ID = '3f2504e0-4f89-11d3-9a0c-0305e82c3301';
const ATTACHMENT = { ID: ATTACHMENT_ID, Name: 'screenshot.png', Size: 1234, AttachmentType: 9 };

const registerTool = vi.fn();
const mockServer = { registerTool } as unknown as McpServer;
const mockClient = {
  getTicketAttachments: vi.fn(),
  getTicketAttachmentContent: vi.fn(),
};

type GatewayHandler = (args: {
  action: string;
  payload: Record<string, unknown>;
  response_format: 'markdown' | 'json';
}) => Promise<{
  content: Array<{ type: string; text?: string }>;
  structuredContent: Record<string, unknown>;
  isError?: boolean;
}>;

function getTicketsGatewayHandler(): GatewayHandler {
  const call = registerTool.mock.calls.find(([name]) => name === 'teamdynamix_tickets');
  if (!call) throw new Error('teamdynamix_tickets gateway was not registered');
  return call[2] as GatewayHandler;
}

describe('teamdynamix_tickets gateway attachments actions', () => {
  beforeEach(() => {
    registerTool.mockClear();
    mockClient.getTicketAttachments.mockReset();
    mockClient.getTicketAttachmentContent.mockReset();
    vi.mocked(createConfiguredTeamDynamixClient).mockReturnValue(mockClient as never);
    registerTeamDynamixDomainGatewayTools(mockServer);
  });

  it('get_ticket_attachments returns attachment metadata for a ticket', async () => {
    mockClient.getTicketAttachments.mockResolvedValue([ATTACHMENT]);
    const handler = getTicketsGatewayHandler();

    const result = await handler({
      action: 'get_ticket_attachments',
      payload: { app_id: 10, ticket_id: 42 },
      response_format: 'json',
    });

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({
      appId: 10,
      ticketId: 42,
      count: 1,
      attachments: [ATTACHMENT],
    });
    expect(mockClient.getTicketAttachments).toHaveBeenCalledWith(10, 42);
  });

  it('download_ticket_attachment returns metadata and base64 content', async () => {
    mockClient.getTicketAttachmentContent.mockResolvedValue({
      attachment: ATTACHMENT,
      contentBase64: 'aGVsbG8=',
    });
    const handler = getTicketsGatewayHandler();

    const result = await handler({
      action: 'download_ticket_attachment',
      payload: { app_id: 10, ticket_id: 42, attachment_id: ATTACHMENT_ID },
      response_format: 'json',
    });

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({
      appId: 10,
      ticketId: 42,
      attachmentId: ATTACHMENT_ID,
      attachment: ATTACHMENT,
      encoding: 'base64',
      contentBase64: 'aGVsbG8=',
    });
    expect(mockClient.getTicketAttachmentContent).toHaveBeenCalledWith(10, 42, ATTACHMENT_ID);
  });

  it('download_ticket_attachment requires a GUID attachment_id', async () => {
    const handler = getTicketsGatewayHandler();

    const result = await handler({
      action: 'download_ticket_attachment',
      payload: { app_id: 10, ticket_id: 42, attachment_id: 'not-a-guid' },
      response_format: 'json',
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('Invalid payload for action "download_ticket_attachment"');
    expect(mockClient.getTicketAttachmentContent).not.toHaveBeenCalled();
  });

  it('surfaces attachment errors from the client', async () => {
    mockClient.getTicketAttachments.mockRejectedValue(new Error('Ticket not found'));
    const handler = getTicketsGatewayHandler();

    const result = await handler({
      action: 'get_ticket_attachments',
      payload: { app_id: 10, ticket_id: 999 },
      response_format: 'json',
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('Ticket not found');
  });
});
