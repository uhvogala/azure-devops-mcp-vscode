import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import * as azureDevOps from 'azure-devops-node-api';
import {
	CommentThreadStatus,
	CommentType,
	GitPullRequest,
	GitPullRequestCommentThread,
	GitVersionType,
	PullRequestStatus,
} from 'azure-devops-node-api/interfaces/GitInterfaces';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as VSSInterfaces from 'azure-devops-node-api/interfaces/common/VSSInterfaces';
import * as z from 'zod/v4';
import { loadPullRequestReview, reviewerSummary } from './pull-request-review';
import { confirmedThreadStatusChangeSchema, pullRequestCommentSummary, ThreadStatusChange, updateThreadStatus } from './pull-request-threads';
import { registerPipelineTools } from './pipeline-tools';
import { mcpServerInfo, mcpServerInstructions } from './mcp-guidance';
import { pipelineWatchCommandSchema } from './pipeline-watch';
import { PipelineTaskTransport } from './pipeline-task-transport';

const repositorySchema = {
	organization: z.string().min(1).describe('Azure DevOps organization name.'),
	project: z.string().min(1).describe('Azure DevOps project name or ID.'),
	repository: z.string().min(1).describe('Git repository name or ID.'),
};

const pullRequestReviewCardUri = 'ui://azure-devops/pull-request-review.html';

interface OpenPullRequestFileDiffArguments {
	organization: string;
	project: string;
	repository: string;
	pullRequestId: number;
	path: string;
	originalPath?: string;
	sourceCommit: string;
	targetCommit: string;
	changeType: number;
}

interface OpenPullRequestFileArguments {
	organization: string;
	project: string;
	repository: string;
	path: string;
}

interface CheckoutPullRequestBranchArguments {
	organization: string;
	project: string;
	repository: string;
	branch: string;
}

interface PullRequestReviewStateArguments {
	organization: string;
	project: string;
	repository: string;
	pullRequestId: number;
	path?: string;
	reviewed?: boolean;
}

interface SharedStateSnapshot {
	value: unknown;
	version: number;
}

interface SharedStateWriteResult extends SharedStateSnapshot {
	applied: boolean;
}

interface WorkspaceRepository {
	organization: string;
	project: string;
	repository: string;
	currentBranch?: string;
}

interface WorkspaceRepositoryContext {
	repositories: WorkspaceRepository[];
	activeRepository?: WorkspaceRepository;
}

interface PullRequestDraftRecord {
	key: string;
	organization: string;
	project: string;
	repository: string;
	sourceRefName: string;
	targetRefName: string;
	title: string;
	description: string;
	reviewerIds: string[];
	changes: unknown[];
	changesTruncated?: boolean;
	changesError?: string;
}

const pullRequestDraftIndexKey = 'azure-devops-mcp.drafts';

function requiredEnvironment(name: string, environment = process.env): string {
	const value = environment[name];
	if (!value) {
		throw new Error(`Missing ${name}. Start this server from the Azure DevOps MCP VS Code extension.`);
	}
	return value;
}

export function createPipelineWatchController(environment = process.env) {
	return async (command: z.infer<typeof pipelineWatchCommandSchema>): Promise<Record<string, unknown>> => {
		const response = await fetch(requiredEnvironment('AZURE_DEVOPS_PIPELINE_WATCH_URL', environment), {
			method: 'POST',
			headers: { Authorization: `Bearer ${requiredEnvironment('AZURE_DEVOPS_DIFF_COMMAND_TOKEN', environment)}`, 'Content-Type': 'application/json' },
			body: JSON.stringify(command), signal: AbortSignal.timeout(10_000), redirect: 'error',
		});
		if (!response.ok) { throw new Error('Unable to control the local pipeline watch. Check the watch ID, deadline and window watch capacity.'); }
		return z.record(z.string(), z.unknown()).parse(await response.json());
	};
}

export function createTokenProvider(environment = process.env, requestTimeoutMs = 60_000): () => Promise<string> {
	const accessTokenUrl = environment.AZURE_DEVOPS_ACCESS_TOKEN_URL;
	if (!accessTokenUrl) {
		const accessToken = requiredEnvironment('AZURE_DEVOPS_ACCESS_TOKEN', environment);
		return async () => accessToken;
	}
	const commandToken = requiredEnvironment('AZURE_DEVOPS_DIFF_COMMAND_TOKEN', environment);
	return async () => {
		try {
			const response = await fetch(accessTokenUrl, {
				method: 'POST',
				headers: {
					Authorization: `Bearer ${commandToken}`,
					'Content-Type': 'application/json',
				},
				body: '{}',
				signal: AbortSignal.timeout(requestTimeoutMs),
			});
			if (!response.ok) {
				const detail = await response.text();
				throw new Error(detail || `Unable to obtain an Azure DevOps access token (${response.status}).`);
			}
			const payload: unknown = await response.json();
			if (!payload || typeof payload !== 'object' || typeof (payload as { accessToken?: unknown }).accessToken !== 'string') {
				throw new Error('The Azure DevOps access token response was invalid.');
			}
			return (payload as { accessToken: string }).accessToken;
		} catch (error) {
			if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
				throw new Error('Azure DevOps authentication timed out. Complete sign-in, then retry the command.');
			}
			throw error;
		}
	};
}

function pullRequestSummary(pullRequest: GitPullRequest): Record<string, unknown> {
	return {
		id: pullRequest.pullRequestId,
		title: pullRequest.title,
		description: pullRequest.description,
		status: pullRequest.status,
		url: pullRequest.url,
		createdAt: pullRequest.creationDate,
		sourceRef: pullRequest.sourceRefName,
		targetRef: pullRequest.targetRefName,
	};
}

function pullRequestResult(pullRequest: GitPullRequest): string {
	return JSON.stringify(pullRequestSummary(pullRequest), null, 2);
}

async function openPullRequestFileDiff(arguments_: OpenPullRequestFileDiffArguments): Promise<void> {
	await invokeExtensionCommand('AZURE_DEVOPS_DIFF_COMMAND_URL', arguments_);
}

async function openPullRequestFile(arguments_: OpenPullRequestFileArguments): Promise<void> {
	await invokeExtensionCommand('AZURE_DEVOPS_OPEN_FILE_URL', arguments_);
}

