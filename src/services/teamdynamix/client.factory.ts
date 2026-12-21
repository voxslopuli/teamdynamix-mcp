import { createMcpSdkClient } from '../../client/sdk-client.factory.js';
import { getTeamDynamixConfig } from '../../config.js';
import type { TeamDynamixConfig } from '../../types.js';

/**
 * Maps MCP-facing search filter names to the TeamDynamix Web API field names.
 * The API's ticket search body uses `ResponsibilityGroupIDs`; the MCP schema exposes
 * `ResponsibleGroupIDs`. All other fields pass through unchanged (issue #16).
 */
const TICKET_SEARCH_FIELD_MAP: Record<string, string> = {
  ResponsibleGroupIDs: 'ResponsibilityGroupIDs',
  ResponsibleGroupID: 'ResponsibilityGroupID',
  ResponsibleGroups: 'ResponsibilityGroupIDs',
};

function mapTicketSearchBody(body: Record<string, unknown>): Record<string, unknown> {
  const mapped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body)) {
    if (value === undefined) continue;
    mapped[TICKET_SEARCH_FIELD_MAP[key] ?? key] = value;
  }
  return mapped;
}

export function parseIdListEnv(raw: string | undefined): number[] {
  return (raw ?? '')
    .split(/[;,\s]+/)
    .map(Number)
    .filter(n => Number.isFinite(n) && n > 0);
}

/**
 * Schema-derived key allow-lists for search request bodies. Keys not in the live
 * OpenAPI schema (additionalProperties: false) are dropped before the call.
 * Source: https://service.cnyric.org/TDWebApi/swagger/v1/openapi.json (2026-11-18).
 */
const USER_SEARCH_KEYS = new Set([
  'AccountIDs',
  'AlternateID',
  'AppName',
  'AuthenticationUserName',
  'ExternalID',
  'IsActive',
  'IsConfidential',
  'IsEmployee',
  'MaxResults',
  'PhoneNumber',
  'ReferenceIDs',
  'SearchText',
  'SecurityRoleID',
  'UserName',
]);
const GROUP_SEARCH_KEYS = new Set(['AssociatedAppID', 'HasAppID', 'HasSystemAppName', 'IsActive', 'NameLike']);
const ARTICLE_SEARCH_KEYS = new Set([
  'AuthorUID',
  'CategoryID',
  'CustomAttributes',
  'IncludeArticleBodies',
  'IncludeShortcuts',
  'IsPublic',
  'IsPublished',
  'ReturnCount',
  'SearchText',
  'Status',
]);

function sanitizeTo(body: Record<string, unknown>, allowed: Set<string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body)) {
    if (allowed.has(key) && value !== undefined) out[key] = value;
  }
  return out;
}

/**
 * SDK-backed TeamDynamix client.
 */
export class UnifiedTeamDynamixClient {
  private sdkPromise: Promise<Awaited<ReturnType<typeof createMcpSdkClient>>> | null = null;

  constructor(private readonly config: TeamDynamixConfig) {}

  private sdk() {
    this.sdkPromise ??= createMcpSdkClient(this.config);
    return this.sdkPromise;
  }

  //
  // Discovery
  //
  getCurrentUser(): Promise<unknown> {
    return this.sdk().then(s => s.discovery.authGetuser());
  }
  listApplications(): Promise<readonly unknown[]> {
    return this.sdk().then(s => s.discovery.applications()) as Promise<readonly unknown[]>;
  }

