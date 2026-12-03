import * as vscode from 'vscode';
import * as azureDevOps from 'azure-devops-node-api';
import {
	CommentType,
	CommentThreadStatus,
	GitPullRequest,
	GitPullRequestCommentThread,
	GitVersionType,
	PullRequestStatus,
	VersionControlChangeType,
} from 'azure-devops-node-api/interfaces/GitInterfaces';
import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { AzureDevOpsAuthentication } from './authentication';
import { loadPullRequestReview } from './pull-request-review';
import { confirmedThreadStatusChangeSchema, isDiscussionThread, threadStatusChangeSchema, ThreadStatusChange, threadStatusName, ThreadStatusName, threadStatusOptions, threadStatuses, updateThreadStatus } from './pull-request-threads';
import { mcpServerLabel } from './mcp-guidance';
import { dirname, join } from 'node:path';
import { PipelineWatchStore, pipelineWatchCommandSchema } from './pipeline-watch';
import { experimentalPipelineListenersEnabled, inspectPipelineListenerHost, registerPipelineListenerTool } from './pipeline-listener-tools';

const providerId = 'azure-devops-mcp.pull-requests';
const pullRequestContentScheme = 'azure-devops-pr';
const openPullRequestFileDiffCommand = 'azure-devops-mcp.openPullRequestFileDiff';
const replyToPullRequestCommentCommand = 'azure-devops-mcp.replyToPullRequestComment';
const changePullRequestThreadStatusCommand = 'azure-devops-mcp.changePullRequestThreadStatus';
const addPullRequestCommentCommand = 'azure-devops-mcp.addPullRequestComment';
const openLocalPullRequestFileCommand = 'azure-devops-mcp.openLocalPullRequestFile';
const pullRequestsViewId = 'azure-devops-mcp.pullRequests';
const reviewViewId = 'azure-devops-mcp.review';
const refreshOverviewCommand = 'azure-devops-mcp.refreshOverview';
const selectOverviewRepositoryCommand = 'azure-devops-mcp.selectOverviewRepository';
const pullRequestDraftIndexKey = 'azure-devops-mcp.drafts';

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

interface GitRepository {
	rootUri: vscode.Uri;
	state: {
		remotes: readonly { name: string; fetchUrl?: string; pushUrl?: string }[];
		HEAD?: { name?: string };
		onDidChange: vscode.Event<void>;
	};
	checkout(treeish: string): Promise<void>;
	fetch(options?: { remote?: string; ref?: string }): Promise<void>;
}

interface GitApi {
	state: 'uninitialized' | 'initialized';
	onDidChangeState: vscode.Event<'uninitialized' | 'initialized'>;
	repositories: readonly GitRepository[];
	getRepository(uri: vscode.Uri): GitRepository | undefined;
	onDidOpenRepository: vscode.Event<GitRepository>;
}

interface GitExtension {
	getAPI(version: 1): GitApi;
}

interface OverviewPullRequest {
	id: number;
	title: string;
	sourceRef: string;
	targetRef: string;
}