async function checkoutPullRequestBranch(arguments_: CheckoutPullRequestBranchArguments): Promise<string> {
	const response = await fetch(requiredEnvironment('AZURE_DEVOPS_CHECKOUT_BRANCH_URL'), {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${requiredEnvironment('AZURE_DEVOPS_DIFF_COMMAND_TOKEN')}`,
			'Content-Type': 'application/json',
		},
		body: JSON.stringify(arguments_),
	});
	if (!response.ok) {
		throw new Error((await response.text()) || `Unable to check out branch (${response.status}).`);
	}
	const body: unknown = await response.json();
	if (!body || typeof body !== 'object' || typeof (body as { currentBranch?: unknown }).currentBranch !== 'string') {
		throw new Error('Invalid branch checkout response.');
	}
	return (body as { currentBranch: string }).currentBranch;
}

function pullRequestReviewStateKey({ organization, project, repository, pullRequestId }: PullRequestReviewStateArguments): string {
	return `azure-devops-mcp.reviewed.${organization}.${project}.${repository}.${pullRequestId}`;
}

function repositoryRefreshStateKey({ organization, project, repository }: PullRequestReviewStateArguments): string {
	return `azure-devops-mcp.repository.${organization}.${project}.${repository}.changed`;
}

function pullRequestDraftStateKey({ organization, project, repository, sourceRef, targetRef, title }: {
	organization: string;
	project: string;
	repository: string;
	sourceRef: string;
	targetRef: string;
	title: string;
}): string {
	return `azure-devops-mcp.draft.${[organization, project, repository, sourceRef, targetRef, title].map(encodeURIComponent).join('.')}`;
}

function refFilter(ref: string): string {
	return ref.replace(/^refs\//, '');
}

function reviewedPaths(value: unknown): readonly string[] {
	return Array.isArray(value) ? value.filter((path): path is string => typeof path === 'string') : [];
}

async function getPullRequestReviewState(arguments_: PullRequestReviewStateArguments): Promise<readonly string[]> {
	const state = await getSharedState(pullRequestReviewStateKey(arguments_), []);
	return reviewedPaths(state.value);
}

async function getSharedState(key: string, defaultValue: unknown, wait = false, afterVersion = 0): Promise<SharedStateSnapshot> {
	const response = await fetch(requiredEnvironment('AZURE_DEVOPS_SHARED_STATE_URL'), {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${requiredEnvironment('AZURE_DEVOPS_DIFF_COMMAND_TOKEN')}`,
			'Content-Type': 'application/json',
		},
		body: JSON.stringify({ key, defaultValue, wait, afterVersion }),
	});
	if (!response.ok) {
		throw new Error((await response.text()) || `Unable to read shared state (${response.status}).`);
	}
	const body: unknown = await response.json();
	if (!body || typeof body !== 'object' || typeof (body as { version?: unknown }).version !== 'number') {
		throw new Error('Invalid shared state response.');
	}
	return body as SharedStateSnapshot;
}

async function setSharedState(key: string, value: unknown, expectedVersion?: number): Promise<SharedStateWriteResult> {
	const response = await fetch(requiredEnvironment('AZURE_DEVOPS_SHARED_STATE_URL'), {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${requiredEnvironment('AZURE_DEVOPS_DIFF_COMMAND_TOKEN')}`,
			'Content-Type': 'application/json',
		},
		body: JSON.stringify({ key, value, set: true, expectedVersion }),
	});
	if (!response.ok) {
		throw new Error((await response.text()) || `Unable to update shared state (${response.status}).`);
	}
	const body: unknown = await response.json();
	if (!body || typeof body !== 'object'
		|| typeof (body as { version?: unknown }).version !== 'number'
		|| typeof (body as { applied?: unknown }).applied !== 'boolean') {
		throw new Error('Invalid shared state response.');
	}
	return body as SharedStateWriteResult;
}

async function publishPullRequestCommentChange({ organization, project, repository, pullRequestId }: PullRequestReviewStateArguments, threadStatusChange?: ThreadStatusChange): Promise<void> {
	const key = repositoryRefreshStateKey({ organization, project, repository, pullRequestId });
	for (;;) {
		const state = await getSharedState(key, {});
		const value = state.value && typeof state.value === 'object' ? state.value as Record<string, unknown> : {};
		const result = await setSharedState(key, {
			...value,
			changedAt: Date.now(),
			pullRequestId,
			threadStatusChange: threadStatusChange ?? null,
		}, state.version);
		if (result.applied) {
			return;
		}
	}
}

function draftDescription(value: unknown, fallback: string): string {
	if (!value || typeof value !== 'object' || typeof (value as { description?: unknown }).description !== 'string') {
		return fallback;
	}
	return (value as { description: string }).description;
}

async function initializePullRequestDraftState(key: string, description: string): Promise<SharedStateSnapshot> {
	const state = await getSharedState(key, { description });
	if (state.version > 0) {
		return state;
	}
	const result = await setSharedState(key, { description }, 0);
	return result.applied ? result : getSharedState(key, { description });
}

function draftRecords(value: unknown): PullRequestDraftRecord[] {
	return Array.isArray(value) ? value.filter((record): record is PullRequestDraftRecord =>
		Boolean(record) && typeof record === 'object'
			&& typeof (record as PullRequestDraftRecord).key === 'string'
			&& typeof (record as PullRequestDraftRecord).title === 'string') : [];
}

async function registerPullRequestDraft(draft: PullRequestDraftRecord): Promise<void> {
	for (;;) {
		const state = await getSharedState(pullRequestDraftIndexKey, []);
		const records = draftRecords(state.value).filter(record => record.key !== draft.key);
		const result = await setSharedState(pullRequestDraftIndexKey, [draft, ...records], state.version);
		if (result.applied) {
			return;
		}
	}
}

async function removePullRequestDraft(arguments_: {
	organization: string;
	project: string;
	repository: string;
	sourceRef: string;
	targetRef: string;
	title: string;
}): Promise<void> {
	const key = pullRequestDraftStateKey(arguments_);
	await removePullRequestDraftByKey(key);
}

async function removePullRequestDraftByKey(key: string, state: { deleted?: true; submitted?: true } = { deleted: true }): Promise<void> {
	await setSharedState(key, state);
	for (;;) {
		const state = await getSharedState(pullRequestDraftIndexKey, []);
		const result = await setSharedState(pullRequestDraftIndexKey, draftRecords(state.value).filter(draft => draft.key !== key), state.version);
		if (result.applied) {
			return;
		}
	}
}

async function setPullRequestFileReviewed(arguments_: Required<PullRequestReviewStateArguments>): Promise<void> {
	const key = pullRequestReviewStateKey(arguments_);
	for (;;) {
		const state = await getSharedState(key, []);
		const paths = new Set(reviewedPaths(state.value));
		if (arguments_.reviewed) {
			paths.add(arguments_.path);
		} else {
			paths.delete(arguments_.path);
		}
		const result = await setSharedState(key, [...paths].sort(), state.version);
		if (result.applied) {
			return;
		}
	}
}

async function getWorkspaceRepositories(): Promise<WorkspaceRepositoryContext> {
	const response = await fetch(requiredEnvironment('AZURE_DEVOPS_WORKSPACE_CONTEXT_URL'), {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${requiredEnvironment('AZURE_DEVOPS_DIFF_COMMAND_TOKEN')}`,
			'Content-Type': 'application/json',
		},
		body: '{}',
	});
	if (!response.ok) {
		throw new Error((await response.text()) || `Unable to discover workspace repositories (${response.status}).`);
	}
	const body: unknown = await response.json();
	if (!body || typeof body !== 'object' || !Array.isArray((body as { repositories?: unknown }).repositories)) {
		throw new Error('Invalid workspace repository response.');
	}
	return body as WorkspaceRepositoryContext;
}

