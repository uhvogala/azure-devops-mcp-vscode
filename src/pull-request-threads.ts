import type { IGitApi } from 'azure-devops-node-api/GitApi';
import { CommentThreadStatus, CommentType, GitPullRequestCommentThread } from 'azure-devops-node-api/interfaces/GitInterfaces';
import * as z from 'zod/v4';

const threadStatusNames = ['active', 'fixed', 'wontFix', 'closed', 'byDesign', 'pending'] as const;
export type ThreadStatusName = typeof threadStatusNames[number];

export const threadStatuses = {
	active: { value: CommentThreadStatus.Active, label: 'Active' },
	fixed: { value: CommentThreadStatus.Fixed, label: 'Resolved (fixed)' },
	wontFix: { value: CommentThreadStatus.WontFix, label: "Won't fix" },
	closed: { value: CommentThreadStatus.Closed, label: 'Closed' },
	byDesign: { value: CommentThreadStatus.ByDesign, label: 'By design' },
	pending: { value: CommentThreadStatus.Pending, label: 'Pending' },
} satisfies Record<ThreadStatusName, { value: CommentThreadStatus; label: string }>;

export const threadStatusOptions = threadStatusNames.map(name => ({ name, label: threadStatuses[name].label }));

export function threadStatusName(status?: CommentThreadStatus): ThreadStatusName | undefined {
	return threadStatusNames.find(name => threadStatuses[name].value === status);
}

export const threadStatusChangeSchema = z.object({
	organization: z.string().min(1),
	project: z.string().min(1),
	repository: z.string().min(1),
	pullRequestId: z.number().int().positive(),
	threadId: z.number().int().positive(),
	status: z.enum(threadStatusNames).describe('New thread status. Use fixed to resolve or active to reactivate.'),
});
export const confirmedThreadStatusChangeSchema = threadStatusChangeSchema.extend({
	confirm: z.literal(true).describe('Set only after the user explicitly confirms this thread and new status.'),
});
export type ThreadStatusChange = z.infer<typeof threadStatusChangeSchema>;

export function isDiscussionThread(thread: GitPullRequestCommentThread): boolean {
	return Number.isSafeInteger(thread.id) && (thread.id ?? 0) > 0 && !thread.isDeleted
		&& (thread.comments ?? []).some(comment => !comment.isDeleted && comment.commentType !== CommentType.System && comment.content);
}

export function pullRequestCommentSummary(thread: GitPullRequestCommentThread) {
	return {
		id: thread.id,
		status: thread.status,
		statusName: threadStatusName(thread.status),
		filePath: thread.threadContext?.filePath,
		startLine: (thread.threadContext?.rightFileStart ?? thread.threadContext?.leftFileStart)?.line,
		endLine: (thread.threadContext?.rightFileEnd ?? thread.threadContext?.leftFileEnd)?.line,
		comments: (thread.comments ?? []).filter(comment => !comment.isDeleted).map(comment => ({
			id: comment.id,
			author: comment.author?.displayName,
			content: comment.content,
			publishedAt: comment.publishedDate,
		})),
	};
}

export async function updateThreadStatus(
	api: Pick<IGitApi, 'getPullRequestThread' | 'updateThread'>,
	{ project, repository, pullRequestId, threadId, status }: ThreadStatusChange,
) {
	const thread = await api.getPullRequestThread(repository, pullRequestId, threadId, project);
	if (thread.id !== threadId || !isDiscussionThread(thread)) {
		throw new Error(`Thread #${threadId} is not an editable discussion thread.`);
	}
	const desired = threadStatuses[status].value;
	if (thread.status !== desired) {
		const updated = await api.updateThread({ status: desired }, repository, pullRequestId, threadId, project);
		if (updated.id !== threadId || updated.status !== desired) {
			throw new Error(`Azure DevOps did not confirm the requested status for thread #${threadId}. Refresh the discussion before retrying.`);
		}
	}
	return { threadId, status: desired, statusName: status };
}