interface OverviewPullRequestDraft {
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

function repositoryFromRemote(remote: string): WorkspaceRepository | undefined {
	const match = remote.match(/^https:\/\/(?:[^@/]+@)?dev\.azure\.com\/([^/]+)\/([^/]+)\/_git\/([^/]+?)(?:\.git)?$/)
		?? remote.match(/^https:\/\/([^/.]+)\.visualstudio\.com\/([^/]+)\/_git\/([^/]+?)(?:\.git)?$/)
		?? remote.match(/^git@ssh\.dev\.azure\.com:v3\/([^/]+)\/([^/]+)\/([^/]+?)(?:\.git)?$/)
		?? remote.match(/^ssh:\/\/git@ssh\.dev\.azure\.com\/v3\/([^/]+)\/([^/]+)\/([^/]+?)(?:\.git)?$/);
	if (!match) {
		return undefined;
	}
	return { organization: match[1], project: match[2], repository: match[3] };
}

function repositoryKey(repository: WorkspaceRepository): string {
	return `${repository.organization}/${repository.project}/${repository.repository}`;
}

function repositoryRefreshStateKey(repository: WorkspaceRepository): string {
	return `azure-devops-mcp.repository.${repository.organization}.${repository.project}.${repository.repository}.changed`;
}

function reviewHtml(webview: vscode.Webview, extensionUri: vscode.Uri): string {
	const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'dist', 'pr-overview.js'));
	const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'dist', 'review-card.css'));
	const reviewAssets = Object.fromEntries(Object.entries({
		notReviewed: 'not-reviewed.svg',
		openDiff: 'open-diff.svg',
		openFile: 'open-file.svg',
		reviewed: 'reviewed.svg',
	}).map(([name, file]) => [name, webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'resources', file)).toString()]));
	const nonce = randomBytes(16).toString('hex');
	return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; img-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<link rel="stylesheet" href="${styleUri}"></head><body><script nonce="${nonce}">globalThis.__azureDevOpsMcpReviewAssets = ${JSON.stringify(reviewAssets)};</script><script nonce="${nonce}" src="${scriptUri}"></script></body></html>`;
}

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

interface PullRequestCommentThreadReference {
	organization: string;
	project: string;
	repository: string;
	pullRequestId: number;
	threadId: number;
}

interface PullRequestCommentDocumentReference {
	organization: string;
	project: string;
	repository: string;
	pullRequestId: number;
	path: string;
}

export interface CheckoutPullRequestBranchArguments {
	organization: string;
	project: string;
	repository: string;
	branch: string;
}

export interface PullRequestReviewStateArguments {
	organization: string;
	project: string;
	repository: string;
	pullRequestId: number;
	path?: string;
	reviewed?: boolean;
}

interface SubmitPullRequestArguments {
	organization: string;
	project: string;
	repository: string;
	sourceRef: string;
	targetRef: string;
	title: string;
	description: string;
	reviewerIds: string[];
	confirm: true;
}

interface SharedStateRequest {
	key: string;
	afterVersion?: number;
	expectedVersion?: number;
	wait?: boolean;
	defaultValue?: unknown;
	value?: unknown;
	set?: boolean;
}

interface ReviewStateStorage {
	get<T>(section: string, defaultValue?: T): T;
	update(section: string, value: unknown): Thenable<void>;
}

export interface SharedStateSnapshot<T> {
	value: T;
	version: number;
}

export interface SharedStateChange extends SharedStateSnapshot<unknown> {
	key: string;
}

export interface SharedStateWriteResult<T> {
	applied: boolean;
	snapshot: SharedStateSnapshot<T>;
}

export class SharedWorkspaceStateStore implements vscode.Disposable {
	private readonly updates = new Map<string, Promise<void>>();
	private readonly changed = new vscode.EventEmitter<SharedStateChange>();

	public readonly onDidChange = this.changed.event;

	public constructor(private readonly storage: ReviewStateStorage) {
	}

	public get<T>(key: string, defaultValue: T): SharedStateSnapshot<T> {
		return {
			value: this.storage.get<T>(key, defaultValue),
			version: this.storage.get<number>(this.versionKey(key), 0),
		};
	}

	public async set<T>(key: string, value: T): Promise<SharedStateSnapshot<T>> {
		return this.update(key, value, () => value);
	}

	public async update<T>(key: string, defaultValue: T, transform: (currentValue: T) => T): Promise<SharedStateSnapshot<T>> {
		const previousUpdate = this.updates.get(key) ?? Promise.resolve();
		let snapshot: SharedStateSnapshot<T> | undefined;
		const update = previousUpdate.catch(() => undefined).then(async () => {
			const current = this.get(key, defaultValue);
			const value = transform(current.value);
			const version = current.version + 1;
			await this.storage.update(key, value);
			await this.storage.update(this.versionKey(key), version);
			snapshot = { value, version };
			this.changed.fire({ key, ...snapshot });
		});
		this.updates.set(key, update);
		try {
			await update;
			return snapshot!;
		} finally {
			if (this.updates.get(key) === update) {
				this.updates.delete(key);
			}
		}
	}

	public async compareAndSet<T>(key: string, defaultValue: T, expectedVersion: number, value: T): Promise<SharedStateWriteResult<T>> {
		const previousUpdate = this.updates.get(key) ?? Promise.resolve();
		let result: SharedStateWriteResult<T> | undefined;
		const update = previousUpdate.catch(() => undefined).then(async () => {
			const current = this.get(key, defaultValue);
			if (current.version !== expectedVersion) {
				result = { applied: false, snapshot: current };
				return;
			}
			const snapshot = { value, version: current.version + 1 };
			await this.storage.update(key, value);
			await this.storage.update(this.versionKey(key), snapshot.version);
			this.changed.fire({ key, ...snapshot });
			result = { applied: true, snapshot };
		});
		this.updates.set(key, update);
		try {
			await update;
			return result!;
		} finally {
			if (this.updates.get(key) === update) {
				this.updates.delete(key);
			}
		}
	}

	public async waitForChange<T>(key: string, afterVersion: number, defaultValue: T, timeoutMs = 25_000): Promise<SharedStateSnapshot<T>> {
		const current = this.get(key, defaultValue);
		if (current.version > afterVersion) {
			return current;
		}
		return new Promise(resolve => {
			const listener = this.onDidChange(change => {
				if (change.key !== key || change.version <= afterVersion) {
					return;
				}
				clearTimeout(timeout);
				listener.dispose();
				resolve({ value: change.value as T, version: change.version });
			});
			const timeout = setTimeout(() => {
				listener.dispose();
				resolve(this.get(key, defaultValue));
			}, timeoutMs);
		});
	}

	public dispose(): void {
		this.changed.dispose();
	}

	private versionKey(key: string): string {
		return `${key}.version`;
	}
}

export class PullRequestReviewStateStore {
	private readonly state: SharedWorkspaceStateStore;

	public constructor(storage: ReviewStateStorage | SharedWorkspaceStateStore) {
		this.state = storage instanceof SharedWorkspaceStateStore ? storage : new SharedWorkspaceStateStore(storage);
	}

	public getReviewedPaths(arguments_: PullRequestReviewStateArguments): readonly string[] {
		return this.getState(arguments_).value;
	}

	public getState(arguments_: PullRequestReviewStateArguments): SharedStateSnapshot<readonly string[]> {
		return this.state.get(this.key(arguments_), []);
	}

	public async setFileReviewed({ path, reviewed, ...review }: Required<PullRequestReviewStateArguments>): Promise<void> {
		await this.state.update(this.key(review), [] as string[], currentPaths => {
			const reviewedPaths = new Set(currentPaths);
			if (reviewed) {
				reviewedPaths.add(path);
			} else {
				reviewedPaths.delete(path);
			}
			return [...reviewedPaths].sort();
		});
	}

	public key({ organization, project, repository, pullRequestId }: PullRequestReviewStateArguments): string {
		return `azure-devops-mcp.reviewed.${organization}.${project}.${repository}.${pullRequestId}`;
	}
}

function isOpenPullRequestFileDiffArguments(value: unknown): value is OpenPullRequestFileDiffArguments {
	if (!value || typeof value !== 'object') {
		return false;
	}

	const arguments_ = value as Record<string, unknown>;
	return [
		'organization',
		'project',
		'repository',
		'path',
		'sourceCommit',
		'targetCommit',
	].every(key => typeof arguments_[key] === 'string' && arguments_[key].length > 0)
		&& typeof arguments_.pullRequestId === 'number'
		&& typeof arguments_.changeType === 'number'
		&& (arguments_.originalPath === undefined || typeof arguments_.originalPath === 'string');
}

function isSharedStateRequest(value: unknown): value is SharedStateRequest {
	if (!value || typeof value !== 'object') {
		return false;
	}
	const request = value as Record<string, unknown>;
	return typeof request.key === 'string'
		&& request.key.length > 0
		&& (request.afterVersion === undefined || (typeof request.afterVersion === 'number' && Number.isInteger(request.afterVersion) && request.afterVersion >= 0))
		&& (request.expectedVersion === undefined || (typeof request.expectedVersion === 'number' && Number.isInteger(request.expectedVersion) && request.expectedVersion >= 0))
		&& (request.wait === undefined || typeof request.wait === 'boolean')
		&& (request.set === undefined || typeof request.set === 'boolean');
}

function isSubmitPullRequestArguments(value: unknown): value is SubmitPullRequestArguments {
	if (!value || typeof value !== 'object') {
		return false;
	}
	const arguments_ = value as Record<string, unknown>;
	return ['organization', 'project', 'repository', 'sourceRef', 'targetRef', 'title', 'description'].every(key => typeof arguments_[key] === 'string' && arguments_[key].length > 0)
		&& Array.isArray(arguments_.reviewerIds) && arguments_.reviewerIds.every(id => typeof id === 'string')
		&& arguments_.confirm === true;
}

function isOpenPullRequestFileArguments(value: unknown): value is OpenPullRequestFileArguments {
	if (!value || typeof value !== 'object') {
		return false;
	}

	const arguments_ = value as Record<string, unknown>;
	return ['organization', 'project', 'repository', 'path']
		.every(key => typeof arguments_[key] === 'string' && arguments_[key].length > 0);
}

function isCheckoutPullRequestBranchArguments(value: unknown): value is CheckoutPullRequestBranchArguments {
	if (!value || typeof value !== 'object') {
		return false;
	}

	const arguments_ = value as Record<string, unknown>;
	return ['organization', 'project', 'repository', 'branch']
		.every(key => typeof arguments_[key] === 'string' && arguments_[key].length > 0);
}

function isPullRequestReviewStateArguments(value: unknown): value is PullRequestReviewStateArguments {
	if (!value || typeof value !== 'object') {
		return false;
	}

	const arguments_ = value as Record<string, unknown>;
	return ['organization', 'project', 'repository'].every(key => typeof arguments_[key] === 'string' && arguments_[key].length > 0)
		&& typeof arguments_.pullRequestId === 'number'
		&& (arguments_.path === undefined || typeof arguments_.path === 'string')
		&& (arguments_.reviewed === undefined || typeof arguments_.reviewed === 'boolean');
}

function contentUri(arguments_: OpenPullRequestFileDiffArguments, path: string, commit: string): vscode.Uri {
	return vscode.Uri.from({
		scheme: pullRequestContentScheme,
		path,
		query: new URLSearchParams({
			organization: arguments_.organization,
			project: arguments_.project,
			repository: arguments_.repository,
			pullRequestId: String(arguments_.pullRequestId),
			commit,
		}).toString(),
	});
}

function commentDocumentReference(uri: vscode.Uri): PullRequestCommentDocumentReference | undefined {
	if (uri.scheme !== pullRequestContentScheme) {
		return undefined;
	}
	const query = new URLSearchParams(uri.query);
	const organization = query.get('organization');
	const project = query.get('project');
	const repository = query.get('repository');
	const pullRequestId = Number(query.get('pullRequestId'));
	if (!organization || !project || !repository || !Number.isInteger(pullRequestId) || pullRequestId <= 0) {
		return undefined;
	}
	return { organization, project, repository, pullRequestId, path: uri.path };
}

function threadRange(thread: GitPullRequestCommentThread, side: 'left' | 'right'): vscode.Range | undefined {
	const context = thread.threadContext;
	const start = side === 'right' ? context?.rightFileStart?.line : context?.leftFileStart?.line;
	const end = side === 'right' ? context?.rightFileEnd?.line ?? start : context?.leftFileEnd?.line ?? start;
	if (!start || !end) {
		return undefined;
	}
	return new vscode.Range(start - 1, 0, end - 1, Number.MAX_SAFE_INTEGER);
}

function threadComments(thread: GitPullRequestCommentThread): vscode.Comment[] {
	return (thread.comments ?? [])
		.filter(comment => !comment.isDeleted && comment.content)
		.map(comment => ({
			body: new vscode.MarkdownString(comment.content),
			mode: vscode.CommentMode.Preview,
			author: { name: comment.author?.displayName ?? 'Azure DevOps user' },
			timestamp: comment.publishedDate,
		}));
}

async function streamToString(stream: NodeJS.ReadableStream): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of stream) {
		chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
	}
	return Buffer.concat(chunks).toString('utf8');
}

export class PullRequestCommandBridge implements vscode.Disposable {
	private readonly token = randomBytes(32).toString('hex');
	private tokenFile: string | undefined;
	private server: Server | undefined;
	private startPromise: Promise<number> | undefined;
	private readonly pipelineWatches: PipelineWatchStore;

	public constructor(
		private readonly openDiff: (arguments_: OpenPullRequestFileDiffArguments) => Promise<void>,
		private readonly openFile: (arguments_: OpenPullRequestFileArguments) => Promise<void>,
		private readonly checkoutBranch: (arguments_: CheckoutPullRequestBranchArguments) => Promise<string>,
		private readonly getWorkspaceRepositoryContext: () => Promise<WorkspaceRepositoryContext>,
		private readonly sharedState: SharedWorkspaceStateStore,
		private readonly getAccessToken: (interactive: boolean) => Promise<string>,
		pipelineWatches?: PipelineWatchStore,
	) {
		this.pipelineWatches = pipelineWatches ?? new PipelineWatchStore(async request => {
			const connection = new azureDevOps.WebApi(
				`https://dev.azure.com/${encodeURIComponent(request.organization)}`,
				azureDevOps.getBearerHandler(await this.getAccessToken(false)),
				{ socketTimeout: 20_000 },
			);
			return (await connection.getBuildApi()).getBuild(request.project, request.runId);
		});
	}

	public async getServerEnvironment(): Promise<Record<string, string>> {
		const port = await this.start();
		return {
			AZURE_DEVOPS_DIFF_COMMAND_URL: `http://127.0.0.1:${port}/open-pull-request-file-diff`,
			AZURE_DEVOPS_OPEN_FILE_URL: `http://127.0.0.1:${port}/open-pull-request-file`,
			AZURE_DEVOPS_CHECKOUT_BRANCH_URL: `http://127.0.0.1:${port}/checkout-pull-request-branch`,
			AZURE_DEVOPS_SHARED_STATE_URL: `http://127.0.0.1:${port}/shared-state`,
			AZURE_DEVOPS_WORKSPACE_CONTEXT_URL: `http://127.0.0.1:${port}/workspace-repositories`,
			AZURE_DEVOPS_ACCESS_TOKEN_URL: `http://127.0.0.1:${port}/access-token`,
			AZURE_DEVOPS_PIPELINE_WATCH_URL: `http://127.0.0.1:${port}/pipeline-watch`,
			AZURE_DEVOPS_DIFF_COMMAND_TOKEN: this.token,
		};
	}

	public async getMcpLaunchEnvironment(): Promise<Record<string, string>> {
		const environment = await this.getServerEnvironment();
		delete environment.AZURE_DEVOPS_DIFF_COMMAND_TOKEN;
		if (!this.tokenFile) {
			const directory = mkdtempSync(join(tmpdir(), 'azure-devops-mcp-'));
			const tokenFile = join(directory, 'bridge-token');
			try {
				writeFileSync(tokenFile, this.token, { flag: 'wx', mode: 0o600 });
			} catch (error) {
				rmSync(tokenFile, { force: true });
				rmdirSync(directory);
				throw error;
			}
			this.tokenFile = tokenFile;
		}
		return { ...environment, AZURE_DEVOPS_BRIDGE_TOKEN_FILE: this.tokenFile };
	}

	public dispose(): void {
		this.pipelineWatches.dispose();
		this.server?.close();
		if (this.tokenFile) {
			rmSync(this.tokenFile, { force: true });
			rmdirSync(dirname(this.tokenFile));
			this.tokenFile = undefined;
		}
	}

	public async controlPipelineWatch(input: unknown): Promise<Record<string, unknown>> {
		const command = pipelineWatchCommandSchema.parse(input);
		if (command.action === 'inspect') { return inspectPipelineListenerHost(); }
		const watch = command.action === 'start' ? this.pipelineWatches.start(command.request)
			: command.action === 'probe' ? this.pipelineWatches.startProbe(command.request)
			: command.action === 'get' ? this.pipelineWatches.get(command.watchId)
			: command.action === 'stop' ? this.pipelineWatches.stop(command.watchId) : undefined;
		if (!watch) { return { watches: this.pipelineWatches.list() }; }
		if (command.action === 'stop') { return { watch }; }
		const port = await this.start();
		const args = [join(__dirname, 'pipeline-wait.js'), '--url', `http://127.0.0.1:${port}/pipeline-watch-result/${watch.watchId}`,
			'--timeout-seconds', String(Math.max(1, Math.ceil((Date.parse(watch.expiresAt) - Date.now()) / 1000)) + 5)];
		const quote = (value: string) => `'${value.replace(/'/g, process.platform === 'win32' ? "''" : "'\\''")}'`;
		return { watch, wait: { executable: 'node', args, command: `${process.platform === 'win32' ? '& ' : ''}${['node', ...args].map(quote).join(' ')}` } };
	}

	private start(): Promise<number> {
		this.startPromise ??= new Promise((resolve, reject) => {
			this.server = createServer((request, response) => {
				void this.handleRequest(request, response);
			});
			this.server.once('error', reject);
			this.server.listen(0, '127.0.0.1', () => {
				this.server?.off('error', reject);
				const address = this.server?.address();
				if (!address || typeof address === 'string') {
					reject(new Error('Unable to start the Azure DevOps pull request diff bridge.'));
					return;
				}
				resolve(address.port);
			});
		});
		return this.startPromise;
	}

	private async handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const watchResult = /^\/pipeline-watch-result\/([a-f0-9]{64})$/.exec(request.url ?? '');
		if (request.method === 'GET' && watchResult) {
			try {
				const snapshot = await this.pipelineWatches.wait(watchResult[1]!);
				response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
					.end(JSON.stringify(snapshot));
			} catch {
				response.writeHead(404).end();
			}
			return;
		}
		if (request.method !== 'POST' || request.headers.authorization !== `Bearer ${this.token}`) {
			response.writeHead(404).end();
			return;
		}

		try {
			const chunks: Buffer[] = [];
			for await (const chunk of request) {
				chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
			}
			const arguments_: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
			if (request.url === '/pipeline-watch') {
				const parsed = pipelineWatchCommandSchema.safeParse(arguments_);
				if (!parsed.success) { response.writeHead(400).end(); return; }
				try {
					const result = await this.controlPipelineWatch(parsed.data);
					response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
						.end(JSON.stringify(result));
				} catch {
					response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Unknown watch or watch capacity exceeded.');
				}
				return;
			}
			if (request.url === '/open-pull-request-file-diff' && isOpenPullRequestFileDiffArguments(arguments_)) {
				await this.openDiff(arguments_);
				response.writeHead(204).end();
				return;
			}
			if (request.url === '/open-pull-request-file' && isOpenPullRequestFileArguments(arguments_)) {
				await this.openFile(arguments_);
				response.writeHead(204).end();
				return;
			}
			if (request.url === '/checkout-pull-request-branch' && isCheckoutPullRequestBranchArguments(arguments_)) {
				const currentBranch = await this.checkoutBranch(arguments_);
				response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
					.end(JSON.stringify({ currentBranch }));
				return;
			}
			if (request.url === '/workspace-repositories') {
				response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
					.end(JSON.stringify(await this.getWorkspaceRepositoryContext()));
				return;
			}
			if (request.url === '/access-token') {
				const accessToken = await this.getAccessToken(true);
				response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
					.end(JSON.stringify({ accessToken }));
				return;
			}
			if (request.url === '/shared-state' && isSharedStateRequest(arguments_)) {
				const defaultValue = arguments_.defaultValue ?? null;
				const snapshot = arguments_.set
					? arguments_.expectedVersion === undefined
						? { applied: true, snapshot: await this.sharedState.set(arguments_.key, arguments_.value ?? null) }
						: await this.sharedState.compareAndSet(arguments_.key, defaultValue, arguments_.expectedVersion, arguments_.value ?? null)
					: arguments_.wait
					? await this.sharedState.waitForChange(arguments_.key, arguments_.afterVersion ?? 0, defaultValue)
					: this.sharedState.get(arguments_.key, defaultValue);
				response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
					.end(JSON.stringify('snapshot' in snapshot ? { ...snapshot.snapshot, applied: snapshot.applied } : snapshot));
				return;
			}

			{
				response.writeHead(400).end();
				return;
			}
		} catch (error) {
			const detail = error instanceof Error ? error.message : 'Unable to open the native diff view.';
			response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }).end(detail);
		}
	}
}