async function invokeExtensionCommand(urlEnvironment: string, arguments_: object): Promise<void> {
	const response = await fetch(requiredEnvironment(urlEnvironment), {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${requiredEnvironment('AZURE_DEVOPS_DIFF_COMMAND_TOKEN')}`,
			'Content-Type': 'application/json',
		},
		body: JSON.stringify(arguments_),
	});
	if (!response.ok) {
		const detail = await response.text();
		throw new Error(detail || `Unable to open the native diff view (${response.status}).`);
	}
}

async function main(): Promise<void> {
	const bridgeTokenFile = process.env.AZURE_DEVOPS_BRIDGE_TOKEN_FILE;
	if (bridgeTokenFile !== undefined) {
		const token = await readFile(bridgeTokenFile, 'utf8').catch(error => {
			throw new Error('Unable to read the Azure DevOps MCP bridge token. Reload the VS Code window and restart the MCP server.', { cause: error });
		});
		if (!/^[a-f0-9]{64}$/.test(token)) {
			throw new Error('Invalid Azure DevOps MCP bridge token. Reload the VS Code window and restart the MCP server.');
		}
		process.env.AZURE_DEVOPS_DIFF_COMMAND_TOKEN = token;
	}
	const getAccessToken = createTokenProvider();
	const experimentalListeners = process.env.AZURE_DEVOPS_EXPERIMENTAL_PIPELINE_LISTENERS === 'true';
	const server = new McpServer(
		{ ...mcpServerInfo, version: __AZURE_DEVOPS_MCP_VERSION__ },
		{
			instructions: mcpServerInstructions,
		},
	);

	server.registerResource(
		'Azure DevOps pull request review card',
		pullRequestReviewCardUri,
		{
			description: 'Interactive Azure DevOps pull request review card.',
			mimeType: 'text/html;profile=mcp-app',
			_meta: { ui: { prefersBorder: true } },
		},
		async uri => ({
			contents: [{
				uri: uri.href,
				mimeType: 'text/html;profile=mcp-app',
				text: await readFile(join(__dirname, 'pr-review-card.html'), 'utf8'),
			}],
		}),
	);

	server.registerTool(
		'get_workspace_repositories',
		{
			description: 'Discover Azure DevOps repositories for pull requests and CI pipelines. Returns organization, project, repository and currentBranch for the VS Code workspace. Use once when identifiers are unknown; activeRepository identifies the active editor repository. Then use list_pipelines with repository to discover CI definitions, or PR tools for pull requests.',
			inputSchema: z.object({}),
		},
		async () => {
			const context = await getWorkspaceRepositories();
			return { content: [{ type: 'text', text: JSON.stringify(context, null, 2) }], structuredContent: context };
		},
	);

	const getGitApi = async (organization: string) => {
		const accessToken = await getAccessToken();
		const connection = new azureDevOps.WebApi(
			`https://dev.azure.com/${encodeURIComponent(organization)}`,
			azureDevOps.getBearerHandler(accessToken),
			{ socketTimeout: 20_000 },
		);
		return connection.getGitApi();
	};

	const getPipelineConnection = async (organization: string) => {
		const connection = new azureDevOps.WebApi(
			`https://dev.azure.com/${encodeURIComponent(organization)}`,
			azureDevOps.getBearerHandler(await getAccessToken()),
			{ socketTimeout: 20_000 },
		);
		return connection;
	};
	registerPipelineTools(server, {
		getBuildApi: async organization => (await getPipelineConnection(organization)).getBuildApi(),
		getGitApi,
		getPipelinesApi: async organization => (await getPipelineConnection(organization)).getPipelinesApi(),
		controlPipelineWatch: createPipelineWatchController(),
		experimentalListeners,
	});

	const getWorkItemTrackingApi = async (organization: string) => {
		const accessToken = await getAccessToken();
		const connection = new azureDevOps.WebApi(
			`https://dev.azure.com/${encodeURIComponent(organization)}`,
			azureDevOps.getBearerHandler(accessToken),
			{ socketTimeout: 20_000 },
		);
		return connection.getWorkItemTrackingApi();
	};

	const getAuthenticatedUserId = async (organization: string): Promise<string> => {
		const accessToken = await getAccessToken();
		const connection = new azureDevOps.WebApi(
			`https://dev.azure.com/${encodeURIComponent(organization)}`,
			azureDevOps.getBearerHandler(accessToken),
			{ socketTimeout: 20_000 },
		);
		const connectionData = await connection.connect();
		const userId = connectionData.authenticatedUser?.id;
		if (!userId) {
			throw new Error('Azure DevOps did not return the signed-in user identity.');
		}
		return userId;
	};

	const listPullRequestWorkItems = async (organization: string, project: string, repository: string, pullRequestId: number) => {
		const gitApi = await getGitApi(organization);
		const references = await gitApi.getPullRequestWorkItemRefs(repository, pullRequestId, project);
		const workItemIds = references
			.map(reference => Number(reference.id))
			.filter(Number.isSafeInteger);
		if (workItemIds.length === 0) {
			return [];
		}
		const workItems = await (await getWorkItemTrackingApi(organization)).getWorkItems(
			workItemIds,
			['System.Id', 'System.Title', 'System.Description', 'System.WorkItemType', 'System.State', 'System.TeamProject'],
			undefined,
			undefined,
			undefined,
		);
		const workItemsById = new Map(workItems.map(workItem => [workItem.id, workItem]));
		return workItemIds.flatMap(id => {
			const workItem = workItemsById.get(id);
			if (!workItem) {
				return [];
			}
			return [{
				id,
				title: workItem.fields?.['System.Title'],
				description: workItem.fields?.['System.Description'],
				type: workItem.fields?.['System.WorkItemType'],
				state: workItem.fields?.['System.State'],
				url: `https://dev.azure.com/${encodeURIComponent(organization)}/${encodeURIComponent(String(workItem.fields?.['System.TeamProject'] ?? project))}/_workitems/edit/${id}`,
			}];
		});
	};

	const linkPullRequestWorkItems = async (
		organization: string,
		project: string,
		repository: string,
		pullRequestId: number,
		workItemIds: number[],
		workItemProject = project,
	) => {
		const gitApi = await getGitApi(organization);
		const [repositoryInfo, references] = await Promise.all([
			gitApi.getRepository(repository, project),
			gitApi.getPullRequestWorkItemRefs(repository, pullRequestId, project),
		]);
		const projectId = repositoryInfo.project?.id;
		if (!projectId || !repositoryInfo.id) {
			throw new Error('Azure DevOps did not return the project and repository IDs required to link work items.');
		}
		const existingWorkItemIds = new Set(references.map(reference => Number(reference.id)).filter(Number.isSafeInteger));
		const workItemIdsToLink = [...new Set(workItemIds)].filter(id => !existingWorkItemIds.has(id));
		const artifactUri = `vstfs:///Git/PullRequestId/${projectId}%2F${repositoryInfo.id}%2F${pullRequestId}`;
		const workItemTrackingApi = await getWorkItemTrackingApi(organization);
		for (const workItemId of workItemIdsToLink) {
			const document = [{
				op: VSSInterfaces.Operation.Add,
				path: '/relations/-',
				value: {
					rel: 'ArtifactLink',
					url: artifactUri,
					attributes: { name: 'Pull Request' },
				},
			}] as VSSInterfaces.JsonPatchDocument;
			await workItemTrackingApi.updateWorkItem({}, document, workItemId, workItemProject);
		}
		return {
			linkedWorkItemIds: workItemIdsToLink,
			workItemProject,
			alreadyLinkedWorkItemIds: workItemIds.filter(id => existingWorkItemIds.has(id)),
		};
	};

	const queryWorkItems = async (organization: string, project: string, wiql: string, limit: number) => {
		const workItemTrackingApi = await getWorkItemTrackingApi(organization);
		const queryResult = await workItemTrackingApi.queryByWiql({ query: wiql }, { project }, undefined, limit);
		const workItemIds = (queryResult.workItems ?? []).map(reference => Number(reference.id)).filter(Number.isSafeInteger);
		if (workItemIds.length === 0) {
			return [];
		}
		const workItems = await workItemTrackingApi.getWorkItems(
			workItemIds,
			[
				'System.Id',
				'System.Title',
				'System.Description',
				'Microsoft.VSTS.Common.AcceptanceCriteria',
				'Microsoft.VSTS.TCM.ReproSteps',
				'System.WorkItemType',
				'System.State',
				'System.Tags',
				'System.ChangedDate',
				'System.TeamProject',
			],
			undefined,
			undefined,
			undefined,
			project,
		);
		const workItemsById = new Map(workItems.map(workItem => [workItem.id, workItem]));
		return workItemIds.flatMap(id => {
			const workItem = workItemsById.get(id);
			if (!workItem) {
				return [];
			}
			return [{
				id,
				title: workItem.fields?.['System.Title'],
				description: workItem.fields?.['System.Description'],
				acceptanceCriteria: workItem.fields?.['Microsoft.VSTS.Common.AcceptanceCriteria'],
				reproSteps: workItem.fields?.['Microsoft.VSTS.TCM.ReproSteps'],
				type: workItem.fields?.['System.WorkItemType'],
				state: workItem.fields?.['System.State'],
				tags: workItem.fields?.['System.Tags'],
				changedAt: workItem.fields?.['System.ChangedDate'],
				url: `https://dev.azure.com/${encodeURIComponent(organization)}/${encodeURIComponent(String(workItem.fields?.['System.TeamProject'] ?? project))}/_workitems/edit/${id}`,
			}];
		});
	};

	const pullRequestReviewResult = async (
		pullRequest: GitPullRequest,
		organization: string,
		project: string,
		repository: string,
	) => {
		const [loadedReview, workItems] = await Promise.all([
			loadPullRequestReview(pullRequest, { organization, project, repository }, {
				getGitApi,
				getCurrentUserId: getAuthenticatedUserId,
				getReviewedPaths: getPullRequestReviewState,
			}),
			listPullRequestWorkItems(organization, project, repository, pullRequest.pullRequestId!).catch(() => []),
		]);
		const sharedStateKey = pullRequestReviewStateKey({ organization, project, repository, pullRequestId: pullRequest.pullRequestId! });
		const sharedState = await getSharedState(sharedStateKey, []);
		const repositoryStateKey = repositoryRefreshStateKey({ organization, project, repository, pullRequestId: pullRequest.pullRequestId! });
		const repositoryState = await getSharedState(repositoryStateKey, {});
		const workspace = await getWorkspaceRepositories();
		const currentBranch = (workspace.activeRepository?.organization === organization
			&& workspace.activeRepository.project === project
			&& workspace.activeRepository.repository === repository
			? workspace.activeRepository
			: workspace.repositories.find(candidate => candidate.organization === organization && candidate.project === project && candidate.repository === repository))?.currentBranch;
		const review = {
			...loadedReview,
			workItems,
			currentBranch,
			sharedState: { key: sharedStateKey, version: sharedState.version },
			repositoryState: { key: repositoryStateKey, version: repositoryState.version },
		};
		return {
			content: [{
				type: 'text' as const,
				text: JSON.stringify({ ...pullRequestSummary(pullRequest), reviewers: review.reviewers, workItems, changes: review.changes, changesTruncated: review.changesTruncated }, null, 2),
			}],
			structuredContent: review,
		};
	};

	const pullRequestDraftChanges = async (
		organization: string,
		project: string,
		repository: string,
		sourceRef: string,
		targetRef: string,
	) => {
		try {
			const gitApi = await getGitApi(organization);
			const [sourceRefs, targetRefs] = await Promise.all([
				gitApi.getRefs(repository, project, refFilter(sourceRef)),
				gitApi.getRefs(repository, project, refFilter(targetRef)),
			]);
			const sourceCommit = sourceRefs.find(ref => ref.name === sourceRef)?.objectId;
			const targetCommit = targetRefs.find(ref => ref.name === targetRef)?.objectId;
			if (!sourceCommit || !targetCommit) {
				throw new Error('Azure DevOps could not resolve the source or target branch head.');
			}
			const mergeBase = (await gitApi.getMergeBases(repository, sourceCommit, targetCommit, project))[0]?.commitId;
			if (!mergeBase) {
				throw new Error('Azure DevOps could not determine the draft merge base.');
			}
			const changes = await gitApi.getCommitDiffs(
				repository,
				project,
				false,
				20,
				undefined,
				{ version: mergeBase, versionType: GitVersionType.Commit },
				{ version: sourceCommit, versionType: GitVersionType.Commit },
			);
			const changeEntries = (changes.changes ?? []).flatMap(change => change.item?.path && !change.item.isFolder ? [{
				path: change.item.path,
				changeType: change.changeType,
			}] : []);
			return {
				changes: changeEntries.filter(change => !changeEntries.some(other => other.path.startsWith(`${change.path}/`))),
				changesTruncated: !changes.allChangesIncluded,
			};
		} catch (error) {
			return {
				changes: [],
				changesTruncated: false,
				changesError: error instanceof Error ? error.message : 'Azure DevOps could not load changed files.',
			};
		}
	};

	server.registerTool(
		'list_pull_requests',
		{
			description: 'List pull requests in an Azure DevOps Git repository. Follow up with get_pull_request to show an interactive review card for a specific one.',
			inputSchema: z.object({
				...repositorySchema,
				status: z.enum(['active', 'abandoned', 'completed', 'all']).default('active'),
				top: z.number().int().min(1).max(100).default(25),
			}),
		},
		async ({ organization, project, repository, status, top }) => {
			const statuses = {
				active: PullRequestStatus.Active,
				abandoned: PullRequestStatus.Abandoned,
				completed: PullRequestStatus.Completed,
				all: PullRequestStatus.All,
			};
			const pullRequests = await (await getGitApi(organization)).getPullRequests(
				repository,
				{ status: statuses[status] },
				project,
				undefined,
				undefined,
				top,
			);
			return { content: [{ type: 'text', text: JSON.stringify(pullRequests.map(pullRequestSummary), null, 2) }] };
		},
	);

	server.registerTool(
		'open_pull_request_file',
		{
			description: 'Open a changed pull request file from the matching local VS Code workspace folder.',
			inputSchema: z.object({
				...repositorySchema,
				path: z.string().min(1).describe('Changed repository file path.'),
			}),
			_meta: {
				ui: { visibility: ['model', 'app'] },
				'ui/visibility': ['model', 'app'],
			},
		},
		async ({ organization, project, repository, path }) => {
			await openPullRequestFile({ organization, project, repository, path });
			return { content: [{ type: 'text', text: `Opened local file ${path}.` }] };
		},
	);

	server.registerTool(
		'list_pull_request_comments',
		{
			description: 'List Azure DevOps discussion threads on a pull request, including file and line locations.',
			inputSchema: z.object({
				...repositorySchema,
				pullRequestId: z.number().int().positive(),
			}),
		},
		async ({ organization, project, repository, pullRequestId }) => {
			const threads = await (await getGitApi(organization)).getThreads(repository, pullRequestId, project);
			return {
				content: [{ type: 'text', text: JSON.stringify(threads.map(pullRequestCommentSummary), null, 2) }],
			};
		},
	);

	server.registerTool(
		'add_pull_request_comment',
		{
			description: 'Create an Azure DevOps pull request comment. Include path and line for a comment that appears in the native diff editor.',
			inputSchema: z.object({
				...repositorySchema,
				pullRequestId: z.number().int().positive(),
				content: z.string().min(1).describe('Comment text.'),
				path: z.string().min(1).optional().describe('Changed repository file path for a line comment.'),
				line: z.number().int().positive().optional().describe('1-based line in the pull request source file.'),
			}),
		},
		async ({ organization, project, repository, pullRequestId, content, path, line }) => {
			if ((path === undefined) !== (line === undefined)) {
				throw new Error('Specify both path and line for a file comment, or neither for a general comment.');
			}
			const commentThread: GitPullRequestCommentThread = {
				comments: [{ content, commentType: CommentType.Text }],
				status: CommentThreadStatus.Active,
				threadContext: path && line ? {
					filePath: path,
					rightFileStart: { line, offset: 1 },
					rightFileEnd: { line, offset: 1 },
				} : undefined,
			};
			const thread = await (await getGitApi(organization)).createThread(commentThread, repository, pullRequestId, project);
			await publishPullRequestCommentChange({ organization, project, repository, pullRequestId });
			return { content: [{ type: 'text', text: JSON.stringify(pullRequestCommentSummary(thread), null, 2) }] };
		},
	);

	server.registerTool(
		'reply_to_pull_request_comment',
		{
			description: 'Reply to an existing Azure DevOps pull request comment thread.',
			inputSchema: z.object({
				...repositorySchema,
				pullRequestId: z.number().int().positive(),
				threadId: z.number().int().positive(),
				content: z.string().min(1).describe('Reply text.'),
			}),
		},
		async ({ organization, project, repository, pullRequestId, threadId, content }) => {
			const comment = await (await getGitApi(organization)).createComment({
				content,
				commentType: CommentType.Text,
			}, repository, pullRequestId, threadId, project);
			await publishPullRequestCommentChange({ organization, project, repository, pullRequestId });
			return {
				content: [{
					type: 'text',
					text: JSON.stringify({
						id: comment.id,
						author: comment.author?.displayName,
						content: comment.content,
						publishedAt: comment.publishedDate,
					}, null, 2),
				}],
			};
		},
	);

	server.registerTool(
		'update_pull_request_thread_status',
		{
			title: 'Update Pull Request Thread Status',
			description: 'Set the status of an Azure DevOps pull request discussion thread. Use list_pull_request_comments to find its thread ID (not a comment ID). Only change a thread status when the user explicitly confirms the thread and new status.',
			inputSchema: confirmedThreadStatusChangeSchema,
		},
		async ({ confirm: _confirm, ...change }) => {
			const updated = await updateThreadStatus(await getGitApi(change.organization), change);
			await publishPullRequestCommentChange(change, change);
			return { content: [{ type: 'text', text: JSON.stringify(updated) }], structuredContent: updated };
		},
	);

	server.registerTool(
		'checkout_pull_request_branch',
		{
			description: 'Check out a pull request source or target branch in the matching local VS Code workspace folder.',
			inputSchema: z.object({
				...repositorySchema,
				branch: z.string().startsWith('refs/heads/').describe('Pull request sourceRef or targetRef.'),
			}),
			_meta: {
				ui: { visibility: ['model', 'app'] },
				'ui/visibility': ['model', 'app'],
			},
		},
		async ({ organization, project, repository, branch }) => {
			const currentBranch = await checkoutPullRequestBranch({ organization, project, repository, branch });
			return {
				content: [{ type: 'text', text: `Checked out ${currentBranch}.` }],
				structuredContent: { currentBranch },
			};
		},
	);

	server.registerTool(
		'set_pull_request_file_reviewed',
		{
			description: 'Mark a pull request file as reviewed or not reviewed. Review state is stored in the current VS Code workspace.',
			inputSchema: z.object({
				...repositorySchema,
				pullRequestId: z.number().int().positive(),
				path: z.string().min(1).describe('Changed repository file path.'),
				reviewed: z.boolean().describe('Whether the file has been reviewed.'),
			}),
			_meta: {
				ui: { visibility: ['model', 'app'] },
				'ui/visibility': ['model', 'app'],
			},
		},
		async ({ organization, project, repository, pullRequestId, path, reviewed }) => {
			await setPullRequestFileReviewed({ organization, project, repository, pullRequestId, path, reviewed });
			return { content: [{ type: 'text', text: `${reviewed ? 'Marked' : 'Marked not'} reviewed: ${path}.` }] };
		},
	);

	server.registerTool(
		'get_shared_state',
		{
			description: 'Read a value from the extension shared state store. Reserved for MCP Apps.',
			inputSchema: z.object({
				key: z.string().min(1),
				defaultValue: z.unknown().optional(),
			}),
			_meta: { ui: { visibility: ['app'] }, 'ui/visibility': ['app'] },
		},
		async ({ key, defaultValue }) => {
			const state = await getSharedState(key, defaultValue ?? null);
			return { content: [{ type: 'text', text: JSON.stringify(state) }], structuredContent: state };
		},
	);

	server.registerTool(
		'wait_for_shared_state',
		{
			description: 'Wait for a newer version of a shared state value. Reserved for MCP Apps.',
			inputSchema: z.object({
				key: z.string().min(1),
				afterVersion: z.number().int().nonnegative(),
				defaultValue: z.unknown().optional(),
			}),
			_meta: { ui: { visibility: ['app'] }, 'ui/visibility': ['app'] },
		},
		async ({ key, afterVersion, defaultValue }) => {
			const state = await getSharedState(key, defaultValue ?? null, true, afterVersion);
			return { content: [{ type: 'text', text: JSON.stringify(state) }], structuredContent: state };
		},
	);

	server.registerTool(
		'set_shared_state',
		{
			description: 'Write a value to the extension shared state store and notify subscribers. Reserved for MCP Apps.',
			inputSchema: z.object({
				key: z.string().min(1),
				value: z.unknown(),
				expectedVersion: z.number().int().nonnegative().optional(),
			}),
			_meta: { ui: { visibility: ['app'] }, 'ui/visibility': ['app'] },
		},
		async ({ key, value, expectedVersion }) => {
			const state = await setSharedState(key, value, expectedVersion);
			return { content: [{ type: 'text', text: JSON.stringify(state) }], structuredContent: state };
		},
	);

	server.registerTool(
		'delete_pull_request_draft',
		{
			description: 'Delete a locally stored pull request draft. Reserved for MCP Apps.',
			inputSchema: z.object({ key: z.string().min(1) }),
			_meta: { ui: { visibility: ['app'] }, 'ui/visibility': ['app'] },
		},
		async ({ key }) => {
			await removePullRequestDraftByKey(key);
			return { content: [{ type: 'text', text: 'Draft deleted.' }], structuredContent: { deleted: true } };
		},
	);

	server.registerTool(
		'list_pull_request_work_items',
		{
			description: 'List work items already related to an Azure DevOps pull request, including their Azure DevOps description content. Use after get_pull_request to inspect existing links and after linking to verify the result. Linked items may belong to another project in the same Azure DevOps organization. This tool only reads existing links; use query_work_items to discover candidates and link_pull_request_work_items to change links.',
			inputSchema: z.object({
				...repositorySchema,
				pullRequestId: z.number().int().positive().describe('Azure DevOps pull request ID whose existing work-item links will be read.'),
			}),
		},
		async ({ organization, project, repository, pullRequestId }) => {
			const workItems = await listPullRequestWorkItems(organization, project, repository, pullRequestId);
			return { content: [{ type: 'text', text: JSON.stringify(workItems, null, 2) }], structuredContent: { workItems } };
		},
	);

	server.registerTool(
		'query_work_items',
		{
			description: "Find Azure DevOps work items with a read-only WIQL query and retrieve their credentialed description, acceptance criteria, and repro steps when present. Before calling, inspect the pull request or user request and compose filters and ordering that fit that specific context; do not rely on a fixed relevance rule. The work-item project may differ from the pull request repository's project when both belong to this Azure DevOps organization. Use a flat SELECT [System.Id] FROM WorkItems query, for example: SELECT [System.Id] FROM WorkItems WHERE [System.Title] CONTAINS WORDS 'authentication' AND [System.State] <> 'Closed' ORDER BY [System.ChangedDate] DESC. The project is supplied separately, so @project is available in the query. Present returned candidates to the user before linking any item.",
			inputSchema: z.object({
				organization: z.string().min(1).describe('Azure DevOps organization name.'),
				project: z.string().min(1).describe('Azure DevOps project name or ID.'),
				wiql: z.string().min(1).max(4_000).describe('Read-only WIQL flat WorkItems query. Include SELECT [System.Id] and choose filters and ORDER BY for the current task.'),
				limit: z.number().int().min(1).max(200).default(25).describe('Maximum candidates to return. Start with a small limit unless the user requests a broad search.'),
			}),
		},
		async ({ organization, project, wiql, limit }) => {
			const workItems = await queryWorkItems(organization, project, wiql, limit);
			return { content: [{ type: 'text', text: JSON.stringify({ workItems }, null, 2) }], structuredContent: { workItems } };
		},
	);

	server.registerTool(
		'link_pull_request_work_items',
		{
			description: 'Link explicitly selected Azure DevOps work items to an existing pull request. First inspect current links with list_pull_request_work_items or discover candidates with query_work_items. Show the user the exact work-item IDs and titles, ask whether to link them, and call this tool only after explicit confirmation. This changes remote work items; confirm must be true. For items in another project within the same Azure DevOps organization, keep project as the pull request repository project and set workItemProject to the project that owns the work items. Existing links are preserved and duplicate IDs are skipped.',
			inputSchema: z.object({
				...repositorySchema,
				pullRequestId: z.number().int().positive().describe('Azure DevOps pull request ID that will receive the work-item links.'),
				workItemIds: z.array(z.number().int().positive()).min(1).describe('Exact work-item IDs approved by the user for linking.'),
				workItemProject: z.string().min(1).optional().describe('Project that owns the work items. Omit when it is the same as the pull request repository project.'),
				confirm: z.literal(true).describe('Set only after the user explicitly confirms linking these specific work-item IDs.'),
			}),
		},
		async ({ organization, project, repository, pullRequestId, workItemIds, workItemProject }) => {
			const result = await linkPullRequestWorkItems(organization, project, repository, pullRequestId, workItemIds, workItemProject);
			const workItems = await listPullRequestWorkItems(organization, project, repository, pullRequestId);
			return { content: [{ type: 'text', text: JSON.stringify({ ...result, workItems }, null, 2) }], structuredContent: { ...result, workItems } };
		},
	);

	server.registerTool(
		'get_pull_request',
		{
			description: 'Show an Azure DevOps pull request by ID as an interactive review card with approvals, checkout, and file actions. Call only when the user asks to show, open, view, or review the pull request; this always opens a card.',
			inputSchema: z.object({
				...repositorySchema,
				pullRequestId: z.number().int().positive(),
			}),
			_meta: {
				ui: { resourceUri: pullRequestReviewCardUri },
				'ui/resourceUri': pullRequestReviewCardUri,
			},
		},
		async ({ organization, project, repository, pullRequestId }) => {
			const gitApi = await getGitApi(organization);
			const pullRequest = await gitApi.getPullRequest(repository, pullRequestId, project);
			return pullRequestReviewResult(pullRequest, organization, project, repository);
		},
	);

	server.registerTool(
		'get_pull_request_summary',
		{
			description: 'Read an Azure DevOps pull request without opening an interactive card. Use for quiet inspection, reloads, and verification after a mutation; use get_pull_request only when a card was explicitly requested.',
			inputSchema: z.object({
				...repositorySchema,
				pullRequestId: z.number().int().positive(),
			}),
		},
		async ({ organization, project, repository, pullRequestId }) => {
			const pullRequest = await (await getGitApi(organization)).getPullRequest(repository, pullRequestId, project);
			return { content: [{ type: 'text', text: pullRequestResult(pullRequest) }] };
		},
	);

	server.registerTool(
		'approve_pull_request',
		{
			description: 'Approve an Azure DevOps pull request as the signed-in user.',
			inputSchema: z.object({
				...repositorySchema,
				pullRequestId: z.number().int().positive(),
			}),
			_meta: {
				ui: { visibility: ['model', 'app'] },
				'ui/visibility': ['model', 'app'],
			},
		},
		async ({ organization, project, repository, pullRequestId }) => {
			const gitApi = await getGitApi(organization);
			const userId = await getAuthenticatedUserId(organization);
			const reviewer = await gitApi.createPullRequestReviewer(
				{ id: userId, vote: 10 },
				repository,
				pullRequestId,
				userId,
				project,
			);
			const reviewers = await gitApi.getPullRequestReviewers(repository, pullRequestId, project);
			return {
				content: [{ type: 'text', text: JSON.stringify({ reviewer: reviewerSummary(reviewer), reviewers: reviewers.map(reviewerSummary) }, null, 2) }],
				structuredContent: { reviewer: reviewerSummary(reviewer), reviewers: reviewers.map(reviewerSummary) },
			};
		},
	);

	server.registerTool(
		'open_pull_request_file_diff',
		{
			description: 'Open a pull request file comparison in VS Code\'s native diff editor.',
			inputSchema: z.object({
				...repositorySchema,
				pullRequestId: z.number().int().positive().describe('Azure DevOps pull request ID.'),
				path: z.string().min(1).describe('Changed repository file path.'),
				originalPath: z.string().min(1).optional().describe('Previous file path for renamed files.'),
				sourceCommit: z.string().min(1).describe('Pull request source commit ID.'),
				targetCommit: z.string().min(1).describe('Pull request target commit ID.'),
				changeType: z.number().int().nonnegative().describe('Azure DevOps change type from get_pull_request.'),
			}),
			_meta: {
				ui: { visibility: ['model', 'app'] },
				'ui/visibility': ['model', 'app'],
			},
		},
		async ({ organization, project, repository, pullRequestId, path, originalPath, sourceCommit, targetCommit, changeType }) => {
			await openPullRequestFileDiff({
				organization,
				project,
				repository,
				pullRequestId,
				path,
				originalPath,
				sourceCommit,
				targetCommit,
				changeType,
			});
			return { content: [{ type: 'text', text: `Opened native diff for ${path}.` }] };
		},
	);

	server.registerTool(
		'create_pull_request',
		{
			description: 'Prepare an Azure DevOps pull request draft for review. This does not create a remote pull request.',
			inputSchema: z.object({
				...repositorySchema,
				sourceRef: z.string().startsWith('refs/heads/'),
				targetRef: z.string().startsWith('refs/heads/'),
				title: z.string().min(1).max(255),
				description: z.string().optional(),
				reviewerIds: z.array(z.string().min(1)).optional(),
			}),
			_meta: {
				ui: { resourceUri: pullRequestReviewCardUri },
				'ui/resourceUri': pullRequestReviewCardUri,
			},
		},
		async ({ organization, project, repository, sourceRef, targetRef, title, description, reviewerIds }) => {
			const changedFiles = await pullRequestDraftChanges(organization, project, repository, sourceRef, targetRef);
			const draftStateKey = pullRequestDraftStateKey({ organization, project, repository, sourceRef, targetRef, title });
			const draftState = await initializePullRequestDraftState(draftStateKey, description ?? '');
			const draftRecord: PullRequestDraftRecord = {
				key: draftStateKey,
				organization,
				project,
				repository,
				sourceRefName: sourceRef,
				targetRefName: targetRef,
				title,
				description: draftDescription(draftState.value, description ?? ''),
				reviewerIds: reviewerIds ?? [],
				...changedFiles,
			};
			await registerPullRequestDraft(draftRecord);
			const draft = {
				...draftRecord,
				mode: 'create',
				sharedState: { key: draftStateKey, version: draftState.version },
			};
			return {
				content: [{ type: 'text', text: JSON.stringify(draft, null, 2) }],
				structuredContent: draft,
			};
		},
	);

	server.registerTool(
		'submit_pull_request',
		{
			description: 'Create a reviewed Azure DevOps pull request. First prepare the draft with create_pull_request, let the user review or edit the title and description, then ask for explicit confirmation before calling. This changes remote state. When workItemIds are supplied, confirm that the user also approves linking those exact IDs; use query_work_items first when candidates need to be found. Set workItemProject when the approved items belong to another project in the same Azure DevOps organization.',
			inputSchema: z.object({
				...repositorySchema,
				sourceRef: z.string().startsWith('refs/heads/'),
				targetRef: z.string().startsWith('refs/heads/'),
				title: z.string().min(1).max(255),
				description: z.string(),
				reviewerIds: z.array(z.string().min(1)).default([]),
				workItemIds: z.array(z.number().int().positive()).default([]).describe('Optional exact work-item IDs approved by the user for linking after the pull request is created.'),
				workItemProject: z.string().min(1).optional().describe('Project that owns workItemIds. Omit when it is the same as the pull request repository project.'),
				confirm: z.literal(true).describe('Set only after the user explicitly confirms creation and any supplied work-item links.'),
			}),
			_meta: {
				ui: { visibility: ['model', 'app'], resourceUri: pullRequestReviewCardUri },
				'ui/visibility': ['model', 'app'],
				'ui/resourceUri': pullRequestReviewCardUri,
			},
		},
		async ({ organization, project, repository, sourceRef, targetRef, title, description, reviewerIds, workItemIds, workItemProject }) => {
			const pullRequest = await (await getGitApi(organization)).createPullRequest({
				sourceRefName: sourceRef,
				targetRefName: targetRef,
				title,
				description,
				reviewers: reviewerIds.map(id => ({ id })),
			}, repository, project);
			if (workItemIds.length > 0) {
				await linkPullRequestWorkItems(organization, project, repository, pullRequest.pullRequestId!, workItemIds, workItemProject);
			}
			await removePullRequestDraftByKey(
				pullRequestDraftStateKey({ organization, project, repository, sourceRef, targetRef, title }),
				{ submitted: true },
			);
			return pullRequestReviewResult(pullRequest, organization, project, repository);
		},
	);

	server.registerTool(
		'update_pull_request',
		{
			description: 'Update the title, description, or target branch of an active Azure DevOps pull request. First show the pull request and confirm the exact requested changes with the user. This changes remote state. Azure DevOps may reject target-branch updates when pull request retargeting is not enabled for the repository.',
			inputSchema: z.object({
				...repositorySchema,
				pullRequestId: z.number().int().positive().describe('Azure DevOps pull request ID.'),
				title: z.string().min(1).max(255).optional().describe('Replacement pull request title.'),
				description: z.string().max(4000).optional().describe('Replacement pull request description. An empty string clears it.'),
				targetRef: z.string().startsWith('refs/heads/').optional().describe('Replacement target branch ref. Use only when retargeting is intended.'),
				confirm: z.literal(true).describe('Set only after the user explicitly confirms the exact requested changes.'),
			}).refine(({ title, description, targetRef }) => title !== undefined || description !== undefined || targetRef !== undefined, {
				message: 'Provide at least one of title, description, or targetRef.',
			}),
		},
		async ({ organization, project, repository, pullRequestId, title, description, targetRef }) => {
			const pullRequest = await (await getGitApi(organization)).updatePullRequest({
				...(title === undefined ? {} : { title }),
				...(description === undefined ? {} : { description }),
				...(targetRef === undefined ? {} : { targetRefName: targetRef }),
			}, repository, pullRequestId, project);
			return { content: [{ type: 'text', text: pullRequestResult(pullRequest) }] };
		},
	);

	const transport = new StdioServerTransport();
	await server.connect(experimentalListeners ? new PipelineTaskTransport(transport) : transport);
}

if (require.main === module) {
	void main();
}