  //
  // Tickets
  //
  getTicket(appId: number, ticketId: number): Promise<unknown> {
    return this.sdk().then(s => s.tickets.appIdTicketsId({ params: { path: { appId, id: ticketId } } }));
  }
  /**
   * One agent request: ticket + feed. The two API reads run in parallel and
   * the feed is attached as a `feed` subfield on the returned ticket object
   * (newest-first, replies expanded per entry, capped by repliesEntryLimit).
   * With `includeFeed: false` the feed read is skipped entirely and the bare
   * ticket is returned (single request, no `feed` key). Errors from either
   * read propagate; no write occurs.
   */
  async getTicketWithFeed(
    appId: number,
    ticketId: number,
    opts: { includeFeed?: boolean; repliesEntryLimit?: number } = {},
  ): Promise<unknown> {
    if (opts.includeFeed === false) {
      return this.getTicket(appId, ticketId);
    }
    const [ticket, feed] = await Promise.all([
      this.getTicket(appId, ticketId),
      this.getTicketFeed(appId, ticketId, opts),
    ]);
    if (ticket && typeof ticket === 'object') {
      return { ...(ticket as Record<string, unknown>), feed };
    }
    return { ticket, feed };
  }
  //
  // Attachments
  //
  getTicketAttachments(appId: number, ticketId: number): Promise<readonly unknown[]> {
    return this.sdk().then(s => s.attachments.listTicketAttachments({ appId, ticketId })) as Promise<
      readonly unknown[]
    >;
  }
  getAttachmentContentBase64(attachmentId: string): Promise<string> {
    return this.sdk().then(s => s.attachments.getAttachmentContentBase64({ attachmentId }));
  }
  async getTicketAttachmentContent(
    appId: number,
    ticketId: number,
    attachmentId: string,
  ): Promise<{ attachment: Record<string, unknown>; contentBase64: string }> {
    const attachments = await this.getTicketAttachments(appId, ticketId);
    const match = attachments
      .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
      .find(item => String(item['ID'] ?? '').toLowerCase() === attachmentId.toLowerCase());
    if (!match) {
      throw new Error(`Attachment ${attachmentId} was not found on ticket ${ticketId}.`);
    }
    const contentBase64 = await this.getAttachmentContentBase64(attachmentId);
    return { attachment: match, contentBase64 };
  }

  //
  // Bulk
  //
  static readonly BULK_CAP = 25;

  /**
   * Parallel reads of many tickets (each with feed inlined unless opted out).
   * Per-item errors are isolated; input order preserved.
   */
  async bulkGetTickets(
    appId: number,
    ticketIds: number[],
    opts: { includeFeed?: boolean } = {},
  ): Promise<{
    requested: number;
    truncated: boolean;
    cap: number;
    results: Array<{ ticketId: number; ticket?: unknown; error?: string }>;
  }> {
    const capped = ticketIds.slice(0, UnifiedTeamDynamixClient.BULK_CAP);
    const results = await Promise.all(
      capped.map(async ticketId => {
        try {
          const ticket =
            opts.includeFeed === false
              ? await this.getTicket(appId, ticketId)
              : await this.getTicketWithFeed(appId, ticketId);
          return { ticketId, ticket };
        } catch (error) {
          return { ticketId, error: error instanceof Error ? error.message : String(error) };
        }
      }),
    );
    return {
      requested: ticketIds.length,
      truncated: ticketIds.length > capped.length,
      cap: UnifiedTeamDynamixClient.BULK_CAP,
      results,
    };
  }