export function activate(context: vscode.ExtensionContext): void {
	const authentication = new AzureDevOpsAuthentication();
	const getGitApi = async (organization: string) => {
		const environment = await authentication.getServerEnvironment();
		const connection = new azureDevOps.WebApi(
			`https://dev.azure.com/${encodeURIComponent(organization)}`,
			azureDevOps.getBearerHandler(environment.AZURE_DEVOPS_ACCESS_TOKEN),
			{ socketTimeout: 20_000 },
		);
		return connection.getGitApi();
	};
	const getWorkItemTrackingApi = async (organization: string) => {
		const environment = await authentication.getServerEnvironment();
		const connection = new azureDevOps.WebApi(
			`https://dev.azure.com/${encodeURIComponent(organization)}`,
			azureDevOps.getBearerHandler(environment.AZURE_DEVOPS_ACCESS_TOKEN),
			{ socketTimeout: 20_000 },
		);
		return connection.getWorkItemTrackingApi();
	};
	const getAuthenticatedUserId = async (organization: string): Promise<string> => {
		const environment = await authentication.getServerEnvironment();
		const connection = new azureDevOps.WebApi(
			`https://dev.azure.com/${encodeURIComponent(organization)}`,
			azureDevOps.getBearerHandler(environment.AZURE_DEVOPS_ACCESS_TOKEN),
			{ socketTimeout: 20_000 },
		);
		const userId = (await connection.connect()).authenticatedUser?.id;
		if (!userId) {
			throw new Error('Azure DevOps did not return the signed-in user identity.');
		}
		return userId;
	};
	const listPullRequestWorkItems = async ({ organization, project, repository, pullRequestId }: Pick<PullRequestReviewStateArguments, 'organization' | 'project' | 'repository' | 'pullRequestId'>) => {
		const references = await (await getGitApi(organization)).getPullRequestWorkItemRefs(repository, pullRequestId, project);
		const workItemIds = references.map(reference => Number(reference.id)).filter(Number.isSafeInteger);
		if (workItemIds.length === 0) {
			return [];
		}
		const workItems = await (await getWorkItemTrackingApi(organization)).getWorkItems(
			workItemIds,
			['System.Id', 'System.Title', 'System.Description', 'System.WorkItemType', 'System.State', 'System.TeamProject'],
		);
		const workItemsById = new Map(workItems.map(workItem => [workItem.id, workItem]));
		return workItemIds.flatMap(id => {
			const workItem = workItemsById.get(id);
			return workItem ? [{
				id,
				title: workItem.fields?.['System.Title'],
				description: workItem.fields?.['System.Description'],
				type: workItem.fields?.['System.WorkItemType'],
				state: workItem.fields?.['System.State'],
				url: `https://dev.azure.com/${encodeURIComponent(organization)}/${encodeURIComponent(String(workItem.fields?.['System.TeamProject'] ?? project))}/_workitems/edit/${id}`,
			}] : [];
		});
	};
	const loadReviewWithWorkItems = async (
		pullRequest: GitPullRequest,
		identity: Pick<PullRequestReviewStateArguments, 'organization' | 'project' | 'repository' | 'pullRequestId'>,
	) => {
		const [review, workItems] = await Promise.all([
			loadPullRequestReview(pullRequest, identity, {
				getGitApi,
				getCurrentUserId: getAuthenticatedUserId,
				getReviewedPaths: reviewState => Promise.resolve(reviewStateStore.getReviewedPaths(reviewState)),
			}),
			listPullRequestWorkItems(identity).catch(() => []),
		]);
		return { ...review, workItems };
	};
	let prDocumentContext = false;
	const setPrDocumentContext = async (value: boolean): Promise<void> => {
		prDocumentContext = value;
		await vscode.commands.executeCommand('setContext', 'azureDevOpsMcpPrDocument', value);
	};
	const commentController = vscode.comments.createCommentController('azure-devops-mcp.pull-request-comments', 'Azure DevOps');
	commentController.commentingRangeProvider = {
		provideCommentingRanges: () => [],
	};
	const renderedCommentThreads = new Map<string, vscode.CommentThread[]>();
	const commentThreadReferences = new WeakMap<vscode.CommentThread, PullRequestCommentThreadReference>();
	const renderedThreadStatuses = new WeakMap<vscode.CommentThread, ThreadStatusName>();
	const displayThreadStatus = (thread: vscode.CommentThread, id: number | undefined, status: ThreadStatusName | undefined): void => {
		if (status) {renderedThreadStatuses.set(thread, status);}
		thread.label = `Azure DevOps thread #${id ?? '?'} · ${status ? threadStatuses[status].label : 'Unknown'}`;
		thread.state = status && status !== 'active' && status !== 'pending'
			? vscode.CommentThreadState.Resolved
			: vscode.CommentThreadState.Unresolved;
	};
	const changeThreadStatus = async (change: ThreadStatusChange) => {
		const updated = await updateThreadStatus(await getGitApi(change.organization), change);
		await publishPullRequestCommentChange(change, change);
		return updated;
	};
	const azureComment = (content: string, author: string, timestamp?: Date): vscode.Comment => ({
		body: new vscode.MarkdownString(content),
		mode: vscode.CommentMode.Preview,
		author: { name: author },
		timestamp,
	});
	const addAzureDevOpsReply = async (thread: vscode.CommentThread, text: string): Promise<void> => {
		const reference = commentThreadReferences.get(thread);
		if (!reference || !text.trim()) {
			return;
		}
		const comment = await (await getGitApi(reference.organization)).createComment({
			content: text.trim(),
			commentType: CommentType.Text,
		}, reference.repository, reference.pullRequestId, reference.threadId, reference.project);
		thread.comments = [
			...thread.comments,
			azureComment(comment.content ?? text.trim(), comment.author?.displayName ?? 'Azure DevOps user', comment.publishedDate),
		];
		await publishPullRequestCommentChange(reference);
	};
	const renderPullRequestComments = async (arguments_: PullRequestCommentDocumentReference, uri: vscode.Uri, side: 'left' | 'right'): Promise<void> => {
		const key = uri.toString();
		for (const thread of renderedCommentThreads.get(key) ?? []) {
			thread.dispose();
		}
		const gitApi = await getGitApi(arguments_.organization);
		const threads = await gitApi.getThreads(arguments_.repository, arguments_.pullRequestId, arguments_.project);
		const rendered = threads.flatMap(thread => {
			if (thread.isDeleted || thread.threadContext?.filePath !== arguments_.path) {
				return [];
			}
			const range = threadRange(thread, side);
			if (side === 'left' && threadRange(thread, 'right')) {
				return [];
			}
			const comments = threadComments(thread);
			if (!range || comments.length === 0) {
				return [];
			}
			const commentThread = commentController.createCommentThread(uri, range, comments);
			displayThreadStatus(commentThread, thread.id, threadStatusName(thread.status));
			commentThread.contextValue = isDiscussionThread(thread) ? 'azure-devops-thread-editable' : 'azure-devops-thread';
			commentThread.canReply = false;
			if (thread.id !== undefined) {
				commentThreadReferences.set(commentThread, {
					organization: arguments_.organization,
					project: arguments_.project,
					repository: arguments_.repository,
					pullRequestId: arguments_.pullRequestId,
					threadId: thread.id,
				});
			}
			return [commentThread];
		});
		renderedCommentThreads.set(key, rendered);
	};
	const addAzureDevOpsComment = async (uri: vscode.Uri, line: number): Promise<void> => {
		const reference = commentDocumentReference(uri);
		if (!reference || line <= 0) {
			return;
		}
		const text = await vscode.window.showInputBox({
			prompt: `Add Azure DevOps comment at line ${line}`,
			placeHolder: 'Write a comment',
			ignoreFocusOut: true,
		});
		if (!text?.trim()) {
			return;
		}
		await (await getGitApi(reference.organization)).createThread({
			comments: [{ content: text.trim(), commentType: CommentType.Text }],
			status: CommentThreadStatus.Active,
			threadContext: {
				filePath: reference.path,
				rightFileStart: { line, offset: 1 },
				rightFileEnd: { line, offset: 1 },
			},
		}, reference.repository, reference.pullRequestId, reference.project);
		await renderPullRequestComments(reference, uri, 'right');
		await publishPullRequestCommentChange(reference);
	};
	const openPullRequestFileDiff = async (arguments_: OpenPullRequestFileDiffArguments): Promise<void> => {
		const isAdded = (arguments_.changeType & VersionControlChangeType.Add) !== 0;
		const isDeleted = (arguments_.changeType & VersionControlChangeType.Delete) !== 0;
		const originalPath = arguments_.originalPath ?? arguments_.path;
		const left = isAdded
			? vscode.Uri.parse('untitled:Azure DevOps pull request base does not contain this file')
			: contentUri(arguments_, originalPath, arguments_.targetCommit);
		const right = isDeleted
			? vscode.Uri.parse('untitled:Azure DevOps pull request source does not contain this file')
			: contentUri(arguments_, arguments_.path, arguments_.sourceCommit);
		await setPrDocumentContext(true);
		await vscode.commands.executeCommand(
			'vscode.diff',
			left,
			right,
			`PR: ${arguments_.path}`,
		);
		await Promise.all([
			renderPullRequestComments({ ...arguments_, path: originalPath }, left, 'left'),
			renderPullRequestComments(arguments_, right, 'right'),
		]);
	};
	const gitRepositoryForRepository = async (repository: string): Promise<GitRepository | undefined> =>
		(await ensureGitApi()).repositories.find(candidate => {
			const remote = candidate.state.remotes.find(remote => remote.name === 'origin');
			const identity = repositoryFromRemote(remote?.fetchUrl ?? remote?.pushUrl ?? '');
			return identity?.repository === repository;
		});
	const openPullRequestFile = async ({ repository, path }: OpenPullRequestFileArguments): Promise<void> => {
		const pathSegments = path.split('/').filter(Boolean);
		if (!path.startsWith('/') || pathSegments.some(segment => segment === '.' || segment === '..')) {
			throw new Error('Invalid pull request file path.');
		}

		const gitRepository = await gitRepositoryForRepository(repository);
		if (!gitRepository) {
			throw new Error(`Open the ${repository} workspace folder to view this local file.`);
		}

		const fileUri = vscode.Uri.joinPath(gitRepository.rootUri, ...pathSegments);
		try {
			await vscode.workspace.fs.stat(fileUri);
		} catch {
			throw new Error(`${path} is not present in the local ${repository} workspace.`);
		}
		await vscode.window.showTextDocument(fileUri, { preview: true });
	};
	const updatePrDocumentContext = async (editor: vscode.TextEditor | undefined): Promise<void> => {
		const isPrDocument = Boolean(commentDocumentReference(editor?.document.uri ?? vscode.Uri.parse('untitled:')));
		if (isPrDocument !== prDocumentContext) {
			await setPrDocumentContext(isPrDocument);
		}
	};
	const checkoutPullRequestBranch = async ({ repository, branch }: CheckoutPullRequestBranchArguments): Promise<string> => {
		if (!branch.startsWith('refs/heads/')) {
			throw new Error('Only pull request branch refs can be checked out.');
		}
		const branchName = branch.slice('refs/heads/'.length);
		if (!branchName || branchName.includes('..') || branchName.startsWith('/') || branchName.endsWith('/')) {
			throw new Error('Invalid pull request branch name.');
		}
		const gitRepository = await gitRepositoryForRepository(repository);
		if (!gitRepository) {
			throw new Error(`Open the ${repository} workspace folder to check out this branch.`);
		}
		try {
			await gitRepository.checkout(branchName);
		} catch {
			try {
				await gitRepository.fetch({
					remote: 'origin',
					ref: `refs/heads/${branchName}:refs/remotes/origin/${branchName}`,
				});
				await gitRepository.checkout(branchName);
			} catch (error) {
				const detail = error instanceof Error ? error.message : 'Git could not check out the branch.';
				throw new Error(detail);
			}
		}
		return gitRepository.state.HEAD?.name ?? branchName;
	};
	const sharedState = new SharedWorkspaceStateStore(context.workspaceState);
	context.subscriptions.push(sharedState);
	const reviewStateStore = new PullRequestReviewStateStore(sharedState);
	const publishPullRequestCommentChange = async ({ organization, project, repository, pullRequestId }: PullRequestReviewStateArguments, threadStatusChange?: ThreadStatusChange): Promise<void> => {
		await sharedState.update<Record<string, unknown>>(repositoryRefreshStateKey({ organization, project, repository }), {}, value => ({
			...value,
			changedAt: Date.now(),
			pullRequestId,
			threadStatusChange: threadStatusChange ?? null,
		}));
	};
	let reviewWebview: vscode.WebviewView | undefined;
	let selectedOverviewRepositoryKey = context.workspaceState.get<string>('azure-devops-mcp.overview.repository');
	let selectedOverviewPullRequestId: number | undefined;
	let treeRepository: WorkspaceRepository | undefined;
	let treePullRequests: readonly OverviewPullRequest[] = [];
	let treeError: string | undefined;
	let treeLoading = false;
	const treeChanged = new vscode.EventEmitter<void>();
	let selectedDraftKey = context.workspaceState.get<string>('azure-devops-mcp.draft.selected');
	let treeDrafts: readonly OverviewPullRequestDraft[] = [];
	const materializeDraft = (draft: OverviewPullRequestDraft) => {
		const state = sharedState.get(draft.key, { description: draft.description });
		const description = state.value && typeof state.value === 'object' && typeof (state.value as { description?: unknown }).description === 'string'
			? (state.value as { description: string }).description
			: draft.description;
		return { ...draft, mode: 'create', description, sharedState: { key: draft.key, version: state.version } };
	};
	const refreshDrafts = async (openSelected = false): Promise<void> => {
		treeDrafts = sharedState.get<readonly OverviewPullRequestDraft[]>(pullRequestDraftIndexKey, [] as OverviewPullRequestDraft[]).value;
		if (!treeDrafts.some(draft => draft.key === selectedDraftKey)) {
			selectedDraftKey = treeDrafts[0]?.key;
		}
		await context.workspaceState.update('azure-devops-mcp.draft.selected', selectedDraftKey);
		treeChanged.fire();
		if (openSelected) {
			const draft = treeDrafts.find(candidate => candidate.key === selectedDraftKey);
			if (draft) {
				await reviewWebview?.webview.postMessage({ draft: materializeDraft(draft) });
			}
		}
	};
	const deleteDraft = async (draftKey: string): Promise<void> => {
		await sharedState.set(draftKey, { deleted: true });
		await sharedState.update<OverviewPullRequestDraft[]>(pullRequestDraftIndexKey, [], drafts => drafts.filter(draft => draft.key !== draftKey));
		if (selectedDraftKey === draftKey) {
			selectedDraftKey = undefined;
			await context.workspaceState.update('azure-devops-mcp.draft.selected', undefined);
			await reviewWebview?.webview.postMessage({ error: 'Draft deleted.' });
		}
	};
	const workspaceRepositories = async (): Promise<WorkspaceRepository[]> => {
		return (await ensureGitApi()).repositories.flatMap(repository => {
			const remote = repository.state.remotes.find(candidate => candidate.name === 'origin');
			const identity = repositoryFromRemote(remote?.fetchUrl ?? remote?.pushUrl ?? '');
			return identity ? [{ ...identity, currentBranch: repository.state.HEAD?.name }] : [];
		})
			.filter((repository, index, values) => values.findIndex(value => repositoryKey(value) === repositoryKey(repository)) === index);
	};
	const workspaceRepositoryContext = async (): Promise<WorkspaceRepositoryContext> => {
		const repositories = await workspaceRepositories();
		const activeGitRepository = vscode.window.activeTextEditor
			? (await ensureGitApi()).getRepository(vscode.window.activeTextEditor.document.uri)
			: undefined;
		const activeRemote = activeGitRepository?.state.remotes.find(remote => remote.name === 'origin');
		const activeIdentity = repositoryFromRemote(activeRemote?.fetchUrl ?? activeRemote?.pushUrl ?? '');
		const activeRepository = activeIdentity ? { ...activeIdentity, currentBranch: activeGitRepository?.state.HEAD?.name } : undefined;
		return { repositories, activeRepository };
	};
	const gitRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>();
	const publishGitRepositoryChange = async (repository: GitRepository): Promise<void> => {
		const remote = repository.state.remotes.find(candidate => candidate.name === 'origin');
		const identity = repositoryFromRemote(remote?.fetchUrl ?? remote?.pushUrl ?? '');
		if (identity) {
			await sharedState.set(repositoryRefreshStateKey(identity), {
				changedAt: Date.now(),
				currentBranch: repository.state.HEAD?.name,
			});
		}
	};
	const subscribeToGitRepository = (repository: GitRepository): vscode.Disposable => repository.state.onDidChange(() => {
		const key = repository.rootUri.toString();
		clearTimeout(gitRefreshTimers.get(key));
		gitRefreshTimers.set(key, setTimeout(() => {
			gitRefreshTimers.delete(key);
			void publishGitRepositoryChange(repository);
			refreshOverviewOnGitOpen();
		}, 250));
	});
	const gitExtension = vscode.extensions.getExtension<GitExtension>('vscode.git');
	let gitApiPromise: Promise<GitApi> | undefined;
	let refreshOverviewOnGitOpen = () => undefined;
	const ensureGitApi = (): Promise<GitApi> => {
		gitApiPromise ??= (async () => {
			if (!gitExtension) {
				throw new Error('VS Code\'s built-in Git extension must be enabled to use Azure DevOps PRs (MCP).');
			}
			const gitApi = (await gitExtension.activate()).getAPI(1);
			if (gitApi.state !== 'initialized') {
				await new Promise<void>(resolve => {
					const listener = gitApi.onDidChangeState(state => {
						if (state === 'initialized') {
							listener.dispose();
							resolve();
						}
					});
				});
			}
			for (const repository of gitApi.repositories) {
				context.subscriptions.push(subscribeToGitRepository(repository));
			}
			context.subscriptions.push(gitApi.onDidOpenRepository((repository: GitRepository) => {
				context.subscriptions.push(subscribeToGitRepository(repository));
				refreshOverviewOnGitOpen();
			}));
			return gitApi;
		})();
		return gitApiPromise;
	};
	void ensureGitApi().catch(error => {
		vscode.window.showWarningMessage(error instanceof Error ? error.message : 'VS Code Git integration is unavailable.');
	});
	const refreshOverview = async (): Promise<void> => {
		treeLoading = true;
		treeError = undefined;
		treeChanged.fire();
		try {
		const repositories = await workspaceRepositories();
		const selectedRepository = repositories.find(repository => repositoryKey(repository) === selectedOverviewRepositoryKey) ?? repositories[0];
		if (!selectedRepository) {
			treeRepository = undefined;
			treePullRequests = [];
			treeError = 'No Azure DevOps Git remotes were found in the workspace.';
			treeChanged.fire();
			await reviewWebview?.webview.postMessage({ error: treeError });
			return;
		}
		selectedOverviewRepositoryKey = repositoryKey(selectedRepository);
		await context.workspaceState.update('azure-devops-mcp.overview.repository', selectedOverviewRepositoryKey);
		const selectedPullRequestKey = `azure-devops-mcp.overview.pullRequest.${selectedOverviewRepositoryKey}`;
		if (selectedOverviewPullRequestId === undefined) {
			selectedOverviewPullRequestId = context.workspaceState.get<number>(selectedPullRequestKey);
		}
		try {
			const gitApi = await getGitApi(selectedRepository.organization);
			const pullRequests = await gitApi.getPullRequests(
				selectedRepository.repository,
				{ status: PullRequestStatus.Active },
				selectedRepository.project,
				undefined,
				undefined,
				50,
			);
			const summaries: OverviewPullRequest[] = pullRequests.flatMap(pullRequest => {
				if (!pullRequest.pullRequestId || !pullRequest.sourceRefName || !pullRequest.targetRefName) {
					return [];
				}
				return [{
					id: pullRequest.pullRequestId,
					title: pullRequest.title ?? 'Untitled pull request',
					description: pullRequest.description,
					sourceRef: pullRequest.sourceRefName,
					targetRef: pullRequest.targetRefName,
					changes: [],
				}];
			});
			const selectedPullRequest = summaries.find(pullRequest => pullRequest.id === selectedOverviewPullRequestId) ?? summaries[0];
			let review: (Awaited<ReturnType<typeof loadPullRequestReview>> & {
				sharedState: { key: string; version: number };
				repositoryState: { key: string; version: number };
			}) | undefined;
			if (selectedPullRequest) {
				selectedOverviewPullRequestId = selectedPullRequest.id;
				await context.workspaceState.update(selectedPullRequestKey, selectedPullRequest.id);
				const pullRequest = await gitApi.getPullRequest(selectedRepository.repository, selectedPullRequest.id, selectedRepository.project);
				const loadedReview = await loadReviewWithWorkItems(pullRequest, { ...selectedRepository, pullRequestId: selectedPullRequest.id });
				const reviewState = reviewStateStore.getState({ ...selectedRepository, pullRequestId: selectedPullRequest.id });
				const repositoryState = sharedState.get(repositoryRefreshStateKey(selectedRepository), {});
				const currentBranch = (await gitRepositoryForRepository(selectedRepository.repository))?.state.HEAD?.name;
				review = {
					...loadedReview,
					currentBranch,
					sharedState: { key: reviewStateStore.key({ ...selectedRepository, pullRequestId: selectedPullRequest.id }), version: reviewState.version },
					repositoryState: { key: repositoryRefreshStateKey(selectedRepository), version: repositoryState.version },
				};
			}
			treeRepository = selectedRepository;
			treePullRequests = summaries;
			treeError = undefined;
			treeChanged.fire();
			await reviewWebview?.webview.postMessage({ review });
		} catch (overviewError) {
			treeRepository = selectedRepository;
			treePullRequests = [];
			treeError = overviewError instanceof Error ? overviewError.message : 'Unable to load pull requests.';
			treeChanged.fire();
			await reviewWebview?.webview.postMessage({ error: treeError });
		}
		} catch (overviewError) {
			treeRepository = undefined;
			treePullRequests = [];
			treeError = overviewError instanceof Error ? overviewError.message : 'Unable to load pull requests.';
			await reviewWebview?.webview.postMessage({ error: treeError });
		} finally {
			treeLoading = false;
			treeChanged.fire();
		}
	};
	refreshOverviewOnGitOpen = () => { void refreshOverview(); };
	const pullRequestsProvider: vscode.TreeDataProvider<vscode.TreeItem> = {
		onDidChangeTreeData: treeChanged.event,
		getTreeItem: item => item,
		getChildren: element => {
			if (!element) {
				const items: vscode.TreeItem[] = [];
				if (treeLoading && !treeRepository) {
					const loadingItem = new vscode.TreeItem('Loading pull requests...', vscode.TreeItemCollapsibleState.None);
					loadingItem.iconPath = new vscode.ThemeIcon('loading~spin');
					items.push(loadingItem);
				}
				if (treeRepository) {
					const repositoryItem = new vscode.TreeItem(treeRepository.repository, vscode.TreeItemCollapsibleState.Expanded);
					repositoryItem.description = `${treeRepository.organization}/${treeRepository.project}${treeLoading ? ' Loading...' : ''}`;
					repositoryItem.iconPath = new vscode.ThemeIcon(treeLoading ? 'loading~spin' : 'repo');
					repositoryItem.command = { command: selectOverviewRepositoryCommand, title: 'Select Pull Request Repository' };
					repositoryItem.contextValue = 'azure-devops-mcp.repository';
					items.push(repositoryItem);
				} else if (treeError) {
					items.push(new vscode.TreeItem(treeError, vscode.TreeItemCollapsibleState.None));
				}
				if (treeDrafts.length > 0) {
					const draftsItem = new vscode.TreeItem('Pull Request Drafts', vscode.TreeItemCollapsibleState.Expanded);
					draftsItem.iconPath = new vscode.ThemeIcon('git-pull-request');
					draftsItem.contextValue = 'azure-devops-mcp.drafts';
					items.push(draftsItem);
				}
				return items;
			}
			if (element.contextValue === 'azure-devops-mcp.drafts') {
				return treeDrafts.map(draft => {
					const item = new vscode.TreeItem(draft.title || 'Untitled draft', vscode.TreeItemCollapsibleState.None);
					(item as vscode.TreeItem & { draftKey: string }).draftKey = draft.key;
					item.description = `${draft.repository}: ${draft.sourceRefName.replace('refs/heads/', '')} -> ${draft.targetRefName.replace('refs/heads/', '')}`;
					item.iconPath = new vscode.ThemeIcon(draft.key === selectedDraftKey ? 'eye' : 'git-pull-request');
					item.contextValue = 'azure-devops-mcp.draft';
					item.command = { command: 'azure-devops-mcp.selectOverviewDraft', title: 'Select Pull Request Draft', arguments: [draft.key] };
					return item;
				});
			}
			return treePullRequests.map(pullRequest => {
				const item = new vscode.TreeItem(`#${pullRequest.id} ${pullRequest.title}`, vscode.TreeItemCollapsibleState.None);
				item.description = `${pullRequest.sourceRef.replace('refs/heads/', '')} -> ${pullRequest.targetRef.replace('refs/heads/', '')}`;
				item.iconPath = new vscode.ThemeIcon(pullRequest.id === selectedOverviewPullRequestId ? 'eye' : 'git-pull-request');
				item.command = { command: 'azure-devops-mcp.selectOverviewPullRequest', title: 'Select Pull Request', arguments: [pullRequest.id] };
				return item;
			});
		},
	};
	const reviewProvider: vscode.WebviewViewProvider = {
		resolveWebviewView: view => {
			reviewWebview = view;
			view.webview.options = {
				enableScripts: true,
				localResourceRoots: [
					vscode.Uri.joinPath(context.extensionUri, 'dist'),
					vscode.Uri.joinPath(context.extensionUri, 'resources'),
				],
			};
			view.webview.html = reviewHtml(view.webview, context.extensionUri);
			view.webview.onDidReceiveMessage(async (message: unknown) => {
				if (!message || typeof message !== 'object') {
					return;
				}
				const request = message as { type?: string; id?: string; request?: { name?: string; arguments?: unknown } };
				if (request.type === 'action' && request.id && request.request?.name && request.request.arguments) {
					let result: { isError?: boolean; content?: Array<{ type: string; text: string }>; structuredContent?: object } = {};
					try {
						const arguments_ = request.request.arguments;
						switch (request.request.name) {
							case 'open_pull_request_file_diff':
								if (!isOpenPullRequestFileDiffArguments(arguments_)) {throw new Error('Invalid pull request diff request.');}
								await openPullRequestFileDiff(arguments_);
								break;
							case 'open_pull_request_file':
								if (!isOpenPullRequestFileArguments(arguments_)) {throw new Error('Invalid pull request file request.');}
								await openPullRequestFile(arguments_);
								break;
							case 'checkout_pull_request_branch':
								if (!isCheckoutPullRequestBranchArguments(arguments_)) {throw new Error('Invalid pull request branch request.');}
								result.structuredContent = { currentBranch: await checkoutPullRequestBranch(arguments_) };
								break;
							case 'get_pull_request': {
								if (!isPullRequestReviewStateArguments(arguments_)) {throw new Error('Invalid pull request refresh request.');}
								const gitApi = await getGitApi(arguments_.organization);
								const pullRequest = await gitApi.getPullRequest(arguments_.repository, arguments_.pullRequestId, arguments_.project);
								const loadedReview = await loadReviewWithWorkItems(pullRequest, arguments_);
								const reviewState = reviewStateStore.getState(arguments_);
								const currentBranch = (await gitRepositoryForRepository(arguments_.repository))?.state.HEAD?.name;
								result.structuredContent = {
									...loadedReview,
									currentBranch,
									sharedState: { key: reviewStateStore.key(arguments_), version: reviewState.version },
									repositoryState: { key: repositoryRefreshStateKey(arguments_), version: sharedState.get(repositoryRefreshStateKey(arguments_), {}).version },
								};
								break;
							}
							case 'set_pull_request_file_reviewed':
								if (!isPullRequestReviewStateArguments(arguments_) || arguments_.path === undefined || arguments_.reviewed === undefined) {throw new Error('Invalid review state request.');}
								await reviewStateStore.setFileReviewed({ ...arguments_, path: arguments_.path, reviewed: arguments_.reviewed });
								break;
							case 'update_pull_request_thread_status': {
								const { confirm: _confirm, ...change } = confirmedThreadStatusChangeSchema.parse(arguments_);
								result.structuredContent = await changeThreadStatus(change);
								break;
							}
							case 'set_shared_state': {
								if (!isSharedStateRequest(arguments_)) {throw new Error('Invalid shared state request.');}
								const defaultValue = arguments_.defaultValue ?? null;
								const write = arguments_.expectedVersion === undefined
									? { applied: true, snapshot: await sharedState.set(arguments_.key, arguments_.value ?? null) }
									: await sharedState.compareAndSet(arguments_.key, defaultValue, arguments_.expectedVersion, arguments_.value ?? null);
								result.structuredContent = { ...write.snapshot, applied: write.applied };
								break;
							}
							case 'delete_pull_request_draft': {
								if (!arguments_ || typeof arguments_ !== 'object' || typeof (arguments_ as { key?: unknown }).key !== 'string') {throw new Error('Invalid draft deletion request.');}
								await deleteDraft((arguments_ as { key: string }).key);
								result.structuredContent = { deleted: true };
								break;
							}
							case 'submit_pull_request': {
								if (!isSubmitPullRequestArguments(arguments_)) {throw new Error('Invalid pull request submission request.');}
								const gitApi = await getGitApi(arguments_.organization);
								const pullRequest = await gitApi.createPullRequest({
									sourceRefName: arguments_.sourceRef,
									targetRefName: arguments_.targetRef,
									title: arguments_.title,
									description: arguments_.description,
									reviewers: arguments_.reviewerIds.map(id => ({ id })),
								}, arguments_.repository, arguments_.project);
								const loadedReview = await loadReviewWithWorkItems(pullRequest, { ...arguments_, pullRequestId: pullRequest.pullRequestId! });
								const submittedDraft = treeDrafts.find(draft => draft.organization === arguments_.organization
									&& draft.project === arguments_.project
									&& draft.repository === arguments_.repository
									&& draft.sourceRefName === arguments_.sourceRef
									&& draft.targetRefName === arguments_.targetRef
									&& draft.title === arguments_.title);
								if (submittedDraft) {
									await sharedState.set(submittedDraft.key, { submitted: true });
								}
								await sharedState.update<OverviewPullRequestDraft[]>(pullRequestDraftIndexKey, [], drafts =>
									drafts.filter(draft => !(draft.organization === arguments_.organization
										&& draft.project === arguments_.project
										&& draft.repository === arguments_.repository
										&& draft.sourceRefName === arguments_.sourceRef
										&& draft.targetRefName === arguments_.targetRef
										&& draft.title === arguments_.title)),
								);
								result.structuredContent = {
									...loadedReview,
									currentBranch: (await gitRepositoryForRepository(arguments_.repository))?.state.HEAD?.name,
									sharedState: { key: reviewStateStore.key({ ...arguments_, pullRequestId: pullRequest.pullRequestId! }), version: reviewStateStore.getState({ ...arguments_, pullRequestId: pullRequest.pullRequestId! }).version },
									repositoryState: { key: repositoryRefreshStateKey(arguments_), version: sharedState.get(repositoryRefreshStateKey(arguments_), {}).version },
								};
								break;
							}
							case 'approve_pull_request': {
								if (!isPullRequestReviewStateArguments(arguments_)) {throw new Error('Invalid approval request.');}
								const userId = await getAuthenticatedUserId(arguments_.organization);
								const gitApi = await getGitApi(arguments_.organization);
								const reviewer = await gitApi.createPullRequestReviewer({ id: userId, vote: 10 }, arguments_.repository, arguments_.pullRequestId, userId, arguments_.project);
								result.structuredContent = { reviewer, reviewers: await gitApi.getPullRequestReviewers(arguments_.repository, arguments_.pullRequestId, arguments_.project) };
								break;
							}
							default:
								throw new Error('Unsupported pull request action.');
						}
					} catch (actionError) {
						result = { isError: true, content: [{ type: 'text', text: actionError instanceof Error ? actionError.message : 'Pull request action failed.' }] };
					}
					await view.webview.postMessage({ type: 'actionResult', id: request.id, result });
					return;
				}
				if (request.type === 'ready') {
					await refreshOverview();
				}
			});
		},
	};
	const pullRequestsTree = vscode.window.createTreeView(pullRequestsViewId, { treeDataProvider: pullRequestsProvider });
	void refreshDrafts();
	pullRequestsTree.onDidChangeVisibility(() => {
		if (pullRequestsTree.visible) {
			void refreshOverview();
		}
	});
	if (pullRequestsTree.visible) {
		void refreshOverview();
	}
	const commandBridge = new PullRequestCommandBridge(
		openPullRequestFileDiff,
		openPullRequestFile,
		checkoutPullRequestBranch,
		workspaceRepositoryContext,
		sharedState,
		interactive => authentication.getAccessToken(interactive),
	);
	registerPipelineListenerTool(context, input => commandBridge.controlPipelineWatch(input));
	context.subscriptions.push(sharedState.onDidChange(change => {
		void reviewWebview?.webview.postMessage({ type: 'sharedStateChanged', change });
		const value = change.value;
		if (value && typeof value === 'object' && 'threadStatusChange' in value) {
			const parsed = threadStatusChangeSchema.safeParse(value.threadStatusChange);
			if (parsed.success && change.key === repositoryRefreshStateKey(parsed.data)) {
				const update = parsed.data;
				for (const threads of renderedCommentThreads.values()) {
					for (const thread of threads) {
						const reference = commentThreadReferences.get(thread);
						if (reference?.threadId === update.threadId && reference.pullRequestId === update.pullRequestId
							&& repositoryKey(reference) === repositoryKey(update)) {
							displayThreadStatus(thread, update.threadId, update.status);
						}
					}
				}
			}
		}
		if (change.key === pullRequestDraftIndexKey) {
			void refreshDrafts();
		}
	}));
	const contentProvider: vscode.TextDocumentContentProvider = {
		provideTextDocumentContent: async uri => {
			const query = new URLSearchParams(uri.query);
			const organization = query.get('organization');
			const project = query.get('project');
			const repository = query.get('repository');
			const commit = query.get('commit');
			if (!organization || !project || !repository || !commit) {
				throw new Error('Invalid Azure DevOps pull request file URI.');
			}

			const environment = await authentication.getServerEnvironment();
			const connection = new azureDevOps.WebApi(
				`https://dev.azure.com/${encodeURIComponent(organization)}`,
				azureDevOps.getBearerHandler(environment.AZURE_DEVOPS_ACCESS_TOKEN),
				{ socketTimeout: 20_000 },
			);
			const gitApi = await connection.getGitApi();
			const content = await gitApi.getItemContent(
				repository,
				uri.path,
				project,
				undefined,
				undefined,
				false,
				false,
				true,
				{ version: commit, versionType: GitVersionType.Commit },
				true,
			);
			return streamToString(content);
		},
	};

	context.subscriptions.push(
		authentication,
		commandBridge,
		commentController,
		pullRequestsTree,
		vscode.window.registerWebviewViewProvider(reviewViewId, reviewProvider),
		vscode.commands.registerCommand(refreshOverviewCommand, () => refreshOverview()),
		vscode.commands.registerCommand(selectOverviewRepositoryCommand, async () => {
			const repositories = await workspaceRepositories();
			const selected = await vscode.window.showQuickPick(repositories.map(repository => ({
				label: repository.repository,
				description: `${repository.organization}/${repository.project}`,
				repository,
			})), { placeHolder: 'Select an Azure DevOps workspace repository' });
			if (selected) {
				selectedOverviewRepositoryKey = repositoryKey(selected.repository);
				selectedOverviewPullRequestId = context.workspaceState.get<number>(`azure-devops-mcp.overview.pullRequest.${selectedOverviewRepositoryKey}`);
				treeRepository = selected.repository;
				treePullRequests = [];
				await refreshOverview();
			}
		}),
		vscode.commands.registerCommand('azure-devops-mcp.selectOverviewPullRequest', async (pullRequestId: unknown) => {
			if (typeof pullRequestId !== 'number') {
				return;
			}
			selectedOverviewPullRequestId = pullRequestId;
			await context.workspaceState.update(`azure-devops-mcp.overview.pullRequest.${selectedOverviewRepositoryKey}`, pullRequestId);
			await refreshOverview();
		}),
		vscode.commands.registerCommand('azure-devops-mcp.selectOverviewDraft', async (draftKey: unknown) => {
			if (typeof draftKey !== 'string') {
				return;
			}
			selectedDraftKey = draftKey;
			await refreshDrafts(true);
		}),
		vscode.commands.registerCommand('azure-devops-mcp.deletePullRequestDraft', async (item: unknown) => {
			const draftKey = typeof item === 'string'
				? item
				: item && typeof item === 'object' && typeof (item as { draftKey?: unknown }).draftKey === 'string'
					? (item as { draftKey: string }).draftKey
					: undefined;
			if (draftKey) {
				await deleteDraft(draftKey);
			}
		}),
		vscode.window.onDidChangeActiveTextEditor(editor => { void updatePrDocumentContext(editor); }),
		vscode.commands.registerCommand('azure-devops-mcp.signIn', () => authentication.signIn()),
		vscode.commands.registerCommand(addPullRequestCommentCommand, async (uri?: vscode.Uri, line?: number) => {
			const editor = vscode.window.activeTextEditor;
			const targetUri = uri?.scheme === pullRequestContentScheme ? uri : editor?.document.uri;
			const targetLine = typeof line === 'number' ? line : (editor?.selection.active.line ?? -1) + 1;
			if (targetUri) {
				await addAzureDevOpsComment(targetUri, targetLine);
			}
		}),
		vscode.commands.registerCommand(openLocalPullRequestFileCommand, async (uri?: vscode.Uri) => {
			const editor = vscode.window.activeTextEditor;
			const targetUri = uri?.scheme === pullRequestContentScheme ? uri : editor?.document.uri;
			const reference = targetUri ? commentDocumentReference(targetUri) : undefined;
			if (reference) {
				await openPullRequestFile(reference);
			}
		}),
		vscode.commands.registerCommand(replyToPullRequestCommentCommand, async (thread: vscode.CommentThread) => {
			if (!commentThreadReferences.has(thread)) {
				return;
			}
			const text = await vscode.window.showInputBox({
				prompt: 'Reply to Azure DevOps thread',
				placeHolder: 'Write a reply',
				ignoreFocusOut: true,
			});
			if (text) {
				await addAzureDevOpsReply(thread, text);
			}
		}),
		vscode.commands.registerCommand(changePullRequestThreadStatusCommand, async (thread?: vscode.CommentThread) => {
			const reference = thread && commentThreadReferences.get(thread);
			if (!thread || !reference || thread.contextValue !== 'azure-devops-thread-editable') {
				throw new Error('Select an Azure DevOps discussion thread in a pull request diff.');
			}
			const current = renderedThreadStatuses.get(thread);
			const selected = await vscode.window.showQuickPick(threadStatusOptions.map(({ name, label }) => ({
				name,
				label,
				description: name === current ? 'Current status' : undefined,
			})), { placeHolder: `Change status of Azure DevOps thread #${reference.threadId}` });
			if (selected && selected.name !== current) {
				await changeThreadStatus({ ...reference, status: selected.name });
			}
		}),
		vscode.workspace.registerTextDocumentContentProvider(pullRequestContentScheme, contentProvider),
		vscode.commands.registerCommand('azure-devops-mcp.openPullRequestFileDiff', async (arguments_: unknown) => {
			if (!isOpenPullRequestFileDiffArguments(arguments_)) {
				throw new Error('Invalid Azure DevOps pull request diff request.');
			}
			await openPullRequestFileDiff(arguments_);
		}),
		vscode.lm.registerMcpServerDefinitionProvider(providerId, createPullRequestMcpProvider(
			context.asAbsolutePath('dist/mcp-server.js'), context.extension.packageJSON.version, commandBridge,
		)),
	);
	void updatePrDocumentContext(vscode.window.activeTextEditor);
}

export function createPullRequestMcpProvider(
	serverPath: string,
	version: string,
	commandBridge: PullRequestCommandBridge,
): vscode.McpServerDefinitionProvider<vscode.McpStdioServerDefinition> {
	return {
		// Copilot's agent host can launch the discovered definition without resolving it.
		provideMcpServerDefinitions: async () => [
			new vscode.McpStdioServerDefinition(mcpServerLabel, process.execPath, [serverPath], {
				...await commandBridge.getMcpLaunchEnvironment(),
				AZURE_DEVOPS_EXPERIMENTAL_PIPELINE_LISTENERS: String(experimentalPipelineListenersEnabled()),
			}, version),
		],
	};
}

export function deactivate(): void {
}