  /**
   * Sequential partial updates (POST edits) for up to BULK_CAP tickets;
   * sequential to respect per-IP rate limits. Per-item errors isolated.
   */
  async bulkUpdateTickets(
    appId: number,
    updates: ReadonlyArray<{ ticketId: number; attributes: Record<string, unknown>; comments?: string }>,
  ): Promise<{
    requested: number;
    succeeded: number;
    failed: number;
    results: Array<{ ticketId: number; result?: unknown; error?: string }>;
  }> {
    const results: Array<{ ticketId: number; result?: unknown; error?: string }> = [];
    let succeeded = 0;
    let failed = 0;
    for (const update of updates.slice(0, UnifiedTeamDynamixClient.BULK_CAP)) {
      try {
        const result = await this.updateTicket(
          appId,
          update.ticketId,
          update.attributes,
          false,
          false,
          update.comments ?? '',
          false,
        );
        succeeded += 1;
        results.push({ ticketId: update.ticketId, result });
      } catch (error) {
        failed += 1;
        results.push({ ticketId: update.ticketId, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return { requested: updates.length, succeeded, failed, results };
  }
  searchTickets(appId: number, body: Record<string, unknown>): Promise<readonly unknown[]> {
    return this.sdk().then(async s => {
      // Generated domain methods return the bare API payload — executeSdkRoute
      // throws on transport/API errors itself. The { data, error } envelope
      // exists only on the raw openapi-fetch client; destructuring an envelope
      // from a domain result is always undefined (#22/#23).
      const payload = (await s.tickets.appIdTicketsSearch({
        params: { path: { appId } },
        body: mapTicketSearchBody(body),
      })) as unknown;
      const results = Array.isArray(payload) ? payload : [];
      // Global team restriction (TEAMDYNAMIX_TICKET_GROUP_IDS): GroupIDs is not
      // applied server-side on queue searches, so filter client-side.
      const groupFilter = parseIdListEnv(process.env['TEAMDYNAMIX_TICKET_GROUP_IDS']);
      if (groupFilter.length === 0) return results;
      const filtered = results.filter(item => {
        if (typeof item !== 'object' || item === null) return false;
        const gid = Number((item as Record<string, unknown>)['ResponsibleGroupID']);
        return groupFilter.includes(gid);
      });
      // The env restriction is silent by design, but hiding the count hides the
      // cause of "search always returns zero rows" (#22) — surface it on stderr.
      if (filtered.length < results.length) {
        console.error(
          `[teamdynamix-mcp] TEAMDYNAMIX_TICKET_GROUP_IDS=${groupFilter.join(',')} filtered ${results.length - filtered.length} of ${results.length} rows for app ${appId}`,
        );
      }
      return filtered;
    });
  }
  listTicketTypes(appId: number): Promise<readonly unknown[]> {
    return this.sdk().then(s => s.tickets.appIdTicketsTypes({ params: { path: { appId } } })) as Promise<
      readonly unknown[]
    >;
  }
  listTicketPriorities(appId: number): Promise<readonly unknown[]> {
    return this.sdk().then(s => s.tickets.appIdTicketsPriorities({ params: { path: { appId } } })) as Promise<
      readonly unknown[]
    >;
  }
  listTicketUrgencies(appId: number): Promise<readonly unknown[]> {
    return this.sdk().then(s => s.tickets.appIdTicketsUrgencies({ params: { path: { appId } } })) as Promise<
      readonly unknown[]
    >;
  }
  listTicketImpacts(appId: number): Promise<readonly unknown[]> {
    return this.sdk().then(s => s.tickets.appIdTicketsImpacts({ params: { path: { appId } } })) as Promise<
      readonly unknown[]
    >;
  }
  listTicketSources(appId: number): Promise<readonly unknown[]> {
    return this.sdk().then(s => s.tickets.appIdTicketsSources({ params: { path: { appId } } })) as Promise<
      readonly unknown[]
    >;
  }
  /**
   * Upper bound on feed entries we'll fetch replies for. The TDX API allows 60
   * requests/60s; the feed call itself plus one fetch per entry must stay under it.
   */
  static readonly DEFAULT_REPLIES_ENTRY_LIMIT = 10;

  async getTicketFeed(
    appId: number,
    ticketId: number,
    opts: { repliesEntryLimit?: number } = {},
  ): Promise<readonly unknown[]> {
    const s = await this.sdk();
    const feed = (await s.tickets.appIdTicketsIdFeed({ params: { path: { appId, id: ticketId } } })) as unknown[];
    const entries = Array.isArray(feed) ? feed : [];

    // The ticket feed endpoint never populates `Replies` even when `RepliesCount > 0` (issue #17);
    // the only read route is GET /api/feed/{id}. Fetch replies for the first N entries that have any.
    const limit = opts.repliesEntryLimit ?? UnifiedTeamDynamixClient.DEFAULT_REPLIES_ENTRY_LIMIT;
    const missing = entries.filter(
      e =>
        typeof (e as { RepliesCount?: unknown }).RepliesCount === 'number' &&
        (e as { RepliesCount: number }).RepliesCount > 0 &&
        (!Array.isArray((e as { Replies?: unknown }).Replies) || (e as { Replies: unknown[] }).Replies.length === 0) &&
        typeof (e as { ID?: unknown }).ID !== 'undefined',
    );
    for (const entry of missing.slice(0, limit)) {
      const target = entry as { ID: number; Replies?: unknown[] };
      // GET /api/feed/{id} resolves under the SDK's ${number} path-key style;
      // call it directly with the interpolated URL.
      const { data, error } = (await s.GET(`/api/feed/${target.ID}`, {
        params: { path: { id: target.ID } },
      })) as {
        data: { Replies?: unknown[] } | null;
        error: unknown;
      };
      if (error) {
        const detail = typeof error === 'string' ? error : JSON.stringify(error);
        throw new Error(`Failed to fetch replies for feed entry ${target.ID} (GET /api/feed/{id}): ${detail}`);
      }
      if (data && Array.isArray(data.Replies)) {
        target.Replies = data.Replies;
      }
    }

    return entries;
  }

  //
  // Ticket Relationships
  //
  getTicketTasks(appId: number, ticketId: number): Promise<readonly unknown[]> {
    return this.sdk().then(s =>
      s.ticketRelationships.appIdTicketsTicketIdTasks({ params: { path: { appId, ticketId } } }),
    ) as Promise<readonly unknown[]>;
  }
  createTicketTask(appId: number, ticketId: number, body: Record<string, unknown>): Promise<unknown> {
    return this.sdk().then(s => s.ticketRelationships.createTicketTask({ appId, ticketId, body }));
  }
  listTicketAssets(appId: number, ticketId: number): Promise<readonly unknown[]> {
    return this.sdk().then(s =>
      s.ticketRelationships.appIdTicketsIdAssets({ params: { path: { appId, id: ticketId } } }),
    ) as Promise<readonly unknown[]>;
  }
  addTicketAsset(appId: number, ticketId: number, assetId: number): Promise<unknown> {
    return this.sdk().then(s => s.ticketRelationships.addTicketAsset({ appId, ticketId, assetId }));
  }
  removeTicketAsset(appId: number, ticketId: number, assetId: number): Promise<void> {
    return this.sdk().then(s => {
      s.ticketRelationships.removeTicketAsset({ appId, ticketId, assetId, confirm: true });
    }) as Promise<void>;
  }
  getTicketContacts(appId: number, ticketId: number): Promise<readonly unknown[]> {
    return this.sdk().then(s =>
      s.ticketRelationships.appIdTicketsIdContacts({ params: { path: { appId, id: ticketId } } }),
    ) as Promise<readonly unknown[]>;
  }
  addTicketContact(appId: number, ticketId: number, contactUid: string): Promise<unknown> {
    return this.sdk().then(s => s.ticketRelationships.addTicketContact({ appId, ticketId, contactUid }));
  }
  removeTicketContact(appId: number, ticketId: number, contactUid: string): Promise<void> {
    return this.sdk().then(s => {
      s.ticketRelationships.removeTicketContact({ appId, ticketId, contactUid, confirm: true });
    }) as Promise<void>;
  }

  //
  // People
  //
  getUser(uid: string): Promise<unknown> {
    return this.sdk().then(s => s.people.peopleUid({ params: { path: { uid } } }));
  }
  searchUsers(body: Record<string, unknown>): Promise<readonly unknown[]> {
    return this.sdk().then(s => s.people.peopleSearch({ body: sanitizeTo(body, USER_SEARCH_KEYS) })) as Promise<
      readonly unknown[]
    >;
  }
  getGroup(groupId: number): Promise<unknown> {
    return this.sdk().then(s => s.people.groupsId({ params: { path: { id: groupId } } }));
  }
  searchGroups(body: Record<string, unknown>): Promise<readonly unknown[]> {
    return this.sdk().then(s => s.people.searchGroups({ body: sanitizeTo(body, GROUP_SEARCH_KEYS) })) as Promise<
      readonly unknown[]
    >;
  }
  getGroupMembers(groupId: number): Promise<readonly unknown[]> {
    return this.sdk().then(s => s.people.groupsIdMembers({ params: { path: { id: groupId } } })) as Promise<
      readonly unknown[]
    >;
  }

  //
  // Knowledge Base
  //
  getKbArticle(appId: number, articleId: number): Promise<unknown> {
    return this.sdk().then(s => s.knowledgeBase.appIdKnowledgebaseId({ params: { path: { appId, id: articleId } } }));
  }
  searchKbArticles(appId: number, body: Record<string, unknown>): Promise<readonly unknown[]> {
    return this.sdk().then(async s => {
      // Domain result is the bare article array; see searchTickets note.
      const payload = (await s.knowledgeBase.appIdKnowledgebaseSearch({
        params: { path: { appId } },
        body: sanitizeTo(body, ARTICLE_SEARCH_KEYS),
      })) as unknown;
      return Array.isArray(payload) ? payload : [];
    });
  }
  listKbCategories(appId: number): Promise<readonly unknown[]> {
    return this.sdk().then(s =>
      s.knowledgeBase.appIdKnowledgebaseCategories({ params: { path: { appId } } }),
    ) as Promise<readonly unknown[]>;
  }

  //
  // Assets
  //
  getAsset(appId: number, assetId: number): Promise<unknown> {
    return this.sdk().then(s => s.assets.appIdAssetsId({ params: { path: { appId, id: assetId } } }));
  }
  searchAssets(appId: number, _body: Record<string, unknown>): Promise<readonly unknown[]> {
    return this.sdk().then(s => s.assets.appIdAssetsFeed({ params: { path: { appId } } })) as Promise<
      readonly unknown[]
    >;
  }
  listAssetStatuses(appId: number): Promise<readonly unknown[]> {
    return this.sdk().then(s => s.assets.appIdAssetsStatuses({ params: { path: { appId } } })) as Promise<
      readonly unknown[]
    >;
  }
  listProductModels(appId: number): Promise<readonly unknown[]> {
    return this.sdk().then(s => s.assets.appIdAssetsModels({ params: { path: { appId } } })) as Promise<
      readonly unknown[]
    >;
  }
  listVendors(appId: number): Promise<readonly unknown[]> {
    return this.sdk().then(s => s.cmdb.appIdAssetsVendors({ params: { path: { appId } } })) as Promise<
      readonly unknown[]
    >;
  }

  //
  // CMDB
  //
  getConfigurationItem(appId: number, ciId: number): Promise<unknown> {
    return this.sdk().then(s => s.cmdb.appIdCmdbId({ params: { path: { appId, id: ciId } } }));
  }
  searchConfigurationItems(appId: number, _body: Record<string, unknown>): Promise<readonly unknown[]> {
    return this.sdk().then(s => s.cmdb.appIdCmdbSearches({ params: { path: { appId } } })) as Promise<
      readonly unknown[]
    >;
  }
  listCiTypes(appId: number): Promise<readonly unknown[]> {
    return this.sdk().then(s => s.cmdb.appIdCmdbTypes({ params: { path: { appId } } })) as Promise<readonly unknown[]>;
  }
  listCiRelationshipTypes(): Promise<readonly unknown[]> {
    return this.sdk().then(s => s.cmdb.appIdCmdbRelationshiptypes()) as Promise<readonly unknown[]>;
  }

  //
  // Services
  //
  listServiceCatalog(appId: number): Promise<readonly unknown[]> {
    return this.sdk().then(s => s.services.appIdServices({ params: { path: { appId } } })) as Promise<
      readonly unknown[]
    >;
  }
  getService(appId: number, serviceId: number): Promise<unknown> {
    return this.sdk().then(s => s.services.appIdServicesId({ params: { path: { appId, id: serviceId } } }));
  }
  searchServices(appId: number, body: Record<string, unknown>): Promise<readonly unknown[]> {
    const keyword = typeof body['Keyword'] === 'string' ? body['Keyword'] : '';
    return this.sdk()
      .then(s => s.services.appIdServices({ params: { path: { appId } } }))
      .then(r => {
        if (!Array.isArray(r)) return [];
        if (!keyword) return r;
        const lower = keyword.toLowerCase();
        return r.filter(item => {
          const text = typeof item === 'object' && item !== null ? JSON.stringify(item).toLowerCase() : '';
          return text.includes(lower);
        });
      }) as Promise<readonly unknown[]>;
  }
  listServiceCategories(appId: number): Promise<readonly unknown[]> {
    return this.sdk().then(s => s.services.appIdServicesCategories({ params: { path: { appId } } })) as Promise<
      readonly unknown[]
    >;
  }

  //
  // Projects
  //
  getProject(appId: number, projectId: number): Promise<unknown> {
    return this.sdk().then(s => s.projects.appIdProjectsId({ params: { path: { appId, id: projectId } } }));
  }
  searchProjects(appId: number, _body: Record<string, unknown>): Promise<readonly unknown[]> {
    return this.sdk().then(s => s.projects.appIdProjectsFeed({ params: { path: { appId } } })) as Promise<
      readonly unknown[]
    >;
  }
  listProjectTypes(appId: number): Promise<readonly unknown[]> {
    // /api/{appId}/projects/types is bucketed under referenceData in the SDK
    // manifest (its live-spec tag), not under projects.
    return this.sdk().then(s => s.referenceData.appIdProjectsTypes({ params: { path: { appId } } })) as Promise<
      readonly unknown[]
    >;
  }
  getProjectPlans(appId: number, projectId: number): Promise<readonly unknown[]> {
    return this.sdk().then(s =>
      s.projects.appIdProjectsProjectIDPlansPlanID({ params: { path: { appId, id: projectId } } }),
    ) as Promise<readonly unknown[]>;
  }
  getProjectIssues(appId: number, projectId: number): Promise<readonly unknown[]> {
    return this.sdk().then(s =>
      s.projects.appIdProjectsProjectIdIssuesCategories({ params: { path: { appId, id: projectId } } }),
    ) as Promise<readonly unknown[]>;
  }
  getProjectRisks(appId: number, projectId: number): Promise<readonly unknown[]> {
    return this.sdk().then(s =>
      s.projects.appIdProjectsProjectIdRisksCategories({ params: { path: { appId, id: projectId } } }),
    ) as Promise<readonly unknown[]>;
  }

  //
  // Time
  //
  listTimeTypes(): Promise<readonly unknown[]> {
    return this.sdk().then(s => s.time.timeTypes()) as Promise<readonly unknown[]>;
  }
  getMyTimeEntries(_startDate: string, _endDate: string): Promise<readonly unknown[]> {
    return this.sdk().then(s => s.time.timeId({ params: { path: { id: 0 } } })) as Promise<readonly unknown[]>;
  }

  //
  // Reference Data
  //
  listAccounts(_appId?: number): Promise<readonly unknown[]> {
    return this.sdk().then(s => s.referenceData.accounts()) as Promise<readonly unknown[]>;
  }
  getAccount(accountId: number): Promise<unknown> {
    return this.sdk().then(s => s.referenceData.accountsId({ params: { path: { id: accountId } } }));
  }
  listLocations(): Promise<readonly unknown[]> {
    return this.sdk().then(s => s.referenceData.locations()) as Promise<readonly unknown[]>;
  }
  listFunctionalRoles(): Promise<readonly unknown[]> {
    return this.sdk().then(s => s.referenceData.securityrolesPermissions()) as Promise<readonly unknown[]>;
  }
  listCustomAttributes(_componentId: number, _appId?: number, _associatedTypeId?: number): Promise<readonly unknown[]> {
    return this.sdk().then(s => s.referenceData.attributesCustom()) as Promise<readonly unknown[]>;
  }
  listTicketStatuses(appId: number): Promise<readonly unknown[]> {
    return this.sdk().then(s => s.referenceData.appIdTicketsStatuses({ params: { path: { appId } } })) as Promise<
      readonly unknown[]
    >;
  }

  //
  // Mutations
  //
  createTicket(
    appId: number,
    body: Record<string, unknown>,
    _notifyRequestor?: boolean,
    _notifyResponsible?: boolean,
  ): Promise<unknown> {
    return this.sdk().then(s => s.tickets.createTicket({ appId, body }));
  }
  updateTicket(
    appId: number,
    ticketId: number,
    body: Record<string, unknown>,
    _notifyRequestor?: boolean,
    _notifyResponsible?: boolean,
    _comments?: string,
    _isPrivate?: boolean,
  ): Promise<unknown> {
    return this.sdk().then(s => s.tickets.updateTicket({ appId, ticketId, body }));
  }
  addTicketComment(
    appId: number,
    ticketId: number,
    body: string,
    _isPrivate?: boolean,
    _notifyRequestor?: boolean,
    _notifyResponsible?: boolean,
  ): Promise<unknown> {
    return this.sdk().then(s => s.tickets.addTicketComment({ appId, ticketId, body: { Body: body } }));
  }
  createKbArticle(appId: number, body: Record<string, unknown>): Promise<unknown> {
    return this.sdk().then(s => s.knowledgeBase.createArticle({ appId, body }));
  }
  updateKbArticle(appId: number, articleId: number, body: Record<string, unknown>): Promise<unknown> {
    return this.sdk().then(s => s.knowledgeBase.updateArticle({ appId, articleId, body }));
  }
  createProjectIssue(appId: number, _projectId: number, body: Record<string, unknown>): Promise<unknown> {
    return this.sdk().then(s => s.projects.createIssue({ appId, body }));
  }
  createProjectRisk(appId: number, _projectId: number, body: Record<string, unknown>): Promise<unknown> {
    return this.sdk().then(s => s.projects.createRisk({ appId, body }));
  }

  //
  // Delete mutations (confirm:true required for all)
  //
  deleteAsset(appId: number, assetId: number): Promise<unknown> {
    return this.sdk().then(s => s.assets.deleteAsset({ appId, assetId, confirm: true }));
  }
  deleteConfigurationItem(appId: number, ciId: number): Promise<unknown> {
    return this.sdk().then(s => s.cmdb.deleteConfigurationItem({ appId, configurationItemId: ciId, confirm: true }));
  }
  deleteService(appId: number, serviceId: number): Promise<unknown> {
    return this.sdk().then(s => s.services.deleteService({ appId, serviceId, confirm: true }));
  }
  deleteServiceCategory(appId: number, categoryId: number): Promise<unknown> {
    return this.sdk().then(s => s.services.deleteServiceCategory({ appId, categoryId, confirm: true }));
  }
  deleteTimeEntry(timeEntryId: number): Promise<unknown> {
    return this.sdk().then(s => s.time.deleteTimeEntry({ timeEntryId, confirm: true }));
  }
}

/** Creates a configured SDK-backed TeamDynamix client. */
export function createConfiguredTeamDynamixClient(): UnifiedTeamDynamixClient {
  return new UnifiedTeamDynamixClient(getTeamDynamixConfig());
}

export function assertWriteToolsEnabled(config: TeamDynamixConfig): void {
  if (!config.enableWriteTools) {
    throw new Error('Write tools are disabled. Set TEAMDYNAMIX_ENABLE_WRITE_TOOLS=true in your environment.');
  }
}

export function assertDeleteToolsEnabled(config: TeamDynamixConfig): void {
  if (!config.enableDeleteTools) {
    throw new Error('Delete tools are disabled. Set TEAMDYNAMIX_ENABLE_DELETE_TOOLS=true in your environment.');
  }
}
